package io.github.otto

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewFeature
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.IOException
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap

/**
 * The app's own pages' connections to the machines (a terminal, a desktop, a machine's status), carried by the app.
 * A page can't dial the app's pipes itself, so it asks here (web/ui.js: deviceSocket, appGet), through the
 * "ottoPipe" message listener only the app's own origin gets (AppWeb). The app opens the WebSocket on a pipe of its
 * own (Clips.client(): the pipes it dials on its link to the hub, which is what authenticates it) and passes the
 * messages both ways. Nothing about a machine is on a URL anyone else can reach.
 *
 * Page to app: JSON {op: open, id, path} | {op: text, id, data} | {op: bin, id, b64} | {op: close, id} |
 * {op: get, id, path} | {op: post, id, path, body} | {op: unlock, id, device} | {op: reset}; binary messages as array
 * buffers, the socket's id (4 bytes, big-endian) first. unlock: a Mac's lock screen, with the owner's fingerprint
 * (Unlock.kt; box/device/src/unlock.ts), answered as got.
 * App to page: JSON {op: open | close (code, reason) | text (data) | bin (b64) | got (status, text), id}, and
 * binary messages the same way as the page's. Base64 in JSON only on a WebView without array buffers.
 */
class PageSockets(private val ctx: Context) {
    private val sockets = ConcurrentHashMap<Int, WebSocket>()
    private val main = Handler(Looper.getMainLooper())

    fun handle(message: WebMessageCompat, reply: JavaScriptReplyProxy) {
        if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) {
            val b = message.arrayBuffer
            if (b.size >= 4) sockets[ByteBuffer.wrap(b, 0, 4).int]?.send(b.toByteString(4, b.size - 4))
            return
        }
        val o = try { JSONObject(message.data ?: return) } catch (_: Exception) { return }
        val id = o.optInt("id")
        when (o.optString("op")) {
            "open" -> open(id, o.optString("path"), reply)
            "text" -> sockets[id]?.send(o.optString("data"))
            "bin" -> sockets[id]?.send(Base64.decode(o.optString("b64"), Base64.NO_WRAP).toByteString())
            "close" -> sockets.remove(id)?.close(1000, null)
            "get" -> get(id, o.optString("path"), reply)
            "post" -> post(id, o.optString("path"), o.optString("body"), reply)
            "unlock" -> unlock(id, o.optString("device"), reply)
            "reset" -> close() // the page (re)loaded: what the last one opened is no one's
        }
    }

    /** Closes every socket: the page went away. */
    fun close() {
        for (s in sockets.values) s.close(1000, null)
        sockets.clear()
    }

    private fun open(id: Int, path: String, reply: JavaScriptReplyProxy) {
        if (!SOCKET.matches(path)) return post(reply, JSONObject().put("op", "close").put("id", id).put("code", 1008).put("reason", "not a machine's terminal or desktop"))
        sockets.remove(id)?.cancel()
        val ws = Clips.client().newWebSocket(Request.Builder().url("ws://otto-relay$path").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) =
                post(reply, JSONObject().put("op", "open").put("id", id))

            override fun onMessage(webSocket: WebSocket, text: String) =
                post(reply, JSONObject().put("op", "text").put("id", id).put("data", text))

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (BINARY) {
                    val out = ByteBuffer.allocate(4 + bytes.size).putInt(id).put(bytes.asByteBuffer()).array()
                    main.post { try { reply.postMessage(out) } catch (_: Exception) {} }
                } else post(reply, JSONObject().put("op", "bin").put("id", id).put("b64", bytes.base64()))
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
                closed(id, code, reason, reply)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.d(TAG, "$path: $t")
                closed(id, 1006, response?.let { "the hub said ${it.code}" } ?: (t.message ?: ""), reply)
            }
        })
        sockets[id] = ws
    }

    private fun closed(id: Int, code: Int, reason: String, reply: JavaScriptReplyProxy) {
        if (sockets.remove(id) == null) return // closed by the page: it knows
        post(reply, JSONObject().put("op", "close").put("id", id).put("code", code).put("reason", reason))
    }

    /** A GET for the page (why a machine can't be reached): its status and text. */
    private fun get(id: Int, path: String, reply: JavaScriptReplyProxy) {
        if (!GET.matches(path)) return post(reply, JSONObject().put("op", "got").put("id", id).put("status", 404).put("text", "not found"))
        Clips.client().newCall(Request.Builder().url("http://otto-relay$path").build()).enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                val text = response.use { it.body?.string() ?: "" }
                post(reply, JSONObject().put("op", "got").put("id", id).put("status", response.code).put("text", text))
            }

            override fun onFailure(call: Call, e: IOException) =
                post(reply, JSONObject().put("op", "got").put("id", id).put("status", 0).put("text", e.message ?: ""))
        })
    }

    /** A POST for the page (its WebRTC offer for a machine's desktop): its status and text. */
    private fun post(id: Int, path: String, body: String, reply: JavaScriptReplyProxy) {
        if (!POST.matches(path)) return post(reply, JSONObject().put("op", "got").put("id", id).put("status", 404).put("text", "not found"))
        val req = Request.Builder().url("http://otto-relay$path").post(body.toRequestBody(JSON_TYPE)).build()
        Clips.client().newCall(req).enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                val text = response.use { it.body?.string() ?: "" }
                post(reply, JSONObject().put("op", "got").put("id", id).put("status", response.code).put("text", text))
            }

            override fun onFailure(call: Call, e: IOException) =
                post(reply, JSONObject().put("op", "got").put("id", id).put("status", 0).put("text", e.message ?: ""))
        })
    }

    /**
     * A Mac's lock screen: the nonce it hands out, signed after the owner's fingerprint, sent back. Answered as got:
     * 200 unlocked (or it wasn't locked), 499 the owner cancelled, the machine's own answer otherwise.
     */
    private fun unlock(id: Int, device: String, reply: JavaScriptReplyProxy) {
        fun got(status: Int, text: String) = post(reply, JSONObject().put("op", "got").put("id", id).put("status", status).put("text", text))
        val at = "http://otto-relay/devices/${Uri.encode(device)}/desktop"
        Thread {
            try {
                val state = Clips.client().newCall(Request.Builder().url("$at/lock").build()).execute().use { r ->
                    val text = r.body?.string() ?: ""
                    if (r.code != 200) return@Thread got(r.code, text)
                    JSONObject(text)
                }
                val nonce = state.optString("nonce")
                if (!state.optBoolean("locked") || nonce.isEmpty()) return@Thread got(200, "{\"unlocked\":true,\"already\":true}")
                main.post {
                    UnlockActivity.sign(ctx, "Unlock $device", "otto-unlock ${device.lowercase()} $nonce") { r ->
                        val sig = r.getOrElse { e ->
                            return@sign got(if (e is UnlockActivity.Cancelled) 499 else 500, e.message ?: "no fingerprint")
                        }
                        val body = JSONObject().put("nonce", nonce).put("key", UnlockKey.publicKey()).put("sig", sig).toString()
                        Clips.client().newCall(Request.Builder().url("$at/unlock").post(body.toRequestBody(JSON_TYPE)).build())
                            .enqueue(object : Callback {
                                override fun onResponse(call: Call, response: Response) =
                                    got(response.code, response.use { it.body?.string() ?: "" })

                                override fun onFailure(call: Call, e: IOException) = got(0, e.message ?: "")
                            })
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "unlock: $e")
                got(0, e.message ?: "$e")
            }
        }.start()
    }

    private fun post(reply: JavaScriptReplyProxy, o: JSONObject) {
        val s = o.toString()
        main.post { try { reply.postMessage(s) } catch (_: Exception) {} } // the page may be gone
    }

    companion object {
        private const val TAG = "PageSockets"
        private val SOCKET = Regex("^/devices/[\\w.%-]{1,200}/(terminal|desktop)$")
        private val GET = Regex("^/devices/[\\w.%-]{1,200}/(status|desktop/lock|desktop/windows|desktop/apps)$")
        private val POST = Regex("^/devices/[\\w.%-]{1,200}/(rtc|desktop/windows)$")
        private val JSON_TYPE = "application/json".toMediaType()

        /** Whether messages can carry array buffers (else base64 in JSON): the page is told in its config. */
        val BINARY by lazy { WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER) }
    }
}
