package io.github.otto.ui

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.luminance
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.graphics.Color
import androidx.core.graphics.ColorUtils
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
    /** The name to show for it, when its config gives one ([device] label); else its name, which stays its id. */
    val label: String? = null,
) {
    val title get() = label ?: name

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
                label = info.str("label"),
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
    /** What it is a chat of: claude (Claude Code), codex, antigravity, or a provider's name ([providers.<name>]). */
    val agent: String = "claude",
    val link: String? = null,
    /** Other links that open it just the same, to take in turn (an app may ignore a link to what it shows already). */
    val links: List<String> = emptyList(),
    /** What its machine calls its agent: a provider's label. */
    val agentLabel: String? = null,
    /** A provider's chat that its provider brings back first (its server started) when it's opened. */
    val wake: Boolean = false,
) {
    /** Where it opens: the link its machine gives (Codex, Antigravity), else a claude.ai chat's; none for a chat that
     * runs only on its machine. */
    val url get() = link ?: chat?.takeIf { it.startsWith("session_") }?.let { "https://claude.ai/code/$it" }

    val label get() = name.ifEmpty { title }.ifEmpty { "(untitled)" }
    /** A Claude serves it now: it answers. */
    val running get() = state == "busy" || state == "idle"
    /** Opening it first brings it back (a Claude Code chat: its server started, or asked to take it back). */
    val asleep get() = url != null && !running && (wake || agent == "claude" && chat != null)

    companion object {
        fun parse(device: String, o: JSONObject) = ChatItem(device, o.getString("id"), o.str("name") ?: "", o.str("title") ?: "",
            o.str("cwd") ?: "", o.optDouble("lastActive", 0.0), o.str("state") ?: "", o.optBoolean("remote"), o.str("chat"),
            o.str("server"), o.str("agent") ?: "claude", o.str("url"),
            o.optJSONArray("urls")?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList(),
            o.str("agentLabel"), o.optBoolean("wake"))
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
    fun chats(device: String, limit: Int): String = call(quick, "GET", "/devices/${enc(device)}/sessions?limit=$limit&all=1")
    /** Brings a chat back so it answers (a claude.ai chat by its session_…, a provider's by its id); its link. */
    fun open(device: String, chat: String, agent: String = "claude"): String {
        val body = JSONObject().put("chat", chat)
        if (agent != "claude") body.put("agent", agent)
        return JSONObject(call(slow, "POST", "/devices/${enc(device)}/sessions/open", body)).getString("url")
    }

    private fun enc(s: String) = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    fun parseDevices(text: String): List<DeviceItem> {
        val a = JSONObject(text).getJSONArray("devices")
        return (0 until a.length()).map { DeviceItem.parse(a.getJSONObject(it)) }
    }

    fun parseChats(device: String, text: String): List<ChatItem> {
        val a = JSONObject(text).getJSONArray("sessions")
        return (0 until a.length()).map { ChatItem.parse(device, a.getJSONObject(it)) }
    }

    /** Whether the machine has older chats than it sent (its answer's "more"). */
    fun hasMore(text: String) = JSONObject(text).optBoolean("more")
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
    /** Some machine has older chats than are listed: scrolling to the end asks for them (loadMore()). */
    var more by mutableStateOf(false)
        private set
    /** How many chats of each agent each machine sends; grows by PAGE as the list is scrolled to its end. */
    private var limit = PAGE
    /** Which of a chat's links opens it next (ChatItem.links). */
    private var turn = 0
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
            var older = false
            val (ds, list, failed) = withContext(Dispatchers.IO) {
                val ds = mark(DevicesApi.parseDevices(DevicesApi.list()))
                val machines = ds.filter { it.online && it.isMachine && it.hasChats && "claude" in it.agents }
                val got = machines.map { d ->
                    async { d.name to runCatching { DevicesApi.chats(d.name, limit).let { DevicesApi.parseChats(d.name, it) to DevicesApi.hasMore(it) } }.getOrNull() }
                }.awaitAll()
                older = got.any { it.second?.second == true }
                Triple(ds, got.flatMap { it.second?.first ?: emptyList() }, got.filter { it.second == null }.map { it.first })
            }
            if (ds != devices) devices = ds
            chats = steady(list)
            more = older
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

    /** How to show a machine: its label, else its name. */
    fun title(name: String) = devices.firstOrNull { it.name == name }?.title ?: name

    /** The list was scrolled to its end: the next page of older chats, when there are some. */
    fun loadMore() {
        if (!more || busy) return
        limit += PAGE
        scope.launch { refresh() }
    }

    /** The order chats were first shown in, so activity, a refresh or bringing one back doesn't move rows under a finger. */
    private var order = listOf<String>()
    private var hiddenAt = 0L

    private fun key(c: ChatItem) = "${c.device}/${c.id}"

    /**
     * Live ones first, then the newest; once shown, a chat keeps its place. New ones come in at the top, except older
     * ones than any shown (a next page), which go at the end.
     */
    private fun steady(list: List<ChatItem>): List<ChatItem> {
        val fresh = list.sortedWith(compareBy<ChatItem>({ if (it.running) 0 else 1 }, { -it.lastActive }))
        if (order.isEmpty()) { order = fresh.map(::key); return fresh }
        val at = order.withIndex().associate { it.value to it.index }
        val oldest = fresh.filter { key(it) in at }.minOfOrNull { it.lastActive } ?: Double.MAX_VALUE
        val (older, newer) = fresh.filter { key(it) !in at }.partition { !it.running && it.lastActive < oldest }
        val sorted = newer + fresh.filter { key(it) in at }.sortedBy { at[key(it)] } + older
        order = sorted.map(::key)
        return sorted
    }

    /** Brings a chat back if it's asleep (its server started, or asked to take it back), then go(url); onError why not. */
    fun open(c: ChatItem, go: (String) -> Unit, onError: (String) -> Unit) {
        val url = c.url ?: return
        // live, or another agent's chat: its link takes it from there (its links in turn, when it has several)
        if (!c.asleep) return go(if (c.links.size > 1) c.links[turn++ % c.links.size] else url)
        val k = key(c)
        if (k in opening) return
        opening = opening + k
        scope.launch {
            try {
                go(withContext(Dispatchers.IO) {
                    if (c.agent == "claude") DevicesApi.open(c.device, c.chat!!) else DevicesApi.open(c.device, c.id, c.agent)
                })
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
    var machine by remember { mutableStateOf<String?>(null) }
    // Machines that list chats (offline ones dimmed), with how many chats each has
    val counts = model.chats.groupingBy { it.device }.eachCount()
    val machines = (model.devices.filter { it.isMachine && it.hasChats && "claude" in it.agents }.map { it.name to it.online } +
        counts.keys.map { it to true }).distinctBy { it.first }
    if (machine != null && machines.none { it.first == machine }) machine = null
    val list = model.chats.filter { machine == null || it.device == machine }
    val live = list.filter { it.url != null && it.running }
    val rest = list.filter { it !in live }
    val startOfYesterday = java.time.LocalDate.now().minusDays(1).atStartOfDay(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
    val recent = rest.filter { it.lastActive >= startOfYesterday }
    val earlier = rest.filter { it.lastActive < startOfYesterday }
    Surface(Modifier.fillMaxSize(), color = cs.surface) {
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.fillMaxWidth().height(2.dp)) {
                if (model.busy && !model.fetched) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
            }
            // The machine filter stays put above the list (it's the main filter), rather than scrolling away under the top bar
            if (machines.size > 1) {
                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp), contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 8.dp)) {
                    item { FilterChip("All", model.chats.size, machine == null, true) { machine = null } }
                    items(machines, key = { it.first }) { (m, online) ->
                        FilterChip(model.title(m), counts[m] ?: 0, machine == m, online) { machine = if (machine == m) null else m }
                    }
                }
            }
            PullToRefreshBox(isRefreshing = model.pulled, onRefresh = { model.pull() }, modifier = Modifier.weight(1f)) {
                val navBar = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = if (machines.size > 1) 4.dp else 8.dp, bottom = navBar + 12.dp)) {
                    when {
                        model.chatsError != null && list.isEmpty() -> item { Empty("Couldn't list the chats: ${model.chatsError}") }
                        model.fetched && list.isEmpty() -> item { Empty("No chats yet. Ask the assistant to start one.") }
                        !model.fetched && list.isEmpty() -> item { Empty("Loading…") }
                    }
                    model.chatsNote?.let { n ->
                        item(key = "note") { Text(n, fontSize = 12.sp, color = cs.onSurfaceVariant, modifier = Modifier.padding(horizontal = 6.dp, vertical = 6.dp)) }
                    }
                    for ((title, rows) in listOf("Live" to live, "Today & yesterday" to recent, "Earlier" to earlier)) {
                        if (rows.isEmpty()) continue
                        item(key = "h:$title") { SectionHeader(title, if (title == "Live") "${rows.size}" else null) }
                        item(key = "g:$title") {
                            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(cs.surfaceContainerLow)
                                .border(1.dp, cs.outlineVariant, RoundedCornerShape(14.dp))) {
                                rows.forEachIndexed { i, c ->
                                    if (i > 0) HorizontalDivider(Modifier.padding(start = 14.dp), color = cs.outlineVariant)
                                    ChatRow(c, model, showDevice = machine == null)
                                }
                            }
                        }
                    }
                    // The end of the list in view: the next page of older chats (again once it's in, if still in view)
                    if (model.more && list.isNotEmpty()) item(key = "more") {
                        LaunchedEffect(model.chats, model.busy) { model.loadMore() }
                        Row(Modifier.fillMaxWidth().padding(vertical = 16.dp), horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                            Spacer(Modifier.width(8.dp))
                            Text("Loading older chats…", fontSize = 12.sp, color = cs.onSurfaceVariant)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SectionHeader(title: String, sub: String?) {
    val cs = MaterialTheme.colorScheme
    Row(Modifier.padding(start = 6.dp, end = 6.dp, top = 16.dp, bottom = 7.dp), verticalAlignment = Alignment.Bottom) {
        Text(title.uppercase(), fontSize = 12.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.6.sp, color = cs.onSurfaceVariant)
        if (sub != null) Text(sub, fontSize = 12.sp, color = cs.onSurfaceVariant.copy(alpha = 0.7f), modifier = Modifier.padding(start = 8.dp))
    }
}

/** A machine to show the chats of (tapped again: all of them). */
@Composable
private fun FilterChip(name: String, count: Int, on: Boolean, online: Boolean, onClick: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(50)
    Row(Modifier.clip(shape).background(if (on) cs.onSurface else cs.surfaceContainerLow)
        .border(1.dp, if (on) cs.onSurface else cs.outlineVariant, shape).clickable(onClick = onClick)
        .padding(horizontal = 12.dp, vertical = 6.dp).alpha(if (online || on) 1f else 0.55f), verticalAlignment = Alignment.CenterVertically) {
        Text(name, fontSize = 13.sp, color = if (on) cs.surface else cs.onSurfaceVariant)
        if (count > 0) Text("$count", fontSize = 12.sp, color = (if (on) cs.surface else cs.onSurfaceVariant).copy(alpha = 0.6f),
            modifier = Modifier.padding(start = 5.dp))
    }
}

/** Chats of each agent per machine in a page of the Chats list. */
private const val PAGE = 25

private val AGENTS = mapOf("claude" to "Claude Code", "codex" to "Codex", "antigravity" to "Antigravity")

/** Each agent's tint (dark theme, light theme). */
private val TINTS = mapOf(
    "claude" to (Color(0xFFE08A6A) to Color(0xFFB9583A)),
    "codex" to (Color(0xFFC9C9CF) to Color(0xFF3A3B40)),
    "antigravity" to (Color(0xFF8AA9FF) to Color(0xFF3A6FE8)),
)

/** Any other agent's (a provider's) tint, picked from its name: a hue of its own, at the theme's shade. */
private fun providerTint(agent: String): Pair<Color, Color> {
    val hue = ((agent.hashCode() % 360 + 360) % 360).toFloat()
    return Color(ColorUtils.HSLToColor(floatArrayOf(hue, 0.55f, 0.70f))) to Color(ColorUtils.HSLToColor(floatArrayOf(hue, 0.55f, 0.36f)))
}

/** A scheduled run's chat ("schedule <name>: …"): the schedule's name. */
private val SCHEDULED = Regex("^schedule ([^:\\s]+):")

/** A chat: its name and status, then labels for its machine, folder and agent; tapping opens it (bringing it back first). */
@Composable
private fun ChatRow(c: ChatItem, model: DevicesModel, showDevice: Boolean) {
    val cs = MaterialTheme.colorScheme
    val ops = LocalOps.current
    val ctx = LocalContext.current
    val dark = cs.surface.luminance() < 0.5f
    val scheduled = SCHEDULED.find(c.label)?.groupValues?.get(1)
    val awake = c.url != null && c.running
    Column(Modifier.fillMaxWidth()
        .clickable {
            if (c.url == null) toast(ctx, "This chat has no link: it runs only on ${model.title(c.device)}")
            else model.open(c, go = { ops.openUrl(it) }, onError = { toast(ctx, "Couldn't open it: $it") })
        }
        .alpha(if (c.url == null) 0.7f else 1f)
        .padding(horizontal = 14.dp, vertical = 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(scheduled ?: c.label, fontSize = 15.sp, fontWeight = if (awake) FontWeight.SemiBold else FontWeight.Normal,
                color = if (awake) cs.onSurface else cs.onSurface.copy(alpha = 0.82f),
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Spacer(Modifier.width(10.dp))
            StatusPill(c, model.isOpening(c))
        }
        Spacer(Modifier.height(5.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            // Where, on the left (the machine, then the folder on it); the agent on the right, under the status
            Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                if (showDevice) Label(model.title(c.device), cs.onSurfaceVariant, cs.surfaceContainerHighest)
                folderName(c.cwd)?.let { Label(it, cs.onSurfaceVariant, cs.surfaceContainerHighest, Modifier.weight(1f, fill = false)) }
                if (scheduled != null) Label("scheduled", cs.onSurfaceVariant.copy(alpha = 0.75f), null)
            }
            Spacer(Modifier.width(10.dp))
            val tint = (TINTS[c.agent] ?: providerTint(c.agent)).let { if (dark) it.first else it.second }
            Label(AGENTS[c.agent] ?: c.agentLabel ?: c.agent, tint, tint.copy(alpha = 0.16f), bold = true)
        }
    }
}

/** A small label under a chat's name: filled, or outlined when it has no fill. */
@Composable
private fun Label(text: String, color: Color, fill: Color?, modifier: Modifier = Modifier, bold: Boolean = false) {
    val cs = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(6.dp)
    Text(text, fontSize = 11.5.sp, lineHeight = 13.sp, color = color, fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Normal,
        maxLines = 1, overflow = TextOverflow.Ellipsis,
        modifier = modifier.clip(shape).then(if (fill != null) Modifier.background(fill) else Modifier.border(1.dp, cs.outlineVariant, shape))
            .padding(horizontal = 7.dp, vertical = 3.dp))
}

/** Where a chat stands, as a label like the ones under its name: Working, Live, Waking (being brought back),
 * Local only (no link), else when it was last active. */
@Composable
private fun StatusPill(c: ChatItem, opening: Boolean) {
    val cs = MaterialTheme.colorScheme
    val green = if (cs.surface.luminance() < 0.5f) Color(0xFF3FB27F) else Color(0xFF1F8A58)
    val shape = RoundedCornerShape(6.dp)
    @Composable
    fun Tag(text: String, color: Color, fill: Color?, lead: @Composable (() -> Unit)? = null) {
        Row(Modifier.clip(shape).then(if (fill != null) Modifier.background(fill) else Modifier.border(1.dp, cs.outlineVariant, shape))
            .padding(horizontal = 7.dp, vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
            if (lead != null) { lead(); Spacer(Modifier.width(5.dp)) }
            Text(text, fontSize = 11.5.sp, lineHeight = 13.sp, color = color, fontWeight = if (fill != null) FontWeight.SemiBold else FontWeight.Normal)
        }
    }
    when {
        opening -> Tag("Waking", cs.primary, cs.primary.copy(alpha = 0.16f)) {
            CircularProgressIndicator(Modifier.size(9.dp), strokeWidth = 1.5.dp, color = cs.primary)
        }
        c.url == null -> Tag("Local only", cs.onSurfaceVariant.copy(alpha = 0.8f), null)
        c.state == "busy" -> {
            val pulse by rememberInfiniteTransition(label = "busy").animateFloat(1f, 0.3f,
                infiniteRepeatable(tween(600), RepeatMode.Reverse), label = "dot")
            Tag("Working", cs.primary, cs.primary.copy(alpha = 0.16f)) {
                Box(Modifier.size(6.dp).alpha(pulse).clip(CircleShape).background(cs.primary))
            }
        }
        c.state == "idle" -> Tag("Live", green, green.copy(alpha = 0.15f)) {
            Box(Modifier.size(6.dp).clip(CircleShape).background(green))
        }
        else -> Tag(ago(c.lastActive / 1000), cs.onSurfaceVariant, null)
    }
}

/** The folder a chat runs in, by its last part ("home" for the home folder, "scratch" for the desktop app's scratch folders). */
private fun folderName(p: String): String? {
    val t = p.trimEnd('/')
    return when {
        t.isEmpty() -> null
        t == "~" || Regex("^/(home|Users)/[^/]+$").matches(t) -> "home"
        else -> t.substringAfterLast('/').let { if (Regex("^scratch-\\d{4}-.*").matches(it)) "scratch" else it }
    }
}
