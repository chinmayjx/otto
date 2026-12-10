package io.github.otto

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * The tunnel's connections, to wherever the pairing says: the relay's TCP ports on the tailnet, or its door
 * (box/relay/src/door.ts: https://door.<domain>, the tunnel over WebSockets, reached over the internet). A door
 * connection is a [DoorSocket]: a Socket whose bytes travel as binary WebSocket messages, so the code that uses
 * the tunnel's sockets (the control loop, the device API, the browser's DevTools pipes, OkHttp's box API pipes)
 * stays the same.
 */
object Door {
    /** A connection to the tunnel: its control connection (pipe = false) or a pipe, connected. */
    fun open(p: Pairing, pipe: Boolean, timeoutMs: Int = 10_000): Socket {
        val s = socket(p, pipe)
        try {
            val port = if (pipe) p.pipePort else p.port
            s.connect(if (p.door.isEmpty()) InetSocketAddress(p.box, port) else InetSocketAddress.createUnresolved("door", 443), timeoutMs)
            s.tcpNoDelay = true
            s.keepAlive = true
        } catch (e: Exception) {
            s.close()
            throw e
        }
        return s
    }

    /** Not connected yet: a plain socket, or one to the door (its connect() ignores the address). */
    fun socket(p: Pairing, pipe: Boolean): Socket =
        if (p.door.isEmpty()) Socket() else DoorSocket(p.door.replace(Regex("^http"), "ws") + (if (pipe) "/pipe" else "/link"), access(p))

    /** Access's service-token headers for the door, when the pairing has them. */
    fun access(p: Pairing): Map<String, String> =
        if (p.accessId.isEmpty()) emptyMap() else mapOf("CF-Access-Client-Id" to p.accessId, "CF-Access-Client-Secret" to p.accessSecret)

    val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            // Cloudflare drops a connection quiet for 100 s: pings keep idle pipes open.
            .pingInterval(30, TimeUnit.SECONDS)
            .build()
    }
}

/** A Socket that is a WebSocket to the hub's door: binary messages both ways, as a byte stream. */
open class DoorSocket(private val url: String, private val headers: Map<String, String> = emptyMap()) : Socket() {
    private val queue = LinkedBlockingQueue<ByteArray>()
    private var ws: WebSocket? = null
    @Volatile private var open = false
    @Volatile private var closed = false
    @Volatile private var failure: Throwable? = null
    private var timeout = 0
    private val EOF = ByteArray(0)

    override fun connect(endpoint: SocketAddress?, timeout: Int) {
        val ready = CountDownLatch(1)
        ws = Door.client.newWebSocket(Request.Builder().url(url).apply { headers.forEach { (k, v) -> header(k, v) } }.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { open = true; ready.countDown() }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) { queue.put(bytes.toByteArray()) }
            override fun onMessage(webSocket: WebSocket, text: String) { queue.put(text.toByteArray()) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null); end() }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = end()
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                failure = t
                ready.countDown()
                end()
            }
        })
        if (!ready.await(if (timeout > 0) timeout.toLong() else 10_000L, TimeUnit.MILLISECONDS)) {
            ws?.cancel()
            throw SocketTimeoutException("the door didn't answer: $url")
        }
        failure?.let { throw IOException("can't reach the door ($url): ${it.message}", it) }
    }

    private fun end() {
        if (!closed) { closed = true; queue.put(EOF) }
    }

    private val input = object : InputStream() {
        private var chunk: ByteArray? = null
        private var at = 0

        override fun read(): Int {
            val b = ByteArray(1)
            return if (read(b, 0, 1) <= 0) -1 else b[0].toInt() and 0xff
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (len == 0) return 0
            var c = chunk
            if (c == null || at >= c.size) {
                c = if (timeout > 0) queue.poll(timeout.toLong(), TimeUnit.MILLISECONDS)
                    ?: throw SocketTimeoutException("nothing from the door in ${timeout / 1000} s")
                else queue.take()
                if (c === EOF) { queue.put(EOF); return -1 }
                chunk = c
                at = 0
            }
            val n = minOf(len, c.size - at)
            System.arraycopy(c, at, b, off, n)
            at += n
            return n
        }

        override fun available(): Int = chunk?.let { it.size - at } ?: 0
    }

    private val output = object : OutputStream() {
        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
        override fun write(b: ByteArray, off: Int, len: Int) {
            val w = ws ?: throw IOException("not connected")
            if (closed) throw IOException("the door closed the connection")
            // OkHttp queues what's sent (and fails past 16 MB): wait while it's well behind.
            while (w.queueSize() > 1 shl 20 && !closed) Thread.sleep(5)
            if (!w.send(b.toByteString(off, len))) throw IOException("the door closed the connection")
        }
    }

    override fun getInputStream(): InputStream = input
    override fun getOutputStream(): OutputStream = output
    override fun isConnected() = open
    override fun isClosed() = closed
    override fun isInputShutdown() = closed
    override fun isOutputShutdown() = closed
    // A WebSocket can't half-close: the end of what this side sends is the end of the connection.
    override fun shutdownOutput() = close()
    override fun shutdownInput() {}
    override fun close() {
        ws?.close(1000, null)
        end()
    }
    override fun setSoTimeout(timeout: Int) { this.timeout = timeout }
    override fun getSoTimeout() = timeout
    override fun setTcpNoDelay(on: Boolean) {}
    override fun setKeepAlive(on: Boolean) {}
    override fun getInetAddress(): InetAddress = InetAddress.getLoopbackAddress()
    override fun getRemoteSocketAddress(): SocketAddress = InetSocketAddress(InetAddress.getLoopbackAddress(), 443)
}
