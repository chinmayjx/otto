package io.github.otto.ui

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.navigationBars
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
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.graphics.Color
import androidx.compose.runtime.remember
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
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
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
    /** A claude.ai chat's Remote Control server on its machine: "running" or "stopped" (null for others). */
    val server: String? = null,
    /** What it is a chat of: claude (Claude Code), codex, antigravity. */
    val agent: String = "claude",
    val link: String? = null,
) {
    /** Where it opens: the link its machine gives (Codex, Antigravity), else a claude.ai chat's; none for a chat that
     * runs only on its machine. */
    val url get() = link ?: chat?.takeIf { it.startsWith("session_") }?.let { "https://claude.ai/code/$it" }

    val label get() = name.ifEmpty { title }.ifEmpty { "(untitled)" }
    /** A Claude serves it now: it answers. */
    val running get() = state == "busy" || state == "idle"
    /** Opening it first brings it back (a Claude Code chat: its server started, or asked to take it back). */
    val asleep get() = agent == "claude" && url != null && !running

    companion object {
        fun parse(device: String, o: JSONObject) = ChatItem(device, o.getString("id"), o.str("name") ?: "", o.str("title") ?: "",
            o.str("cwd") ?: "", o.optDouble("lastActive", 0.0), o.str("state") ?: "", o.optBoolean("remote"), o.str("chat"),
            o.str("server"), o.str("agent") ?: "claude", o.str("url"))
    }
}

/** A string field; null when it's missing or JSON null (optString would give "null"). */
private fun JSONObject.str(k: String): String? = if (!has(k) || isNull(k)) null else optString(k).ifEmpty { null }
private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { getString(it) }

/** The hub's devices and their chats, through the relay's box API. Blocking: call off the main thread. */
object DevicesApi {
    /** Lists: a slow device mustn't hold things up. */
    private val quick: OkHttpClient by lazy { Clips.client().newBuilder().connectTimeout(5, TimeUnit.SECONDS).callTimeout(15, TimeUnit.SECONDS).build() }
    /** Bringing a chat back waits for its Claude (a server start can take half a minute). */
    private val slow: OkHttpClient by lazy { Clips.client().newBuilder().connectTimeout(5, TimeUnit.SECONDS).callTimeout(90, TimeUnit.SECONDS).build() }

    private fun call(client: OkHttpClient, method: String, path: String, body: JSONObject? = null): String {
        val b = Request.Builder().url("${Clips.BASE}$path")
        if (body != null) b.method(method, body.toString().toRequestBody("application/json".toMediaType()))
        return client.newCall(b.build()).execute().use { r ->
            val text = r.body?.string() ?: ""
            if (!r.isSuccessful) throw java.io.IOException(text.trim().ifEmpty { "the box said ${r.code}" })
            text
        }
    }

    fun list(): String = call(quick, "GET", "/devices")
    fun chats(device: String, limit: Int = 60): String = call(quick, "GET", "/devices/${enc(device)}/sessions?limit=$limit")
    /** Brings a claude.ai chat back so it answers; its link. */
    fun open(device: String, chat: String): String =
        JSONObject(call(slow, "POST", "/devices/${enc(device)}/sessions/open", JSONObject().put("chat", chat))).getString("url")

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
 * The machines (for the sheet; what was known last at once, from Store "devices", then the box's), and every
 * machine's chats in one list for the Chats section, refreshed every 10 s while it's in view.
 */
@Stable
class DevicesModel(private val ctx: Context) {
    var devices by mutableStateOf<List<DeviceItem>>(emptyList())
        private set
    /** The hub didn't answer the last time it was asked: the machines above are only what was known before. */
    var hubDown by mutableStateOf(false)
        private set
    /** Every online machine's chats, in a steady order (see steady()). */
    var chats by mutableStateOf<List<ChatItem>>(emptyList())
        private set
    /** Why the chats couldn't be listed (the hub), or which machines didn't answer. */
    var chatsError by mutableStateOf<String?>(null)
        private set
    var chatsNote by mutableStateOf<String?>(null)
        private set
    /** The chats being brought back now, by id. */
    var opening by mutableStateOf<Set<String>>(emptySet())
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
    }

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

    /** The Chats section came into view (or went): the chats now, and every 10 s while it's there. */
    fun shown(on: Boolean) {
        loop?.cancel()
        loop = null
        // The pager says shown/hidden as it moves: the list's order is let go only after a while away.
        if (!on) { if (hiddenAt == 0L) hiddenAt = System.currentTimeMillis(); return }
        if (hiddenAt != 0L && System.currentTimeMillis() - hiddenAt > 2 * 60_000) order = emptyList()
        hiddenAt = 0L
        loop = scope.launch {
            while (isActive) {
                refresh()
                delay(10_000)
            }
        }
    }

    private suspend fun refresh() {
        busy = true
        try {
            val (ds, list, failed) = withContext(Dispatchers.IO) {
                val ds = mark(DevicesApi.parseDevices(DevicesApi.list()))
                val machines = ds.filter { it.online && it.isMachine && it.hasChats && "claude" in it.agents }
                val got = machines.map { d ->
                    async { d.name to runCatching { DevicesApi.parseChats(d.name, DevicesApi.chats(d.name)) }.getOrNull() }
                }.awaitAll()
                Triple(ds, got.flatMap { it.second ?: emptyList() }, got.filter { it.second == null }.map { it.first })
            }
            if (ds != devices) devices = ds
            chats = steady(list)
            chatsError = null
            chatsNote = if (failed.isEmpty()) null else "${failed.joinToString()} didn't answer"
            fetched = true
            hubDown = false
        } catch (e: Exception) {
            chatsError = e.message ?: e.toString()
        } finally {
            busy = false
            pulled = false
        }
    }

    /** The order chats were first shown in, so activity, a refresh or bringing one back doesn't move rows under a finger. */
    private var order = listOf<String>()
    private var hiddenAt = 0L

    private fun key(c: ChatItem) = "${c.device}/${c.id}"

    /** Live ones first, then the newest; once shown, a chat keeps its place, and new ones come in at the top. */
    private fun steady(list: List<ChatItem>): List<ChatItem> {
        val fresh = list.sortedWith(compareBy<ChatItem>({ if (it.running) 0 else 1 }, { -it.lastActive }))
        if (order.isEmpty()) { order = fresh.map(::key); return fresh }
        val at = order.withIndex().associate { it.value to it.index }
        val sorted = fresh.filter { key(it) !in at } + fresh.filter { key(it) in at }.sortedBy { at[key(it)] }
        order = sorted.map(::key)
        return sorted
    }

    /** Brings a chat back if it's asleep (its server started, or asked to take it back), then go(url); onError why not. */
    fun open(c: ChatItem, go: (String) -> Unit, onError: (String) -> Unit) {
        val url = c.url ?: return
        if (!c.asleep) return go(url) // live, or another agent's chat: its link takes it from there
        val k = key(c)
        if (k in opening) return
        opening = opening + k
        scope.launch {
            try {
                go(withContext(Dispatchers.IO) { DevicesApi.open(c.device, c.chat!!) })
            } catch (e: Exception) {
                onError(e.message ?: e.toString())
            } finally {
                opening = opening - k
                refresh()
            }
        }
    }

    fun isOpening(c: ChatItem) = key(c) in opening

    fun pull() {
        pulled = true
        scope.launch { refresh() }
    }

    fun destroy() = scope.cancel()
}

/**
 * The Chats section: every machine's chats in one list (live ones first, then the newest), each with its machine and
 * folder. A claude.ai chat opens at its link (https://claude.ai/code/<session>), in whichever app the phone gives such
 * links to; one that's asleep (its Remote Control server stopped, or its Claude gone) is brought back first, and says
 * "starting…" meanwhile. A chat that runs only on its machine has no link, and says so. New chats: ask the assistant.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatsScreen(model: DevicesModel) {
    val cs = MaterialTheme.colorScheme
    val list = model.chats
    Surface(Modifier.fillMaxSize(), color = cs.surface) {
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.fillMaxWidth().height(2.dp)) {
                if (model.busy && !model.fetched) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
            }
            PullToRefreshBox(isRefreshing = model.pulled, onRefresh = { model.pull() }, modifier = Modifier.weight(1f)) {
                val navBar = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(top = 4.dp, bottom = navBar + 8.dp)) {
                    when {
                        model.chatsError != null && list.isEmpty() -> item { Empty("Couldn't list the chats: ${model.chatsError}") }
                        model.fetched && list.isEmpty() -> item { Empty("No chats in the last 3 days. Ask the assistant to start one.") }
                        !model.fetched && list.isEmpty() -> item { Empty("Loading…") }
                    }
                    model.chatsNote?.let { n ->
                        item(key = "note") { Text(n, fontSize = 12.sp, color = cs.onSurfaceVariant, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) }
                    }
                    items(list, key = { "${it.device}/${it.id}" }) { c -> ChatRow(c, model) }
                }
            }
        }
    }
}

private val AGENTS = mapOf("claude" to "Claude Code", "codex" to "Codex", "antigravity" to "Antigravity")

/**
 * Where a chat opens: CC Wrapper, when it takes it, by its own link: a claude.ai chat as ccm://session/<id> (the Claude
 * app holds claude.ai's verified links, so a claude.ai URL would always go there), an Antigravity one as
 * <scheme>://open?url=<link> (in a view of its own there; ccm, else the dev build's ccm-dev). Else the link itself.
 */
private fun chatLink(ctx: Context, url: String): String {
    val takes = { link: String ->
        android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(link)).resolveActivity(ctx.packageManager) != null
    }
    val id = url.substringAfterLast('/').takeIf { url.startsWith("https://claude.ai/") && it.startsWith("session_") }
    if (id != null) return "ccm://session/$id".takeIf(takes) ?: url
    if (url.startsWith("https://antigravity.google.com/")) {
        val q = android.net.Uri.encode(url)
        return listOf("ccm://open?url=$q", "ccm-dev://open?url=$q").firstOrNull(takes) ?: url
    }
    return url
}

/** A chat: whether it answers now, its name, its machine, folder and kind; tapping opens it (bringing it back first). */
@Composable
private fun ChatRow(c: ChatItem, model: DevicesModel) {
    val cs = MaterialTheme.colorScheme
    val ops = LocalOps.current
    val ctx = LocalContext.current
    val opening = model.isOpening(c)
    Row(Modifier.fillMaxWidth()
        .clickable {
            if (c.url == null) toast(ctx, "This chat has no link: it runs only on ${c.device}")
            else model.open(c, go = { ops.openUrl(chatLink(ctx, it)) }, onError = { toast(ctx, "Couldn't open it: $it") })
        }
        .padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        StateDot(if (opening) "busy" else c.state)
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Text(c.label, fontSize = 15.sp, color = cs.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            // The folder last: a long one is what gets cut.
            val sub = listOfNotNull(c.device, AGENTS[c.agent] ?: c.agent, if (c.url == null) "only on its machine" else null,
                shortCwd(c.cwd).ifEmpty { null }).joinToString(" · ")
            Text(sub, fontSize = 12.sp, color = cs.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Spacer(Modifier.width(10.dp))
        if (opening) {
            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
            Spacer(Modifier.width(6.dp))
            Text("starting…", fontSize = 12.sp, color = cs.primary)
        } else Text(when (c.state) { "busy" -> "working"; "idle" -> "live"; else -> ago(c.lastActive / 1000) },
            fontSize = 12.sp, color = if (c.state == "busy") cs.primary else cs.onSurfaceVariant)
    }
    HorizontalDivider(color = cs.outlineVariant)
}

@Composable
private fun StateDot(state: String) {
    val cs = MaterialTheme.colorScheme
    val m = Modifier.size(9.dp).clip(CircleShape)
    when (state) {
        "busy" -> Box(m.background(cs.primary))
        "idle" -> Box(m.background(Color(0xFF3FB27F)))
        else -> Box(m.border(1.5.dp, cs.onSurfaceVariant.copy(alpha = 0.6f), CircleShape))
    }
}

private fun shortCwd(p: String) = p.replace(Regex("^/home/[^/]+"), "~").replace(Regex("^/Users/[^/]+"), "~")
