package io.github.otto.ui

import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.zIndex
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.material3.Button
import androidx.compose.material3.IconButton
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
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
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.material3.Icon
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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.rememberCoroutineScope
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
import io.github.otto.Tunnel
import io.github.otto.Clips
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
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
    /** The agents that can start a chat there: (agent, its name to show). */
    val starts: List<Pair<String, String>> = emptyList(),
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
                starts = info.optJSONArray("starts")?.let { a -> (0 until a.length()).mapNotNull { i -> a.optJSONObject(i) }
                    .mapNotNull { o -> o.str("agent")?.let { it to (o.str("label") ?: it) } } } ?: emptyList(),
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
    /** A search found it: by its name or folder ("title"), or by what was said in it ("text"); around the words. */
    val match: String? = null,
    val snippet: String? = null,
    /**
     * A pinned chat its machine doesn't list now (pinned(): its saved copy): why, in plain words ("pop-os is offline",
     * "Not in pop-os's list right now"). Its saved state isn't shown: opening it asks the machine to bring it back.
     */
    val missing: String? = null,
    /** The machine is offline (with missing). */
    val offline: Boolean = false,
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
            o.str("agentLabel"), o.optBoolean("wake"), o.str("match"), o.str("snippet"))
    }

    /** As its machine sent it (for keeping a pinned chat), without a search's match. */
    fun json(): JSONObject = JSONObject().put("device", device).put("id", id).put("name", name).put("title", title).put("cwd", cwd)
        .put("lastActive", lastActive).put("state", state).put("remote", remote).put("chat", chat).put("server", server)
        .put("agent", agent).put("url", link).put("urls", JSONArray(links)).put("agentLabel", agentLabel).put("wake", wake)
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

    /** Starting a chat waits for its agent (a Claude folder server, Codex's daemon, a first turn): up to two minutes. */
    private val starting: OkHttpClient by lazy { Clips.client().newBuilder().connectTimeout(5, TimeUnit.SECONDS).callTimeout(120, TimeUnit.SECONDS).build() }

    /** A new chat on a machine, in an agent, in a folder, with its first message: {agent, id, cwd, url?, how}. */
    fun start(device: String, agent: String, cwd: String, text: String): JSONObject =
        JSONObject(call(starting, "POST", "/devices/${enc(device)}/sessions/start", JSONObject().put("agent", agent).put("cwd", cwd).put("text", text)))

    /**
     * The folders a new chat in agent can start in, in dir (null: where its chats start): {dir, folders: [name]}. A
     * machine older than that: its Files listing, the same way.
     */
    fun folders(device: String, agent: String, dir: String?): JSONObject = try {
        JSONObject(call(quick, "GET", "/devices/${enc(device)}/sessions/folders?agent=${enc(agent)}" + (dir?.let { "&dir=${enc(it)}" } ?: "")))
    } catch (e: Exception) {
        if (e.message?.let { "not found" in it || "POST only" in it } != true) throw e
        val o = JSONObject(call(quick, "GET", "/devices/${enc(device)}/files/list?path=${enc(dir ?: "~")}"))
        val a = o.getJSONArray("entries")
        JSONObject().put("dir", dir ?: "~").put("folders", org.json.JSONArray((0 until a.length()).map { a.getJSONObject(it) }.filter { it.optBoolean("dir") }.map { it.getString("name") }))
    }
    /** fresh: its Claude app chats' titles asked of claude.ai now (pulled to refresh): slower. */
    fun chats(device: String, limit: Int, fresh: Boolean = false): String =
        call(if (fresh) searching else quick, "GET", "/devices/${enc(device)}/sessions?limit=$limit&all=1${if (fresh) "&fresh=1" else ""}")
    /** A search waits longer: a machine's first one asks claude.ai which chat each transcript is. */
    private val searching: OkHttpClient by lazy { Clips.client().newBuilder().connectTimeout(5, TimeUnit.SECONDS).callTimeout(40, TimeUnit.SECONDS).build() }
    fun search(device: String, q: String): String = call(searching, "GET", "/devices/${enc(device)}/sessions/search?q=${enc(q)}&limit=60")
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
 * machine's chats in one list for the Chats section. While it's in view they come live: the app watches them on its
 * tunnel (chats watch: box/relay/src/live.ts) and each machine's list, then what changes in it, is pushed. Without the
 * tunnel (the handle off, an older relay) they're asked for every minute instead. Pulled to refresh, they're asked
 * for fresh (claude.ai's titles too).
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

    /** Watching the chats on the tunnel now (Chats in view), and whether the relay took the watch (chats-on). */
    private var watching = false
    private var liveOn = false
    /** Each machine's list as pushed (rows by "<agent>/<id>", as JSON), and its "<epoch>:<version>". */
    private val liveRows = mutableMapOf<String, LinkedHashMap<String, JSONObject>>()
    private val liveVersion = mutableMapOf<String, String>()

    /** Each machine's last answer (its chats, whether it has older ones, its text for Store "chats"), by name. */
    private val got = mutableMapOf<String, List<ChatItem>>()
    private val gotMore = mutableMapOf<String, Boolean>()
    private val raw = mutableMapOf<String, String>()

    /** What the search box says, and what the machines found for it (each machine's as it answers). */
    var query by mutableStateOf("")
        private set
    var found by mutableStateOf<List<ChatItem>>(emptyList())
        private set
    var searching by mutableStateOf(false)
        private set
    /** The words the machines were last asked about (found is theirs). */
    var searched by mutableStateOf("")
        private set
    private var searchJob: Job? = null

    /** The pinned chats, in the order they were pinned: each as last seen, for when it isn't in the list. */
    var pins by mutableStateOf<Map<String, ChatItem>>(emptyMap())
        private set
    private val chatPrefs get() = ctx.getSharedPreferences("chats", Context.MODE_PRIVATE)

    init {
        Store.read(ctx, "devices")?.let { runCatching { devices = mark(DevicesApi.parseDevices(it)) } }
        // The chats as they were last time, at once: each machine's answer replaces its own as it comes
        Store.read(ctx, "chats")?.let { text ->
            runCatching {
                val o = JSONObject(text)
                for (k in o.keys()) { raw[k] = o.getString(k); got[k] = DevicesApi.parseChats(k, raw[k]!!) }
                chats = sorted(merged())
            }
        }
        chatPrefs.getString("pinned", null)?.let { text ->
            runCatching {
                val o = JSONObject(text)
                pins = o.keys().asSequence().associateWith { k -> o.getJSONObject(k).let { ChatItem.parse(it.getString("device"), it) } }
            }
        }
    }

    /** The machines whose chats are listed: online ones that have chats. */
    private fun chatMachines(ds: List<DeviceItem>) = ds.filter { it.online && it.isMachine && it.hasChats && "claude" in it.agents }.map { it.name }

    /**
     * Every listed machine's chats (all those known, before the machines are). Not the ones that run only on their
     * machine (no link: a terminal's Claude, a script's run): they can't be opened from here, so they aren't listed.
     */
    private fun merged(): List<ChatItem> {
        val on = chatMachines(devices).toSet()
        return got.filterKeys { devices.isEmpty() || it in on }.values.flatten().filter { it.url != null }
    }

    /**
     * By when each was last active, newest first, and by nothing else: whether a chat is live is a status on its row,
     * not a place in the list (a tap makes any chat live, and some agents bring every chat up with their server).
     */
    private val rank = compareByDescending<ChatItem> { it.lastActive }
    private fun sorted(list: List<ChatItem>) = list.sortedWith(rank)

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

    /**
     * The Chats section came into view (or went): its chats watched on the tunnel while it's there (pushed: nothing asked
     * every few seconds), else asked for every minute. Out of view, or the app in the background: not watched.
     */
    fun shown(on: Boolean) {
        if (on == onScreen) return
        onScreen = on
        loop?.cancel()
        loop = null
        if (!on) { unwatch(); return }
        // Rows keep their places while the list is on screen; each time it comes back (from anywhere, after any time
        // away, a swipe past too) it's sorted afresh: working chats first, then live ones, then the newest.
        resort()
        watch()
        loop = scope.launch {
            // A relay that takes the watch says so at once; one that doesn't (older, or no tunnel) gets asked. So does a
            // machine that hasn't pushed its chats (an older one): only those, while the rest are pushed.
            delay(3_000)
            while (isActive) {
                if (!liveOn || !Tunnel.connected) refresh()
                else refresh(only = { it !in liveRows })
                delay(60_000)
            }
        }
    }

    private fun known() = JSONObject().apply { liveVersion.forEach { (k, v) -> put(k, v) } }.toString()

    private fun watch() {
        watching = true
        liveOn = false
        Tunnel.onChats = { line -> scope.launch { onChats(line) } }
        Tunnel.onConnected = { scope.launch { if (watching) { liveOn = false; Tunnel.send("chats watch $limit ${known()}") } } }
        Tunnel.send("chats watch $limit ${known()}")
    }

    private fun unwatch() {
        if (!watching) return
        watching = false
        liveOn = false
        Tunnel.onChats = null
        Tunnel.onConnected = null
        Tunnel.send("chats unwatch")
    }

    /** A chats line from the relay: the watch taken, or a machine's list, what changed in it, or that it's gone. */
    private fun onChats(line: String) {
        if (!watching) return
        if (line == "chats-on") { liveOn = true; return }
        val w = line.split(" ", limit = 3)
        if (w.size < 3) return
        val name = w[1]
        val o = runCatching { JSONObject(w[2]) }.getOrNull() ?: return
        liveOn = true
        if (o.optBoolean("gone")) {
            liveRows.remove(name); liveVersion.remove(name)
            refreshDevices { chats = steady(merged()) }
            return
        }
        val epoch = o.optString("epoch")
        val rows: LinkedHashMap<String, JSONObject>
        if (o.optBoolean("full")) {
            rows = LinkedHashMap()
            o.optJSONArray("sessions")?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.let { rows[rowKey(it)] = it } }
        } else {
            val had = liveRows[name]
            // A change to a list this phone doesn't have: the relay's whole list, please
            if (had == null || liveVersion[name] != "$epoch:${o.optInt("base")}") {
                liveVersion.remove(name)
                Tunnel.send("chats watch $limit ${known()}")
                return
            }
            rows = had
            o.optJSONArray("changed")?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.let { rows[rowKey(it)] = it } }
            o.optJSONArray("removed")?.let { a -> for (i in 0 until a.length()) rows.remove(a.optString(i)) }
        }
        liveRows[name] = rows
        liveVersion[name] = "$epoch:${o.optInt("version")}"
        val sorted = rows.values.sortedByDescending { it.optDouble("lastActive", 0.0) }
        val text = JSONObject().put("sessions", JSONArray(sorted)).put("more", o.optBoolean("more")).toString()
        took(name, text)
        // A machine whose chats come before the hub said it's online (it just linked): the machines again
        if (name !in chatMachines(devices)) refreshDevices { chats = steady(merged()) }
        else chats = steady(merged())
        more = got.keys.any { gotMore[it] == true }
        chatsError = null
        fetched = true
        val keep = JSONObject().apply { raw.forEach { (k, v) -> put(k, v) } }.toString()
        scope.launch(Dispatchers.IO) { Store.write(ctx, "chats", keep) }
    }

    private fun rowKey(o: JSONObject) = "${o.optString("agent", "claude")}/${o.optString("id")}"

    /** A machine's chats as its text ({sessions, more}): what's shown and kept of it. */
    private fun took(name: String, text: String) {
        val list = runCatching { DevicesApi.parseChats(name, text) }.getOrNull() ?: return
        got[name] = list
        gotMore[name] = DevicesApi.hasMore(text)
        raw[name] = text
    }

    /**
     * Asks every machine for its chats, and shows each machine's as it answers (a slow one doesn't hold up the rest);
     * a machine that doesn't answer keeps what it sent last.
     */
    private suspend fun refresh(fresh: Boolean = false, only: (String) -> Boolean = { true }) {
        busy = true
        try {
            val ds = withContext(Dispatchers.IO) { mark(DevicesApi.parseDevices(DevicesApi.list())) }
            if (ds != devices) devices = ds
            hubDown = false
            val machines = chatMachines(ds)
            val failed = mutableListOf<String>()
            coroutineScope {
                machines.filter(only).map { name ->
                    launch {
                        val text = withContext(Dispatchers.IO) { runCatching { DevicesApi.chats(name, limit, fresh) }.getOrNull() }
                        val list = text?.let { runCatching { DevicesApi.parseChats(name, it) }.getOrNull() }
                        if (list == null) failed += name
                        else {
                            took(name, text)
                            // While pushed, changes come on top of this list now
                            if (name in liveRows) liveRows[name] = LinkedHashMap<String, JSONObject>().also { m ->
                                JSONObject(text).optJSONArray("sessions")?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.let { m[rowKey(it)] = it } }
                            }
                        }
                        // Until the list has an order, it's sorted as it fills in; after, rows keep their places
                        chats = if (order.isEmpty()) sorted(merged()) else steady(merged())
                    }
                }.joinAll()
            }
            chats = steady(merged())
            more = machines.any { gotMore[it] == true }
            chatsError = null
            chatsNote = if (failed.isEmpty()) null else "${failed.joinToString { title(it) }} didn't answer"
            fetched = true
            val keep = JSONObject().apply { raw.filterKeys { it in machines }.forEach { (k, v) -> put(k, v) } }.toString()
            withContext(Dispatchers.IO) { Store.write(ctx, "chats", keep) }
        } catch (e: Exception) {
            chatsError = e.message ?: e.toString()
            hubDown = true
        } finally {
            busy = false
            pulled = false
        }
    }

    /**
     * The search box changed: every online machine asked (after a pause in typing). What they find replaces the last
     * results all at once, when they've all answered (or after a few seconds, the slow ones' added when they do), so
     * the list doesn't jump about while typing: the last results stay until then, with the loader under the box.
     */
    fun search(q: String) {
        query = q
        searchJob?.cancel()
        val text = q.trim()
        if (text.length < 2) { found = emptyList(); searched = ""; searching = false; return }
        searching = true
        searchJob = scope.launch {
            delay(350)
            val each = mutableMapOf<String, List<ChatItem>>()
            var shown = false
            fun show() {
                found = each.values.flatten().sortedByDescending { it.lastActive }
                searched = text
                shown = true
            }
            try {
                coroutineScope {
                    val asks = chatMachines(devices).map { name ->
                        launch {
                            val r = withContext(Dispatchers.IO) { runCatching { DevicesApi.search(name, text) }.getOrNull() }
                            r?.let { runCatching { each[name] = DevicesApi.parseChats(name, it) } }
                            if (shown) show() // a slow machine's, after the rest were shown
                        }
                    }
                    withTimeoutOrNull(6000) { asks.joinAll() }
                    show()
                    searching = false
                    asks.joinAll()
                }
            } finally {
                if (query.trim() == text) searching = false
            }
        }
    }

    fun isPinned(c: ChatItem) = key(c) in pins

    /** Pins it at the top of Chats, or takes it off. */
    fun togglePin(c: ChatItem) {
        val k = key(c)
        pins = if (k in pins) pins - k else pins + (k to c.copy(match = null, snippet = null))
        val o = JSONObject().apply { pins.forEach { (k2, v) -> put(k2, v.json()) } }
        chatPrefs.edit().putString("pinned", o.toString()).apply()
    }

    /** How to show a machine: its label, else its name. */
    fun title(name: String) = devices.firstOrNull { it.name == name }?.title ?: name

    /** The list was scrolled to its end: the next page of older chats, when there are some. */
    fun loadMore() {
        if (!more || busy) return
        limit += PAGE
        if (watching) Tunnel.send("chats watch $limit ${known()}")
        scope.launch { refresh() }
    }

    /** The order chats were first shown in, so activity, a refresh or bringing one back doesn't move rows under a finger. */
    private var order = listOf<String>()
    /** Chats is on screen now (shown()). */
    private var onScreen = false

    /** The list sorted afresh (Chats came back into view, or was pulled to refresh). */
    private fun resort() {
        order = emptyList()
        chats = steady(merged())
    }

    fun key(c: ChatItem) = "${c.device}/${c.id}"

    /**
     * The most recently active first; once shown, a chat keeps its place (until Chats comes back into view, or is pulled
     * to refresh: resort()). New ones come in at the top, except older
     * ones than any shown (a next page), which go at the end.
     */
    private fun steady(list: List<ChatItem>): List<ChatItem> {
        val fresh = list.sortedWith(rank)
        if (order.isEmpty()) { order = fresh.map(::key); return fresh }
        val at = order.withIndex().associate { it.value to it.index }
        val oldest = fresh.filter { key(it) in at }.minOfOrNull { it.lastActive } ?: Double.MAX_VALUE
        val (older, newer) = fresh.filter { key(it) !in at }.partition { it.lastActive < oldest }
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

    /**
     * A pinned chat its machine doesn't list now, as its saved copy: never as it was then (Working, Live), but not
     * running, with why (ChatItem.missing). Opening it then asks its machine to bring it back. The pin stays: it shows
     * as listed again once its machine lists it.
     */
    fun unlisted(saved: ChatItem): ChatItem {
        val d = devices.firstOrNull { it.name == saved.device }
        val name = title(saved.device)
        val offline = d != null && !d.online
        val why = when {
            offline -> "$name is offline"
            !fetched -> null
            else -> "Not in $name's list right now"
        }
        return saved.copy(state = "not running", missing = why, offline = offline)
    }

    /** Pulled to refresh: every machine asked now, claude.ai's titles and archives too (what that changes is pushed as well). */
    fun pull() {
        pulled = true
        resort()
        scope.launch { refresh(fresh = true) }
    }

    fun destroy() {
        unwatch()
        scope.cancel()
    }
}

/**
 * The Chats section: every machine's chats in one list (pinned ones first, then by when each was last active: Today,
 * Yesterday, Earlier; live or working is a label on the row), each with
 * its machine and agent. A claude.ai chat opens at its link (https://claude.ai/code/<session>), in whichever app the
 * phone gives such links to; one that's asleep (its Remote Control server stopped, or its Claude gone) is brought back
 * first, and says "starting…" meanwhile. A chat that runs only on its machine has no link, and says so. New chats: ask
 * the assistant. The search box finds chats by name or folder at once, and the machines find them by what was said
 * in them. A long press: Pin / Unpin.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatsScreen(model: DevicesModel) {
    val cs = MaterialTheme.colorScheme
    val sheets = remember { Sheets() }
    val listState = rememberLazyListState()
    val ui = rememberCoroutineScope()
    var machine by remember { mutableStateOf<String?>(null) }
    val draft = remember { Draft() } // a new chat being set up (NewChat, in a sheet), kept if the sheet goes away
    val ops = LocalOps.current
    // Machines that list chats (offline ones dimmed), with how many chats each has
    val counts = model.chats.groupingBy { it.device }.eachCount()
    val machines = (model.devices.filter { it.isMachine && it.hasChats && "claude" in it.agents }.map { it.name to it.online } +
        counts.keys.map { it to true }).distinctBy { it.first }
    if (machine != null && machines.none { it.first == machine }) machine = null
    val mine = { c: ChatItem -> machine == null || c.device == machine }
    val q = model.query.trim()
    // What's on screen changes only when a search has answered (or the box is cleared): typing alone keeps it, the
    // loader at the top saying a search is on. shownFor: the words the results on screen are for; none, the list.
    val shownFor = model.searched
    val searchingNow = shownFor.isNotEmpty()
    val list = model.chats.filter(mine)
    // Pinned: each one as listed now, else as it was last seen (an older chat than the list reaches)
    val known = machines.map { it.first }.toSet()
    val pinned = model.pins.map { (k, saved) -> model.chats.firstOrNull { model.key(it) == k } ?: model.unlisted(saved) }
        .filter { mine(it) && (it.device in known || known.isEmpty()) }
    val pinnedKeys = model.pins.keys
    val rest = list.filter { model.key(it) !in pinnedKeys }
    val startOfToday = java.time.LocalDate.now().atStartOfDay(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
    val startOfYesterday = startOfToday - 24 * 3600_000L
    val today = rest.filter { it.lastActive >= startOfToday }
    val yesterday = rest.filter { it.lastActive >= startOfYesterday && it.lastActive < startOfToday }
    val earlier = rest.filter { it.lastActive < startOfYesterday }
    // A search: what the machines found, with the chats here whose name or folder match, for the same words
    val results = if (!searchingNow) emptyList() else {
        val needle = shownFor.lowercase()
        val here = (model.chats + pinned).distinctBy { model.key(it) }.filter {
            it.label.lowercase().contains(needle) || folderName(it.cwd)?.lowercase()?.contains(needle) == true
        }
        val theirs = model.found
        val keys = theirs.map { model.key(it) }.toSet()
        // A machine's find carries the chat's state as of the search; the list's is newer
        (theirs.map { f -> model.chats.firstOrNull { model.key(it) == model.key(f) }?.copy(match = f.match, snippet = f.snippet) ?: f } +
            here.filter { model.key(it) !in keys }).filter { mine(it) && it.url != null }.sortedByDescending { it.lastActive }
    }
    Box(Modifier.fillMaxSize()) {
    Surface(Modifier.fillMaxSize(), color = cs.surface) {
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.fillMaxWidth().height(2.dp)) {
                if ((model.busy && !model.fetched && list.isEmpty()) || model.searching) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { SearchBox(model.query, onChange = { model.search(it) }) }
                // A new chat, on any machine that can start one
                if (model.devices.any { it.online && it.starts.isNotEmpty() }) Box(Modifier.padding(end = 12.dp).size(44.dp).clip(CircleShape)
                    .background(cs.surfaceContainerHigh).clickable {
                        sheets.show { NewChat(model, machine, draft, ui, onClose = { sheets.dismiss() }, open = { ops.openUrl(it) }) }
                    }, contentAlignment = Alignment.Center) {
                    Icon(Ic.plus, "New chat", Modifier.size(20.dp), tint = cs.onSurface)
                }
            }
            // The machine filter stays put above the list (it's the main filter), rather than scrolling away under the top bar
            if (machines.size > 1) {
                val dark = cs.surface.luminance() < 0.5f
                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp), contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 2.dp, bottom = 8.dp)) {
                    item { FilterChip("All", model.chats.size, machine == null, true) { machine = null } }
                    items(machines, key = { it.first }) { (m, online) ->
                        val dot = hashTint(m).let { if (dark) it.first else it.second }
                        FilterChip(model.title(m), counts[m] ?: 0, machine == m, online, dot = dot) { machine = if (machine == m) null else m }
                    }
                }
            }
            PullToRefreshBox(isRefreshing = model.pulled, onRefresh = { model.pull() }, modifier = Modifier.weight(1f)) {
                val navBar = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
                LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 4.dp, bottom = navBar + 12.dp)) {
                    // A chat just pinned: the list goes to the top, where it now is
                    val onLong = { c: ChatItem -> sheets.show { ChatSheet(c, model, sheets) { ui.launch { listState.animateScrollToItem(0) } } } }
                    if (searchingNow) {
                        item(key = "h:results") { SectionHeader("Results", if (results.isEmpty()) null else "${results.size}") }
                        if (results.isNotEmpty()) item(key = "g:results") { Group(results, model, machine == null, shownFor, onLong) }
                        else item { Empty("No chats mention \"$shownFor\".") }
                        return@LazyColumn
                    }
                    when {
                        model.chatsError != null && list.isEmpty() && pinned.isEmpty() -> item { Empty("Couldn't list the chats: ${model.chatsError}") }
                        model.fetched && list.isEmpty() && pinned.isEmpty() -> item { Empty("No chats yet. Ask the assistant to start one.") }
                        !model.fetched && list.isEmpty() && pinned.isEmpty() -> item { Empty("Loading…") }
                    }
                    model.chatsNote?.let { n ->
                        item(key = "note") { Text(n, fontSize = 12.sp, color = cs.onSurfaceVariant, modifier = Modifier.padding(horizontal = 6.dp, vertical = 6.dp)) }
                    }
                    for ((title, rows) in listOf("Pinned" to pinned, "Today" to today, "Yesterday" to yesterday, "Earlier" to earlier)) {
                        if (rows.isEmpty()) continue
                        item(key = "h:$title") { SectionHeader(title, null) }
                        item(key = "g:$title") { Group(rows, model, machine == null, null, onLong) }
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
    SheetHost(sheets)
    }
}

/** Chats in a rounded group, with dividers. */
@Composable
private fun Group(rows: List<ChatItem>, model: DevicesModel, showDevice: Boolean, query: String?, onLong: (ChatItem) -> Unit) {
    val cs = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(cs.surfaceContainerLow)
        .border(1.dp, cs.outlineVariant, RoundedCornerShape(14.dp))) {
        rows.forEachIndexed { i, c ->
            if (i > 0) HorizontalDivider(Modifier.padding(start = 14.dp), color = cs.outlineVariant)
            ChatRow(c, model, showDevice, query, onLong = { onLong(c) })
        }
    }
}

/** The search box above the list: words to look for in the chats' names, folders and what was said in them. */
@Composable
private fun SearchBox(value: String, onChange: (String) -> Unit) {
    val cs = MaterialTheme.colorScheme
    val focus = LocalFocusManager.current
    Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 8.dp).clip(RoundedCornerShape(12.dp))
        .background(cs.surfaceContainerHigh).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Ic.search, null, Modifier.size(18.dp), tint = cs.onSurfaceVariant)
        Spacer(Modifier.width(10.dp))
        Box(Modifier.weight(1f).padding(vertical = 11.dp)) {
            if (value.isEmpty()) Text("Search chats", fontSize = 15.sp, color = cs.onSurfaceVariant.copy(alpha = 0.8f))
            BasicTextField(value, onChange, Modifier.fillMaxWidth(), singleLine = true,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = cs.onSurface, fontSize = 15.sp),
                cursorBrush = SolidColor(cs.primary),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }))
        }
        if (value.isNotEmpty()) Box(Modifier.size(32.dp).clip(CircleShape).clickable { onChange(""); focus.clearFocus() }, contentAlignment = Alignment.Center) {
            Icon(Ic.close, "Clear", Modifier.size(16.dp), tint = cs.onSurfaceVariant)
        }
    }
}

/** A new chat being set up: kept while the Chats screen is, so a sheet closed by mistake opens as it was. */
@Stable
private class Draft {
    var machine by mutableStateOf<String?>(null)
    var agent by mutableStateOf<String?>(null)
    var folder by mutableStateOf(TextFieldValue(""))
    /** The folder the agent's chats start in (home, or a provider's own: /work), the field's start. */
    var root by mutableStateOf<String?>(null)
    var text by mutableStateOf("")
    var busy by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
}

/**
 * A new chat, in a sheet: on a machine, in one of the agents that can start one there, in a folder, with its first
 * message. The folder is typed, from where the agent's chats start (home; a sandbox's own folder for a provider that
 * has one); the folders there that start with what's typed show above it, and a tap takes one and goes on into it.
 * Started, the chat opens in its agent's app.
 */
@Composable
private fun NewChat(model: DevicesModel, first: String?, d: Draft, scope: kotlinx.coroutines.CoroutineScope,
                    onClose: () -> Unit, open: (String) -> Unit) {
    val cs = MaterialTheme.colorScheme
    val machines = model.devices.filter { it.online && it.isMachine && it.starts.isNotEmpty() }
    if (d.machine == null || machines.none { it.name == d.machine })
        d.machine = first?.takeIf { f -> machines.any { it.name == f } } ?: machines.firstOrNull()?.name
    val m = machines.firstOrNull { it.name == d.machine }
    if (m != null && m.starts.none { it.first == d.agent }) d.agent = m.starts.firstOrNull()?.first
    // Where the agent's chats start: asked of the machine; the field goes there when that changes (another machine, or
    // an agent with folders of its own), and keeps what's typed otherwise
    LaunchedEffect(d.machine, d.agent) {
        val at = d.machine ?: return@LaunchedEffect
        val agent = d.agent ?: return@LaunchedEffect
        val root = try { withContext(Dispatchers.IO) { DevicesApi.folders(at, agent, null) }.optString("dir", "~") } catch (e: Exception) { "~" }
        if (root != d.root || d.folder.text.isEmpty()) {
            val start = root.trimEnd('/') + "/"
            d.folder = TextFieldValue(start, TextRange(start.length))
        }
        d.root = root
    }
    // What's typed: the folder up to its last /, listed; after it, the start of a folder's name there
    val typed = d.folder.text
    val cut = typed.lastIndexOf('/')
    val dir = if (cut < 0) typed.ifEmpty { "~" } else typed.substring(0, cut).ifEmpty { "/" }
    val prefix = if (cut < 0) "" else typed.substring(cut + 1)
    var dirs by remember { mutableStateOf<List<String>>(emptyList()) }
    var dirError by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(d.machine, d.agent, dir) {
        val at = d.machine ?: return@LaunchedEffect
        val agent = d.agent ?: return@LaunchedEffect
        dirError = null
        dirs = try {
            val o = withContext(Dispatchers.IO) { DevicesApi.folders(at, agent, dir) }
            val a = o.getJSONArray("folders")
            (0 until a.length()).map { a.getString(it) }
        } catch (e: Exception) { dirError = e.message; emptyList() }
    }
    val offered = dirs.filter { it.startsWith(prefix, ignoreCase = true) && (prefix.startsWith(".") || !it.startsWith(".")) && it != prefix }
    val cwd = typed.trim().trimEnd('/').ifEmpty { "~" }
    val ready = d.machine != null && d.agent != null && d.text.isNotBlank() && !d.busy
    val start = {
        d.busy = true
        d.error = null
        val (at, agent, text) = Triple(d.machine!!, d.agent!!, d.text.trim())
        scope.launch {
            try {
                val r = withContext(Dispatchers.IO) { DevicesApi.start(at, agent, cwd, text) }
                d.text = ""
                model.pull()
                onClose()
                r.optString("url").takeIf { it.isNotEmpty() }?.let(open)
            } catch (e: Exception) {
                d.error = e.message ?: e.toString()
            } finally { d.busy = false }
        }
        Unit
    }
    // The folder suggestions: a card over what's above the field, as tall as there's room for in the sheet's view
    var root by remember { mutableStateOf<LayoutCoordinates?>(null) }
    var field by remember { mutableStateOf<LayoutCoordinates?>(null) }
    var focused by remember { mutableStateOf(false) }
    val density = androidx.compose.ui.platform.LocalDensity.current
    // No fill: a filled box shows a square patch behind the label where it cuts the border
    val colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = cs.outlineVariant)
    Box(Modifier.fillMaxWidth().onGloballyPositioned { root = it }) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            Row(Modifier.fillMaxWidth().padding(start = 6.dp, top = 2.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("New chat", style = MaterialTheme.typography.titleLarge, color = cs.onSurface, modifier = Modifier.weight(1f))
                if (d.busy) androidx.compose.material3.CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            }
            if (machines.isEmpty()) { Empty("No machine online can start a chat."); return@Column }
            SectionHeader("Machine", null)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(machines, key = { it.name }) { x -> FilterChip(x.title, 0, x.name == d.machine, true) { d.machine = x.name } }
            }
            SectionHeader("Agent", null)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(m?.starts ?: emptyList(), key = { it.first }) { (a, label) -> FilterChip(label, 0, a == d.agent, true) { d.agent = a } }
            }
            Spacer(Modifier.height(18.dp))
            OutlinedTextField(d.folder, { d.folder = it }, Modifier.fillMaxWidth().onGloballyPositioned { field = it }.onFocusChanged { focused = it.isFocused },
                label = { Text("Folder") }, singleLine = true, shape = RoundedCornerShape(12.dp), colors = colors,
                leadingIcon = { Icon(Ic.folder, null, Modifier.size(18.dp), tint = cs.onSurfaceVariant) },
                isError = dirError != null, supportingText = dirError?.let { e -> { Text(e) } },
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next))
            Spacer(Modifier.height(10.dp))
            // The start button in the message box's bottom-right corner (the text keeps clear of it on the right)
            Box(Modifier.fillMaxWidth()) {
                OutlinedTextField(d.text, { d.text = it }, Modifier.fillMaxWidth(), label = { Text("First message") },
                    placeholder = { Text("What should it do?") }, minLines = 3, maxLines = 8, shape = RoundedCornerShape(12.dp), colors = colors,
                    trailingIcon = { Spacer(Modifier.width(36.dp)) })
                Box(Modifier.align(Alignment.BottomEnd).padding(end = 10.dp, bottom = 10.dp).size(36.dp).clip(CircleShape)
                    .background(if (ready) cs.primary else cs.surfaceContainerHighest)
                    .clickable(enabled = ready) { start() }, contentAlignment = Alignment.Center) {
                    Icon(Ic.send, "Start", Modifier.size(18.dp), tint = if (ready) cs.onPrimary else cs.onSurfaceVariant)
                }
            }
            if (d.error != null) Text("Couldn't start it: ${d.error}", fontSize = 13.sp, color = cs.error, modifier = Modifier.padding(horizontal = 6.dp, vertical = 10.dp))
            Spacer(Modifier.height(12.dp))
        }
        val r = root; val f = field
        if (focused && offered.isNotEmpty() && r != null && f != null && r.isAttached && f.isAttached) {
            val top = r.localPositionOf(f, Offset.Zero)
            val shown = r.windowToLocal(Offset(0f, r.boundsInWindow().top)).y // the top of the sheet's view, scrolled
            val gap = with(density) { 6.dp.toPx() }
            val room = top.y - shown - gap * 2
            val most = with(density) { 232.dp.toPx() }
            val rowH = with(density) { 44.dp.toPx() }
            val h = minOf(most, room, rowH * offered.size + gap * 2)
            if (h >= rowH) {
                Surface(Modifier.offset { IntOffset(top.x.toInt(), (top.y - gap - h).toInt()) }.zIndex(1f)
                    .size(with(density) { f.size.width.toDp() }, with(density) { h.toDp() }),
                    shape = RoundedCornerShape(12.dp), color = cs.surfaceContainerHighest, shadowElevation = 6.dp) {
                    Column(Modifier.verticalScroll(rememberScrollState()).padding(vertical = 6.dp)) {
                        for (name in offered) Row(Modifier.fillMaxWidth().height(44.dp).clickable {
                            val next = typed.substring(0, cut + 1).ifEmpty { "$dir/" } + name + "/"
                            d.folder = TextFieldValue(next, TextRange(next.length))
                        }.padding(horizontal = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(Ic.folder, null, Modifier.size(18.dp), tint = cs.onSurfaceVariant)
                            Spacer(Modifier.width(12.dp))
                            Text(name, fontSize = 15.sp, color = cs.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}

/** A chat's long-press sheet: Pin or Unpin (more to come). */
@Composable
private fun ChatSheet(c: ChatItem, model: DevicesModel, sheets: Sheets, pinned: () -> Unit) {
    SheetTitle(c.label)
    if (c.cwd.isNotEmpty()) {
        Text(c.cwd, Modifier.padding(start = 24.dp, end = 24.dp, bottom = 8.dp),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
    val on = model.isPinned(c)
    SheetRow(if (on) Ic.unpin else Ic.pin, if (on) "Unpin" else "Pin", if (on) "Take it off the top of Chats" else "Keep it at the top of Chats") {
        sheets.dismiss()
        model.togglePin(c)
        if (!on) pinned()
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
private fun FilterChip(name: String, count: Int, on: Boolean, online: Boolean, dot: Color? = null, onClick: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(50)
    Row(Modifier.clip(shape).background(if (on) cs.onSurface else cs.surfaceContainerLow)
        .border(1.dp, if (on) cs.onSurface else cs.outlineVariant, shape).clickable(onClick = onClick)
        .padding(horizontal = 12.dp, vertical = 6.dp).alpha(if (online || on) 1f else 0.55f), verticalAlignment = Alignment.CenterVertically) {
        if (dot != null && !on) {
            Box(Modifier.size(6.dp).clip(CircleShape).background(dot))
            Spacer(Modifier.width(5.dp))
        }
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

/** A tint picked from a name (a device or a custom provider): a hue of its own, at the theme's shade. */
private fun hashTint(name: String): Pair<Color, Color> {
    val hue = ((name.hashCode() % 360 + 360) % 360).toFloat()
    return Color(ColorUtils.HSLToColor(floatArrayOf(hue, 0.55f, 0.70f))) to Color(ColorUtils.HSLToColor(floatArrayOf(hue, 0.55f, 0.36f)))
}

/** A scheduled run's chat ("schedule <name>: …"): the schedule's name. */
private val SCHEDULED = Regex("^schedule ([^:\\s]+):")

/** A chat: its name on top, then its machine and agent on the left and its status on the right; tapping opens it (bringing it back first). */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatRow(c: ChatItem, model: DevicesModel, showDevice: Boolean, query: String? = null, onLong: () -> Unit = {}) {
    val cs = MaterialTheme.colorScheme
    val ops = LocalOps.current
    val ctx = LocalContext.current
    val dark = cs.surface.luminance() < 0.5f
    val scheduled = SCHEDULED.find(c.label)?.groupValues?.get(1)
    val awake = c.url != null && c.running
    Column(Modifier.fillMaxWidth()
        .combinedClickable(onLongClick = onLong) {
            if (c.url == null) toast(ctx, "This chat has no link: it runs only on ${model.title(c.device)}")
            else if (c.offline) toast(ctx, "Can't open it: ${c.missing}")
            else model.open(c, go = { ops.openUrl(it) }, onError = { toast(ctx, "Couldn't open it: $it") })
        }
        .alpha(if (c.url == null) 0.7f else 1f)
        .padding(horizontal = 14.dp, vertical = 12.dp)) {
        Text(scheduled ?: c.label, fontSize = 15.sp, fontWeight = if (awake) FontWeight.SemiBold else FontWeight.Normal,
            color = if (awake) cs.onSurface else cs.onSurface.copy(alpha = 0.82f),
            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.fillMaxWidth())
        // A pinned chat its machine doesn't list now: why
        if (c.missing != null) {
            Spacer(Modifier.height(3.dp))
            Text(c.missing, fontSize = 12.5.sp, color = cs.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        // A search's find: what was said around the words, the words in bold
        if (query != null && c.snippet != null) {
            Spacer(Modifier.height(4.dp))
            Text(highlight(c.snippet, query, cs.onSurface), fontSize = 13.sp, lineHeight = 17.sp, color = cs.onSurfaceVariant,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Spacer(Modifier.height(6.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            // Which machine and agent, right under the name; status on the right
            Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                if (showDevice) {
                    val devTint = hashTint(c.device).let { if (dark) it.first else it.second }
                    Label(model.title(c.device), devTint, devTint.copy(alpha = 0.16f), Modifier.weight(1f, fill = false), bold = true)
                }
                val tint = (TINTS[c.agent] ?: hashTint(c.agent)).let { if (dark) it.first else it.second }
                Label(AGENTS[c.agent] ?: c.agentLabel ?: c.agent, tint, tint.copy(alpha = 0.16f), bold = true)
                if (scheduled != null) Label("scheduled", cs.onSurfaceVariant.copy(alpha = 0.75f), null)
            }
            Spacer(Modifier.width(10.dp))
            StatusPill(c, model.isOpening(c))
        }
    }
}

/** text with each place it says words (any case) in bold. */
private fun highlight(text: String, words: String, color: Color) = buildAnnotatedString {
    val lower = text.lowercase()
    val w = words.lowercase()
    var at = 0
    while (w.isNotEmpty()) {
        val i = lower.indexOf(w, at)
        if (i < 0) break
        append(text.substring(at, i))
        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = color)) { append(text.substring(i, i + w.length)) }
        at = i + w.length
    }
    append(text.substring(at))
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
        c.offline -> Tag("Offline", cs.onSurfaceVariant.copy(alpha = 0.8f), null)
        c.missing != null -> Tag("Not found", cs.onSurfaceVariant.copy(alpha = 0.8f), null)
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
