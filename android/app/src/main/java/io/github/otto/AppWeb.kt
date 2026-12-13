package io.github.otto

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.graphics.Bitmap
import android.provider.MediaStore
import android.util.Log
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.github.otto.ui.DeviceWeb
import io.github.otto.ui.HubServices
import io.github.otto.ui.Net
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * A WebView running the app's own web UI (otto/web, in the APK's assets at ide/: Artifacts, Files, Desktop,
 * Terminal, Devbox, the viewer). It is plain web code served from the APK at
 * https://appassets.androidplatform.net/assets/ide/ and calling the services' APIs itself.
 *
 * Where those services are comes from pairing: the page's config.js (see otto/web/config.js) is answered here
 * with the paired hub's and artifact hub's addresses, instead of the file in the assets.
 *
 * The page asks for what a page can't do through CCMNative, a message listener only that origin gets (not the
 * HTML artifacts and files it frames): {op: close | open | download | share | openInBrowser | terminalBar | desktopBar | desktopApps | filesBar}.
 */
object AppWeb {
    private const val TAG = "AppWeb"
    const val ORIGIN = "https://appassets.androidplatform.net"
    const val URL = "$ORIGIN/assets/ide/index.html"
    private const val CONFIG = "/assets/ide/config.js"

    interface Ops {
        /** The viewer's back button. */
        fun close() {}

        /** The viewer at that route (the second screen shows it over everything). */
        fun open(hash: String): Boolean = Screen.current?.showViewer(hash) == true

        fun terminalBar(state: JSONObject?) {}

        /** Desktop: the machine's windows, the one in front, what can be done (web/desktop.js; box/device/src/windows.ts). */
        fun desktopBar(state: JSONObject?) {}

        /** Desktop: the apps installed on the machine, to start one from the menu's search ({apps} or {error}). */
        fun desktopApps(state: JSONObject?) {}

        /** Files: which top-bar buttons apply to the folder on screen. */
        fun filesBar(up: Boolean, home: Boolean, hidden: Boolean) {}
    }

    /** The web UI's config.js: where the services are, from pairing (empty until paired). */
    private fun config(ctx: Context): WebResourceResponse {
        val conf = Pairing.load(ctx)?.webConfig() ?: JSONObject()
        conf.put("web", DeviceWeb.root(ctx)) // the hub's devices address, from the relay (GET /devices)
        // The machines' terminals and desktops through the app's own pipes (PageSockets), when the hub serves them there.
        if (DeviceWeb.pipes(ctx)) conf.put("pipes", true).put("pipeBinary", PageSockets.BINARY)
        val js = "window.OTTO_CONFIG = Object.assign(window.OTTO_CONFIG || {}, $conf);\n"
        return WebResourceResponse("text/javascript", "utf-8", ByteArrayInputStream(js.toByteArray()))
            .apply { responseHeaders = mapOf("Cache-Control" to "no-store") }
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun create(ctx: Context, ops: Ops): WebView {
        val web = WebView(ctx)
        WebNet.track(web)
        web.setBackgroundColor(BrowserService.BG)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            setSupportZoom(false) // the viewer zooms its pages itself
        }
        val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(ctx)).build()
        // HTML artifacts' alert / confirm dialogs, and the devices input artifacts ask for: a MIDI keyboard and the
        // microphone. Everything this WebView shows is the owner's own (the app's UI, artifacts, the box's files),
        // so those are granted; the microphone needs the app's own Android permission first, asked for on first use.
        web.webChromeClient = devices(ctx)
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(v: WebView, req: WebResourceRequest): WebResourceResponse? {
                val u = req.url
                if (u.host == "appassets.androidplatform.net" && u.path == CONFIG) return config(ctx)
                return assets.shouldInterceptRequest(u)
            }

            override fun shouldOverrideUrlLoading(v: WebView, req: WebResourceRequest): Boolean {
                if (!req.isForMainFrame) return false // frames (HTML artifacts) navigate inside themselves
                val u = req.url
                if (u.host == "appassets.androidplatform.net") return false
                // A link out of the app's UI: into the second screen's own browser.
                Screen.current?.open(u.toString())
                return true
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "CCMNative", setOf(ORIGIN)) { _, message, _, isMainFrame, _ ->
                val data = message.data
                if (!isMainFrame || data == null) return@addWebMessageListener
                try {
                    handle(ctx, ops, JSONObject(data))
                } catch (e: Exception) {
                    Log.w(TAG, "bad message: $e")
                }
            }
            val sockets = PageSockets(ctx.applicationContext)
            pageSockets[web] = sockets
            WebViewCompat.addWebMessageListener(web, "ottoPipe", setOf(ORIGIN)) { _, message, _, isMainFrame, reply ->
                if (isMainFrame) sockets.handle(message, reply)
            }
        }
        return web
    }

    /** Each app page's connections to the machines (PageSockets), by its WebView. */
    private val pageSockets = java.util.WeakHashMap<WebView, PageSockets>()

    /** Before a page's WebView is destroyed: its terminal or desktop connection closes with it. */
    fun release(web: WebView) {
        pageSockets.remove(web)?.close()
    }

    /**
     * A WebView for a web page in the native viewer (an HTML artifact or file, framed): the same devices as the app's
     * UI (MIDI, the microphone), media that plays on its own, and links that leave the page going to the second
     * screen's browser, Back coming back to it. No bridge to the app.
     *
     * The page sits in frames (ours, then the hub's sandboxed one), so its links are caught there: one the user taps
     * that goes to another site than [home]'s (a plain link would load it inside the frame, where most sites refuse
     * to be framed), and one that opens a new window (target=_blank, window.open). A target=_top link the hub's
     * sandbox stops before it gets here.
     */
    @SuppressLint("SetJavaScriptEnabled")
    fun frame(ctx: Context, home: () -> String?): WebView {
        val web = WebView(ctx)
        WebNet.track(web)
        // Its own size, not its content's: a WebView laid out to wrap its content gives the page no viewport height,
        // so pages sized to the screen (100%, 100dvh) collapse to nothing. (AndroidView adds views as they come.)
        web.layoutParams = android.view.ViewGroup.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT,
            android.view.ViewGroup.LayoutParams.MATCH_PARENT)
        web.setBackgroundColor(BrowserService.BG)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            setSupportMultipleWindows(true) // new windows come to onCreateWindow, to go to the browser
        }
        web.webChromeClient = devices(ctx, popups = true)
        web.webViewClient = object : WebViewClient() {
            // A service a machine passes through (the artifact hub's pages, at http://artifacts.otto-relay): on the
            // app's pipes. GETs here; a page's writes come by ottoHttp below, since a WebView doesn't show their bodies.
            override fun shouldInterceptRequest(v: WebView, req: WebResourceRequest): WebResourceResponse? =
                if (HubServices.isService(req.url.host)) serviceGet(ctx, req) else null

            override fun shouldOverrideUrlLoading(v: WebView, req: WebResourceRequest): Boolean {
                if (!req.isForMainFrame) {
                    // Inside the frames: the page's own navigation stays, a tap on a link to another site leaves.
                    val host = Uri.parse(home() ?: "").host
                    if (!req.hasGesture() || req.url.host.isNullOrEmpty() || req.url.host == host) return false
                }
                Screen.current?.openFromViewer(req.url.toString()) // Back comes back to the page
                return true
            }
        }
        // The services' pages only (their own origins; an artifact's sandboxed frame has none): a request with a body.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
            WebViewCompat.addWebMessageListener(web, "ottoHttp", setOf("http://*.otto-relay")) { _, message, origin, _, reply ->
                serviceCall(ctx, origin, message.data, reply)
            }
        return web
    }

    /** A GET from a framed service page, fetched on the pipes (Net); its HTML gets SHIM, for the page's writes. */
    private fun serviceGet(ctx: Context, req: WebResourceRequest): WebResourceResponse {
        if (req.method != "GET" && req.method != "HEAD") return plain(405, "Method Not Allowed", "Writes go through ottoHttp")
        return try {
            val b = okhttp3.Request.Builder().url(req.url.toString()).method(req.method, null)
            for ((k, v) in req.requestHeaders) if (k.lowercase() in PASS) b.header(k, v)
            val r = Net.client(ctx).newCall(b.build()).execute()
            val type = r.header("content-type") ?: "application/octet-stream"
            val mime = type.substringBefore(';').trim()
            val charset = Regex("charset=([^;]+)", RegexOption.IGNORE_CASE).find(type)?.groupValues?.get(1)?.trim()
            val body = if (mime == "text/html") ByteArrayInputStream(withShim(r.body?.bytes() ?: ByteArray(0)))
                else r.body?.byteStream() ?: ByteArrayInputStream(ByteArray(0))
            val headers = r.headers.toMultimap().filterKeys { it.lowercase() !in DROP }.mapValues { it.value.joinToString(", ") }
            // A WebView takes no 3xx here (Net followed them); 1xx-2xx and 4xx-5xx as they are.
            val code = if (r.code in 300..399) 502 else r.code
            WebResourceResponse(mime, charset ?: if (mime.startsWith("text/")) "utf-8" else null, code, r.message.ifEmpty { "OK" }, headers, body)
        } catch (e: Exception) {
            plain(502, "Bad Gateway", "Couldn't reach ${req.url.host}: ${e.message}")
        }
    }

    /** A request with a body from a framed service page (SHIM): on the pipes, its answer posted back. */
    private fun serviceCall(ctx: Context, origin: Uri, data: String?, reply: androidx.webkit.JavaScriptReplyProxy) {
        val main = Handler(Looper.getMainLooper())
        val m = try { JSONObject(data ?: return) } catch (_: Exception) { return }
        val id = m.optInt("id")
        fun answer(o: JSONObject) { main.post { reply.postMessage(o.put("id", id).toString()) } }
        val path = m.optString("path")
        if (!HubServices.isService(origin.host) || !path.startsWith("/") || path.startsWith("//")) return answer(JSONObject().put("error", "not allowed"))
        thread {
            try {
                val method = m.optString("method", "POST").uppercase()
                val h = m.optJSONObject("headers") ?: JSONObject()
                val type = h.keys().asSequence().firstOrNull { it.equals("content-type", true) }?.let { h.getString(it) }
                val bytes = m.optString("body").let { if (it.isEmpty()) ByteArray(0) else android.util.Base64.decode(it, android.util.Base64.NO_WRAP) }
                val body = if (method == "GET" || method == "HEAD") null else bytes.toRequestBody(type?.toMediaTypeOrNull())
                val b = okhttp3.Request.Builder().url("http://${origin.host}$path").method(method, body)
                for (k in h.keys()) if (k.lowercase() in PASS || k.lowercase() == "x-panel") b.header(k, h.getString(k))
                Net.client(ctx).newCall(b.build()).execute().use { r ->
                    val out = JSONObject()
                    for ((k, v) in r.headers.toMultimap()) if (k.lowercase() !in DROP) out.put(k, v.joinToString(", "))
                    answer(JSONObject().put("status", r.code).put("statusText", r.message).put("headers", out)
                        .put("body", android.util.Base64.encodeToString(r.body?.bytes() ?: ByteArray(0), android.util.Base64.NO_WRAP)))
                }
            } catch (e: Exception) {
                answer(JSONObject().put("error", e.message ?: "network error"))
            }
        }
    }

    private fun plain(code: Int, reason: String, text: String) =
        WebResourceResponse("text/plain", "utf-8", code, reason, emptyMap(), ByteArrayInputStream(text.toByteArray()))

    /** SHIM as the page's first script. */
    private fun withShim(html: ByteArray): ByteArray {
        val s = String(html, Charsets.UTF_8)
        val m = Regex("<head[^>]*>", RegexOption.IGNORE_CASE).find(s)
        val tag = "<script>$SHIM</script>"
        return (if (m != null) s.substring(0, m.range.last + 1) + tag + s.substring(m.range.last + 1) else tag + s).toByteArray()
    }

    /** Request headers passed on from a framed service page; answer headers a WebView must not be given. */
    private val PASS = setOf("range", "if-range", "accept", "if-none-match", "if-modified-since", "content-type")
    private val DROP = setOf("content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive", "set-cookie", "location")

    /**
     * In a service's page (its own origin): fetch() with a method that has a body, to the page's own origin, goes by
     * window.ottoHttp (the app sends it on the pipes); everything else is fetch as it was. A WebView's request
     * interception sees no bodies, so writes can't go the GETs' way.
     */
    private const val SHIM = "(()=>{const P=window.ottoHttp;if(!P)return;const F=window.fetch.bind(window);let n=0;const w=new Map();" +
        "P.onmessage=e=>{const m=JSON.parse(e.data);const k=w.get(m.id);if(!k)return;w.delete(m.id);" +
        "if(m.error)return k.rej(new TypeError(m.error));const raw=atob(m.body||'');const b=new Uint8Array(raw.length);" +
        "for(let i=0;i<raw.length;i++)b[i]=raw.charCodeAt(i);const none=[101,204,205,304].includes(m.status);" +
        "k.res(new Response(none?null:b,{status:m.status,statusText:m.statusText||'',headers:m.headers||{}}));};" +
        "window.fetch=async(input,init)=>{const q=new Request(input,init);const u=new URL(q.url,location.href);" +
        "if(q.method==='GET'||q.method==='HEAD'||u.origin!==location.origin)return F(input,init);" +
        "const buf=new Uint8Array(await q.arrayBuffer());let s='';for(let i=0;i<buf.length;i+=32768)" +
        "s+=String.fromCharCode.apply(null,buf.subarray(i,i+32768));const h={};q.headers.forEach((v,k)=>{h[k]=v;});" +
        "const id=++n;return new Promise((res,rej)=>{w.set(id,{res,rej});" +
        "P.postMessage(JSON.stringify({id,method:q.method,path:u.pathname+u.search,headers:h,body:btoa(s)}));});};})();"

    /** A new window the user asked for, from a framed page: its address goes to the browser, the window never shows. */
    private fun popup(view: WebView, resultMsg: Message): Boolean {
        val pop = WebView(view.context)
        WebNet.track(pop)
        var done = false
        fun go(url: String?) {
            if (done || url.isNullOrEmpty() || url == "about:blank") return
            done = true
            Screen.current?.openFromViewer(url)
            Handler(Looper.getMainLooper()).post { pop.destroy() }
        }
        pop.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(v: WebView, req: WebResourceRequest): Boolean { go(req.url.toString()); return true }
            override fun onPageStarted(v: WebView, url: String?, favicon: Bitmap?) { go(url); v.stopLoading() }
        }
        (resultMsg.obj as WebView.WebViewTransport).webView = pop
        resultMsg.sendToTarget()
        return true
    }

    /** Alerts and confirms, and the devices pages ask for: a MIDI keyboard, the microphone (with the app's permission). */
    private fun devices(ctx: Context, popups: Boolean = false) = object : WebChromeClient() {
        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean =
            popups && isUserGesture && popup(view, resultMsg)

        override fun onPermissionRequest(req: PermissionRequest) {
            val grant = ArrayList<String>()
            for (r in req.resources) {
                if (r == PermissionRequest.RESOURCE_MIDI_SYSEX) grant.add(r)
                else if (r == PermissionRequest.RESOURCE_AUDIO_CAPTURE) {
                    if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) grant.add(r)
                    else MainActivity.askForMicrophone(ctx) // a service can't ask: the app's screen does
                }
            }
            if (grant.isEmpty()) req.deny() else req.grant(grant.toTypedArray())
        }
    }

    private fun handle(ctx: Context, ops: Ops, m: JSONObject) {
        when (m.optString("op")) {
            "close" -> ops.close()
            "open" -> ops.open(m.optString("hash")) // the viewer, at "artifact/<id>[/v<n>]", "view/<version id>" or "file?path=<file>"
            "download" -> download(ctx, m.optString("url"), m.optString("name"))
            "share" -> {
                val send = Intent(Intent.ACTION_SEND).setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, m.optString("text")).putExtra(Intent.EXTRA_SUBJECT, m.optString("title"))
                ctx.startActivity(Intent.createChooser(send, m.optString("title")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                Screen.current?.hide() // the share sheet opens under the second screen
            }
            "terminalBar" -> ops.terminalBar(m.optJSONObject("state"))
            "desktopBar" -> ops.desktopBar(m.optJSONObject("state"))
            "desktopApps" -> ops.desktopApps(m.optJSONObject("state"))
            "filesBar" -> ops.filesBar(m.optBoolean("up"), m.optBoolean("home"), m.optBoolean("hidden"))
            "openInBrowser" -> {
                ops.close()
                Screen.current?.open(m.optString("url"))
            }
        }
    }

    /**
     * A file from the hub or the artifact hub into Downloads. DownloadManager rejects the Downloads path under
     * scoped storage (and says nothing), so the app fetches the file and writes it through MediaStore, which needs
     * no permission and renames duplicates itself.
     */
    fun download(ctx: Context, url: String, name: String?) {
        val u = Uri.parse(url)
        if (!Links.isArtifactHost(ctx, u) && !Links.isHub(ctx, u) && u.host != "otto-relay" && !HubServices.isService(u.host)) return
        val file = name?.takeIf { it.isNotEmpty() } ?: u.lastPathSegment ?: "download"
        thread {
            val msg = try {
                saveToDownloads(ctx, url, file)
                "Saved to Downloads: $file"
            } catch (e: Exception) {
                Log.w(TAG, "download failed: $e")
                "Download failed: $file"
            }
            Handler(Looper.getMainLooper()).post { Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show() }
        }
    }

    private fun saveToDownloads(ctx: Context, url: String, name: String) {
        // OkHttp (Net): the same way as the rest of the app, the hub's pipes included (a machine's files).
        Net.client(ctx).newCall(okhttp3.Request.Builder().url(url).build()).execute().use { r ->
            if (r.code != 200) throw IOException("HTTP ${r.code}")
            val body = r.body ?: throw IOException("empty")
            val cr = ctx.contentResolver
            val v = ContentValues()
            v.put(MediaStore.Downloads.DISPLAY_NAME, name)
            r.header("content-type")?.let { v.put(MediaStore.Downloads.MIME_TYPE, it.split(";")[0].trim()) }
            v.put(MediaStore.Downloads.IS_PENDING, 1)
            val item = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v) ?: throw IOException("MediaStore refused $name")
            try {
                body.byteStream().use { input -> cr.openOutputStream(item)!!.use { out -> input.copyTo(out, 64 * 1024) } }
            } catch (e: Exception) {
                cr.delete(item, null, null) // no half-written file left in Downloads
                throw e
            }
            saved(cr, item, v)
        }
    }

    private fun saved(cr: android.content.ContentResolver, item: android.net.Uri, v: ContentValues) {
        v.clear()
        v.put(MediaStore.Downloads.IS_PENDING, 0)
        cr.update(item, v, null, null)
    }
}
