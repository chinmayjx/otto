package io.github.otto.ui

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.otto.Clips
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

// The user's machines (devices) on the hub, and one machine's chats: the section menu's sheet (DeviceSheet) lists the
// machines; the Chats section shows the chats of the one picked there. All through the box API (the relay's /devices…
// routes, box/relay/src/devices.ts), as the other native sections reach the box.

data class DeviceItem(
    val name: String, val online: Boolean, val host: String, val arch: String, val cwd: String,
    val agents: List<String>, val hub: Boolean, val serves: List<String>?,
    /** Whether the control panel starts and stops this machine (its host is the panel's box): DevicesModel.mark. */
    val panelBox: Boolean? = null,
    /** When the hub last heard from it (seconds), for "offline · 3h ago". */
    val lastSeen: Double? = null,
) {
    /** It has chats (the assistant's container has none: it serves otto-bots only). */
    val hasChats get() = serves?.contains("sessions") ?: true

    /**
     * The machine the control panel starts and stops: its Status shows the panel (Stopped, Start), and its other
     * sections a stopped card. Known from the panel's own name for its box; before that's known, a guess: the hub's
     * machine (which fails once the hub has moved off it and it runs the bots).
     */
    val isBox get() = panelBox ?: (hub && serves?.contains("bots") != true)

    /** A machine someone opens (chats, files, a terminal…), not one that only passes services through (the hub's host). */
    val isMachine get() = serves == null || serves.any { it in setOf("sessions", "files", "terminal", "desktop", "status") }

    companion object {
        fun parse(o: JSONObject): DeviceItem {
            val info = o.optJSONObject("info") ?: JSONObject()
            return DeviceItem(
                o.getString("name"), o.optString("state") == "online", info.str("host") ?: "", info.str("arch") ?: "",
                info.str("cwd") ?: "~", info.optJSONArray("agents").strings(), info.optBoolean("hub"), info.optJSONArray("serves")?.strings(),
                lastSeen = o.str("lastSeen")?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() / 1000.0 }.getOrNull() },
            )
        }
    }
}

data class ChatItem(
    val device: String, val id: String, val name: String, val title: String, val cwd: String,
    val lastActive: Double, val state: String, val remote: Boolean,
    /** Its claude.ai session (session_…), when it has one. */
    val chat: String?,
) {
    /** A link to it that any app (or the browser) can open; none for a chat that runs only on its machine. */
    val url get() = chat?.takeIf { it.startsWith("session_") }?.let { "https://claude.ai/code/$it" }

    val label get() = name.ifEmpty { title }.ifEmpty { "(untitled)" }
    val running get() = state == "busy" || state == "idle"

    companion object {
        fun parse(device: String, o: JSONObject) = ChatItem(device, o.getString("id"), o.str("name") ?: "", o.str("title") ?: "",
            o.str("cwd") ?: "", o.optDouble("lastActive", 0.0), o.str("state") ?: "", o.optBoolean("remote"), o.str("chat"))
    }
}

/** A string field; null when it's missing or JSON null (optString would give "null"). */
private fun JSONObject.str(k: String): String? = if (!has(k) || isNull(k)) null else optString(k).ifEmpty { null }
private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { getString(it) }

/** The hub's devices and their chats, through the relay's box API. Blocking: call off the main thread. */
object DevicesApi {
    /** Lists: a slow device mustn't hold things up. */
    private val quick: OkHttpClient by lazy { Clips.client().newBuilder().connectTimeout(5, TimeUnit.SECONDS).callTimeout(15, TimeUnit.SECONDS).build() }

    private fun call(client: OkHttpClient, method: String, path: String): String {
        val b = Request.Builder().url("${Clips.BASE}$path")
        return client.newCall(b.build()).execute().use { r ->
            val text = r.body?.string() ?: ""
            if (!r.isSuccessful) throw java.io.IOException(text.trim().ifEmpty { "the box said ${r.code}" })
            text
        }
    }

    fun list(): String = call(quick, "GET", "/devices")
    fun chats(device: String, limit: Int = 50): String = call(quick, "GET", "/devices/${enc(device)}/sessions?limit=$limit")

    private fun enc(s: String) = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    fun parseDevices(text: String): List<DeviceItem> {
        val a = JSONObject(text).getJSONArray("devices")
        return (0 until a.length()).map { DeviceItem.parse(a.getJSONObject(it)) }
    }

    fun parseChats(device: String, text: String): List<ChatItem> {
        val a = JSONObject(text).getJSONArray("sessions")
        return (0 until a.length()).map { ChatItem.parse(device, a.getJSONObject(it)) }
    }
}

/**
 * The machines (for the sheet; what was known last at once, from Store "devices", then the box's), and the Chats
 * section's machine and its chats, refreshed every 10 s while the section is in view.
 */
@Stable
class DevicesModel(private val ctx: Context) {
    var devices by mutableStateOf<List<DeviceItem>>(emptyList())
        private set
    /** The hub didn't answer the last time it was asked: the machines above are only what was known before. */
    var hubDown by mutableStateOf(false)
        private set
    /** The Chats section's machine. */
    var device by mutableStateOf<String?>(null)
        private set
    var chats by mutableStateOf<List<ChatItem>>(emptyList())
        private set
    var chatsError by mutableStateOf<String?>(null)
        private set
    var fetched by mutableStateOf(false)
        private set
    var busy by mutableStateOf(false)
        private set
    var pulled by mutableStateOf(false)
        private set

    private val scope = MainScope()
    private var loop: Job? = null

    init {
        Store.read(ctx, "devices")?.let { runCatching { devices = mark(DevicesApi.parseDevices(it)) } }
        device = ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE).getString("chats", null)
    }

    val current get() = devices.firstOrNull { it.name == device }

    private val prefs get() = ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE)
    @Volatile
    private var boxAsked = false

    /** The panel's name for its box (its host name, e.g. claude-devbox): asked once a run, kept for the next. */
    private suspend fun learnBox() {
        if (boxAsked || !PanelApi.configured(ctx)) return
        try {
            PanelApi.status(ctx).name.takeIf { it.isNotEmpty() }?.let { prefs.edit().putString("panel-box", it).apply() }
            boxAsked = true
        } catch (_: Exception) {} // the panel is unreachable now: the last name known stands; ask again next time
    }

    /** The machines with which one the panel starts and stops marked, once the panel's name for it is known. */
    private fun mark(ds: List<DeviceItem>): List<DeviceItem> {
        val box = prefs.getString("panel-box", null) ?: return ds
        return ds.map { it.copy(panelBox = it.host.equals(box, true) || it.name.equals(box, true)) }
    }

    /** The machines from the box; then() with them when they (or whether the hub answers) changed, on the main thread. */
    fun refreshDevices(then: (List<DeviceItem>) -> Unit = {}) {
        scope.launch {
            try {
                val text = withContext(Dispatchers.IO) { DevicesApi.list() }
                learnBox()
                val ds = mark(DevicesApi.parseDevices(text))
                // Where the app reaches the machines' files (and their other components): FilesApi.
                val o = JSONObject(text)
                ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE).edit().apply {
                    o.str("web")?.let { putString("web", it) }
                    putBoolean("pipes", o.optBoolean("pipes"))
                }.apply()
                HubServices.learn(ctx, ds) // which machine passes the artifact hub and the panel through
                Store.write(ctx, "devices", text)
                if (ds != devices || hubDown) { devices = ds; hubDown = false; then(ds) }
            } catch (_: Exception) {
                if (!hubDown) { hubDown = true; then(devices) }
            }
        }
    }

    /** The Chats section shows this machine's chats. */
    fun open(name: String) {
        if (name == device) return
        device = name
        chats = emptyList()
        chatsError = null
        fetched = false
        ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE).edit().putString("chats", name).apply()
    }

    /** The Chats section came into view (or went): its chats now, and every 10 s while it's there. */
    fun shown(on: Boolean) {
        loop?.cancel()
        loop = null
        if (!on) return
        loop = scope.launch {
            while (isActive) {
                refresh()
                delay(10_000)
            }
        }
    }

    private suspend fun refresh() {
        val d = device ?: return
        busy = true
        try {
            val list = withContext(Dispatchers.IO) { DevicesApi.parseChats(d, DevicesApi.chats(d)) }
            if (d == device) { chats = list; chatsError = null; fetched = true }
        } catch (e: Exception) {
            if (d == device) chatsError = e.message ?: e.toString()
        } finally {
            busy = false
            pulled = false
        }
    }

    fun pull() {
        pulled = true
        scope.launch { refresh() }
    }

    fun destroy() = scope.cancel()
}

/**
 * The Chats section: one machine's chats (the sheet's Chats row picks the machine), running ones first: each one's
 * state, name and folder. A chat with a claude.ai session is a link to it (https://claude.ai/code/<session>), opened in
 * whichever app the phone gives such links to; one without runs only on its machine, and says so.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatsScreen(model: DevicesModel) {
    val cs = MaterialTheme.colorScheme
    val ops = LocalOps.current
    val ctx = LocalContext.current
    val d = model.current
    val list = model.chats.sortedWith(compareBy<ChatItem>({ if (it.running) 0 else 1 }, { -it.lastActive }))
    Surface(Modifier.fillMaxSize(), color = cs.surface) {
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.fillMaxWidth().height(2.dp)) {
                if (model.busy && !model.fetched) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
            }
            PullToRefreshBox(isRefreshing = model.pulled, onRefresh = { model.pull() }, modifier = Modifier.weight(1f)) {
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 4.dp)) {
                    when {
                        d == null && model.device == null -> item { Empty("Pick a machine's Chats in the menu") }
                        d != null && !d.online -> item { Empty("${d.name} is offline") }
                        model.chatsError != null -> item { Empty("Couldn't list the chats: ${model.chatsError}") }
                        model.fetched && list.isEmpty() -> item { Empty("No chats on ${model.device} in the last 3 days") }
                        !model.fetched && list.isEmpty() -> item { Empty("Loading…") }
                    }
                    items(list, key = { it.id }) { c ->
                        val url = c.url
                        Row(Modifier.fillMaxWidth()
                            .clickable { if (url != null) ops.openUrl(url) else toast(ctx, "This chat has no link: it runs only on ${c.device}") }
                            .padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                            StateDot(c.state)
                            Spacer(Modifier.width(14.dp))
                            Column(Modifier.weight(1f)) {
                                Text(c.label, fontSize = 15.sp, color = cs.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(listOfNotNull(shortCwd(c.cwd), if (url == null) "only on ${c.device}" else null).joinToString(" · "),
                                    fontSize = 12.sp, color = cs.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            Spacer(Modifier.width(10.dp))
                            Text(when (c.state) { "busy" -> "working"; "idle" -> "idle"; else -> ago(c.lastActive / 1000) },
                                fontSize = 12.sp, color = if (c.state == "busy") cs.primary else cs.onSurfaceVariant)
                        }
                        HorizontalDivider(color = cs.outlineVariant)
                    }
                }
            }
        }
    }
}

@Composable
private fun StateDot(state: String) {
    val cs = MaterialTheme.colorScheme
    val m = Modifier.size(9.dp).clip(CircleShape)
    when (state) {
        "busy" -> Box(m.background(cs.primary))
        "idle" -> Box(m.background(cs.onSurfaceVariant))
        else -> Box(m.border(1.5.dp, cs.onSurfaceVariant.copy(alpha = 0.6f), CircleShape))
    }
}

private fun shortCwd(p: String) = p.replace(Regex("^/home/[^/]+"), "~").replace(Regex("^/Users/[^/]+"), "~")
