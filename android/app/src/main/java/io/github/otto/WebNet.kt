package io.github.otto

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import java.lang.ref.WeakReference

/**
 * Whether this process's web views are online (navigator.onLine, and the online/offline events), told to them from
 * Android's own default network rather than left to the web view to work out.
 *
 * Left alone, a web view watches the network itself, and on this phone (Android 17, a VPN up) it has been seen stuck at
 * offline while the network was fine and fetches worked: a page that trusts navigator.onLine (claude.ai) then waits to
 * be "back online" for ever. WebView.setNetworkAvailable() turns that watching off and takes the app's word instead,
 * so each web view made here is given it (track()), and again whenever the default network comes or goes.
 */
object WebNet {
    private val main = Handler(Looper.getMainLooper())
    private val views = ArrayList<WeakReference<WebView>>()
    private var cm: ConnectivityManager? = null
    private var online = true

    /** Call on the main thread, for each web view made. */
    fun track(web: WebView) {
        val ctx = web.context.applicationContext
        if (cm == null) watch(ctx)
        views.removeAll { it.get() == null }
        views.add(WeakReference(web))
        online = cm?.activeNetwork != null
        web.setNetworkAvailable(online)
    }

    private fun watch(ctx: Context) {
        val c = ctx.getSystemService(ConnectivityManager::class.java)
        cm = c
        c.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(n: Network) { main.post { tell(true) } }
            // Wi-Fi to mobile data loses one network just before the next is there: offline only if none follows
            override fun onLost(n: Network) { main.postDelayed({ tell(c.activeNetwork != null) }, 1500) }
        })
    }

    private fun tell(now: Boolean) {
        online = now
        views.removeAll { it.get() == null }
        for (v in views) try { v.get()?.setNetworkAvailable(now) } catch (_: Exception) {}
    }
}
