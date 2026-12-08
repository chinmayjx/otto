package io.github.otto.ui

import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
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
import java.time.Instant
import java.util.concurrent.TimeUnit

// The user's machines (devices) on the hub, as the second screen's grid shows them: a column each, with its chats, the
// schedules aimed at it, and (for the relay's own machine) Files, Terminal, Desktop and Status. All through the box API
// (the relay's /devices… routes, box/relay/src/devices.ts), as the other native sections reach the box.

data class DeviceItem(
    val name: String, val online: Boolean, val since: String?, val lastSeen: String?,
    val host: String, val cwd: String, val agents: List<String>, val hub: Boolean, val serves: List<String>?,
) {
    /** It has chats (the assistant's container has none: it serves otto-bots only). */
    val hasChats get() = serves?.contains("sessions") ?: true

    /** The relay's own machine: where Files, Terminal, Desktop and Status are today. */
    val isBox get() = hub && serves?.contains("bots") != true

    companion object {
        fun parse(o: JSONObject): DeviceItem {
            val info = o.optJSONObject("info") ?: JSONObject()
            return DeviceItem(
                o.getString("name"), o.optString("state") == "online", o.str("since"), o.str("lastSeen"),
                info.optString("host"), info.optString("cwd", "~"), info.optJSONArray("agents").strings(),
                info.optBoolean("hub"), info.optJSONArray("serves")?.strings(),
            )
        }
    }
}

data class ChatItem(
    val device: String, val id: String, val name: String, val title: String, val cwd: String,
    val lastActive: Double, val state: String, val remote: Boolean,
) {
    val label get() = name.ifEmpty { title }.ifEmpty { "(untitled)" }
    val running get() = state == "busy" || state == "idle"

    companion object {
        fun parse(device: String, o: JSONObject) = ChatItem(device, o.getString("id"), o.optString("name"), o.optString("title"),
            o.optString("cwd"), o.optDouble("lastActive", 0.0), o.optString("state"), o.optBoolean("remote"))
    }
}

private fun JSONObject.str(k: String): String? = if (isNull(k)) null else optString(k).ifEmpty { null }
private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { getString(it) }

/** The hub's devices and their chats, through the relay's box API. Blocking: call off the main thread. */
object DevicesApi {
    private val JSON = "application/json".toMediaType()
    /** Lists: a slow device mustn't hold the others. */
    private val quick: OkHttpClient by lazy { Clips.client().newBuilder().callTimeout(15, TimeUnit.SECONDS).build() }
    /** Starting and sending can take the relay's 70 s. */
    private val slow: OkHttpClient by lazy { Clips.client().newBuilder().readTimeout(90, TimeUnit.SECONDS).build() }

    /** The sender's header, as the CLI puts it on what it sends (cli/src/sessions.ts). */
    const val HEADER = "[From the user, in the Otto app, via Otto. Reply to the user with: otto send otto_voice \"…\"]"

    private fun call(client: OkHttpClient, method: String, path: String, body: JSONObject? = null): String {
        val b = Request.Builder().url("${Clips.BASE}$path")
        if (body != null) b.method(method, body.toString().toRequestBody(JSON))
        return client.newCall(b.build()).execute().use { r ->
            val text = r.body?.string() ?: ""
            if (!r.isSuccessful) throw java.io.IOException(text.trim().ifEmpty { "the box said ${r.code}" })
            text
        }
    }

    fun list(): String = call(quick, "GET", "/devices")
    fun chats(device: String, limit: Int = 20): String = call(quick, "GET", "/devices/${enc(device)}/sessions?limit=$limit")

    fun start(device: String, text: String, cwd: String?, name: String?): JSONObject {
        val b = JSONObject().put("text", "$HEADER\n\n$text")
        if (!cwd.isNullOrBlank()) b.put("cwd", cwd.trim())
        if (!name.isNullOrBlank()) b.put("name", name.trim())
        return JSONObject(call(slow, "POST", "/devices/${enc(device)}/sessions", b))
    }

    fun send(device: String, chat: String, text: String): JSONObject =
        JSONObject(call(slow, "POST", "/devices/${enc(device)}/sessions/send", JSONObject().put("chat", chat).put("text", "$HEADER\n\n$text")))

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

/** What the grid shows instead of the columns: a chat (to send into it), or a new chat on a device. */
sealed class GridPage {
    object Grid : GridPage()
    class Chat(val chat: ChatItem) : GridPage()
    class NewChat(val device: DeviceItem) : GridPage()
    class AllChats(val device: DeviceItem) : GridPage()
}

/**
 * The grid's state: the devices, each one's chats (or why they couldn't be listed), and the schedules by device. It
 * opens with what it showed last (Store, "grid") and refreshes every 10 s while it's shown.
 */
@Stable
class DevicesModel(private val ctx: Context) {
    var devices by mutableStateOf<List<DeviceItem>>(emptyList())
        private set
    var chats by mutableStateOf<Map<String, List<ChatItem>>>(emptyMap())
        private set
    var chatErrors by mutableStateOf<Map<String, String>>(emptyMap())
        private set
    var schedules by mutableStateOf<Map<String, List<ScheduleItem>>>(emptyMap())
        private set
    var zone by mutableStateOf("Asia/Kolkata")
        private set
    var busy by mutableStateOf(false)
        private set
    var fetched by mutableStateOf(false)
        private set
    /** Not connected to the box: what's shown is the cache. */
    var error by mutableStateOf<String?>(null)
        private set
    var page by mutableStateOf<GridPage>(GridPage.Grid)
    var sending by mutableStateOf(false)
        private set
    var sendError by mutableStateOf<String?>(null)

    private val scope = MainScope()
    private var loop: Job? = null
    private var loaded = false

    /** The grid came up (or went): the cache at once, then the box's, every 10 s while it's up. */
    fun shown(on: Boolean) {
        loop?.cancel()
        loop = null
        if (!on) return
        page = GridPage.Grid
        sendError = null
        if (!loaded) { loaded = true; Store.read(ctx, "grid")?.let { runCatching { apply(JSONObject(it), cached = true) } } }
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
            val snap = withContext(Dispatchers.IO) {
                val list = DevicesApi.list()
                val ds = DevicesApi.parseDevices(list)
                val out = JSONObject().put("devices", JSONObject(list))
                val cs = JSONObject()
                ds.filter { it.online && it.hasChats }.map { d ->
                    async { d.name to runCatching { JSONObject(DevicesApi.chats(d.name)) } }
                }.awaitAll().forEach { (n, r) ->
                    cs.put(n, r.fold({ it }, { JSONObject().put("error", it.message ?: it.toString()) }))
                }
                out.put("chats", cs)
                runCatching { SchedulesApi.raw() }.getOrNull()?.let { out.put("schedules", JSONObject(it)) }
                out
            }
            apply(snap, cached = false)
            Store.write(ctx, "grid", snap.toString())
            error = null
            fetched = true
        } catch (e: Exception) {
            error = "Not connected to the box"
        } finally {
            busy = false
        }
    }

    private fun apply(o: JSONObject, cached: Boolean) {
        val ds = DevicesApi.parseDevices(o.getJSONObject("devices").toString())
        val cs = o.optJSONObject("chats") ?: JSONObject()
        val chatsNow = HashMap<String, List<ChatItem>>()
        val errs = HashMap<String, String>()
        for (d in ds) {
            val c = cs.optJSONObject(d.name)
            when {
                c == null -> chats[d.name]?.let { chatsNow[d.name] = it } // offline: as last seen
                c.has("error") -> errs[d.name] = c.getString("error")
                else -> chatsNow[d.name] = DevicesApi.parseChats(d.name, c.toString())
            }
        }
        devices = ds
        chats = chatsNow
        chatErrors = errs
        o.optJSONObject("schedules")?.let { s ->
            val (tz, items) = SchedulesApi.parse(s)
            zone = tz
            schedules = items.filter { it.device != null }.groupBy { it.device!! }
        }
        if (cached) error = null
    }

    fun send(chat: ChatItem, text: String) = act({ DevicesApi.send(chat.device, chat.id, text) }) { r ->
        toast(ctx, if (r.optString("how") == "live") "Sent (live)" else "Sent (resumed in the background)")
    }

    fun start(device: DeviceItem, text: String, cwd: String, name: String) = act({ DevicesApi.start(device.name, text, cwd, name) }) {
        toast(ctx, "Started on ${device.name}")
    }

    private fun act(f: () -> JSONObject, done: (JSONObject) -> Unit) {
        if (sending) return
        sending = true
        sendError = null
        scope.launch {
            try {
                val r = withContext(Dispatchers.IO) { f() }
                done(r)
                page = GridPage.Grid
                refresh()
            } catch (e: Exception) {
                sendError = e.message ?: e.toString()
            } finally {
                sending = false
            }
        }
    }

    fun copy(chat: ChatItem) = copyText(ctx, "otto sessions send --device ${chat.device} ${chat.id.take(8)} \"\"", "Copied the command")

    fun offlineTap(d: DeviceItem) = toast(ctx, "${d.name} is offline")

    fun destroy() = scope.cancel()
}

/** A section of the second screen, as a chip or a tool in the grid. */
class GridSection(val icon: Int, val name: String, val sub: String?, val current: Boolean, val open: () -> Unit)

/**
 * The grid, under the second screen's top bar in place of the section menu: on top, the sections that are the phone's
 * and the hub's (chips); under them, a column per device: its state, its chats (a tap sends into one; + New chat), its
 * schedules, and on the relay's own machine its tools. Offline devices are dimmed, with their chats as last seen.
 */
@Composable
fun DeviceGrid(model: DevicesModel, chips: List<GridSection>, tools: List<GridSection>) {
    val cs = MaterialTheme.colorScheme
    val maxH = (LocalConfiguration.current.screenHeightDp * 0.8f).dp
    Column(Modifier.heightIn(max = maxH).padding(vertical = 8.dp)) {
        when (val p = model.page) {
            is GridPage.Chat -> ChatPage(model, p.chat)
            is GridPage.NewChat -> NewChatPage(model, p.device)
            is GridPage.AllChats -> AllChatsPage(model, p.device)
            GridPage.Grid -> {
                val box = model.devices.firstOrNull { it.isBox && it.hasChats }
                val top = if (box == null) chips + tools else chips
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    top.forEach { Chip(it) }
                }
                Box(Modifier.fillMaxWidth().height(2.dp).padding(horizontal = 12.dp)) {
                    if (model.busy && !model.fetched) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
                }
                model.error?.let {
                    Text(it, Modifier.padding(horizontal = 14.dp, vertical = 4.dp), color = cs.error, fontSize = 12.sp)
                }
                val columns = model.devices.filter { it.hasChats }.sortedBy { if (it.online) 0 else 1 }
                if (columns.isEmpty()) {
                    Text(if (model.fetched || model.devices.isNotEmpty()) "No devices yet. On a machine: otto setup --hub <hub>" else "Loading…",
                        Modifier.padding(14.dp), color = cs.onSurfaceVariant, fontSize = 13.sp)
                } else {
                    Row(Modifier.verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState())
                        .padding(horizontal = 8.dp).alpha(if (model.error != null) 0.6f else 1f),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        columns.forEach { d -> DeviceColumn(model, d, if (d == box) tools else emptyList()) }
                    }
                }
            }
        }
    }
}

@Composable
private fun Chip(s: GridSection) {
    val cs = MaterialTheme.colorScheme
    Row(Modifier.clip(RoundedCornerShape(10.dp)).background(if (s.current) cs.primaryContainer else cs.surfaceContainerHighest)
        .clickable(onClick = s.open).padding(horizontal = 10.dp, vertical = 7.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(painterResource(s.icon), null, Modifier.size(16.dp), tint = cs.onSurface)
        Spacer(Modifier.width(6.dp))
        Text(s.name, fontSize = 13.sp, color = cs.onSurface)
        s.sub?.let { Text(" $it", fontSize = 12.sp, color = cs.onSurfaceVariant) }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DeviceColumn(model: DevicesModel, d: DeviceItem, tools: List<GridSection>) {
    val cs = MaterialTheme.colorScheme
    val chats = model.chats[d.name].orEmpty().sortedWith(compareBy<ChatItem>({ if (it.running) 0 else 1 }, { -it.lastActive }))
    val busyCount = chats.count { it.state == "busy" }
    Column(Modifier.width(160.dp).clip(RoundedCornerShape(12.dp)).background(cs.surfaceContainer)
        .alpha(if (d.online) 1f else 0.4f).padding(vertical = 8.dp)) {
        Row(Modifier.padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Dot(if (d.online) Color(0xFF4CAF50) else null)
            Spacer(Modifier.width(6.dp))
            Text(d.name, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Text(
            when {
                !d.online -> "offline" + (d.lastSeen?.let { " · ${shortAgo(it)}" } ?: "")
                busyCount > 0 -> "online · $busyCount busy"
                else -> "online"
            },
            Modifier.padding(start = 24.dp, end = 10.dp), fontSize = 11.sp, color = cs.onSurfaceVariant)

        Heading("Chats")
        val err = model.chatErrors[d.name]
        when {
            err != null -> Small("couldn't list chats: $err")
            chats.isEmpty() && d.online && model.chats.containsKey(d.name) -> Small("No chats in the last 3 days")
            chats.isEmpty() && !d.online -> Small("—")
        }
        chats.take(6).forEach { c ->
            Row(Modifier.fillMaxWidth()
                .combinedClickable(onClick = { if (d.online) model.page = GridPage.Chat(c) else model.offlineTap(d) },
                    onLongClick = { model.copy(c) })
                .padding(horizontal = 10.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                Dot(when (c.state) { "busy" -> cs.primary; "idle" -> cs.onSurfaceVariant; else -> null }, small = true)
                Spacer(Modifier.width(6.dp))
                Text(c.label, Modifier.weight(1f), fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.width(4.dp))
                Text(if (c.state == "busy") "busy" else ago(c.lastActive / 1000).removeSuffix(" ago"), fontSize = 11.sp, color = cs.onSurfaceVariant, maxLines = 1)
            }
        }
        if (chats.size > 6) Link("More…") { model.page = GridPage.AllChats(d) }
        if (d.online && "claude" in d.agents) Link("+ New chat") { model.page = GridPage.NewChat(d) }
        else if (d.online) Small("no Claude Code here")

        model.schedules[d.name]?.takeIf { it.isNotEmpty() }?.let { list ->
            Heading("Schedules")
            list.forEach { s ->
                Row(Modifier.padding(horizontal = 10.dp, vertical = 3.dp)) {
                    Text(s.name, Modifier.weight(1f), fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(if (s.paused) "paused" else nextShort(s.next), fontSize = 11.sp, color = cs.onSurfaceVariant)
                }
            }
        }

        if (tools.isNotEmpty()) {
            Heading("On this machine")
            tools.chunked(2).forEach { pair ->
                Row(Modifier.padding(horizontal = 4.dp)) {
                    pair.forEach { t ->
                        Row(Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).clickable(onClick = t.open).padding(6.dp),
                            verticalAlignment = Alignment.CenterVertically) {
                            Icon(painterResource(t.icon), null, Modifier.size(15.dp), tint = cs.onSurface)
                            Spacer(Modifier.width(5.dp))
                            Text(t.name, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    if (pair.size == 1) Spacer(Modifier.weight(1f))
                }
            }
        }
    }
}

@Composable
private fun Dot(color: Color?, small: Boolean = false) {
    val cs = MaterialTheme.colorScheme
    val m = Modifier.size(if (small) 7.dp else 8.dp).clip(CircleShape)
    if (color != null) Box(m.background(color)) else Box(m.border(BorderStroke(1.dp, cs.onSurfaceVariant), CircleShape))
}

@Composable
private fun Heading(text: String) = Text(text.uppercase(), Modifier.padding(start = 10.dp, end = 10.dp, top = 10.dp, bottom = 2.dp),
    fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant, letterSpacing = 0.8.sp)

@Composable
private fun Small(text: String) = Text(text, Modifier.padding(horizontal = 10.dp, vertical = 3.dp), fontSize = 11.sp,
    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 3, overflow = TextOverflow.Ellipsis)

@Composable
private fun Link(text: String, onClick: () -> Unit) = Text(text, Modifier.fillMaxWidth().clickable(onClick = onClick)
    .padding(horizontal = 10.dp, vertical = 6.dp), fontSize = 13.sp, color = MaterialTheme.colorScheme.primary)

@Composable
private fun PageTop(model: DevicesModel, title: String, sub: String) {
    val cs = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = { model.page = GridPage.Grid; model.sendError = null }) { Text("‹ Back") }
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(sub, fontSize = 11.sp, color = cs.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
    OnBack(true) { model.page = GridPage.Grid; model.sendError = null }
}

@Composable
private fun ChatPage(model: DevicesModel, c: ChatItem) {
    var text by remember(c.id) { mutableStateOf("") }
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageTop(model, c.label, listOfNotNull(c.device, c.cwd.replace(Regex("^/home/[^/]+"), "~"), c.state,
            if (c.state == "busy") null else ago(c.lastActive / 1000), if (c.remote) "remote" else null).joinToString(" · "))
        if (c.name.isNotEmpty() && c.title.isNotEmpty()) Small(c.title)
        OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
            placeholder = { Text("A message for this chat") }, minLines = 3, maxLines = 8)
        SendRow(model, if (model.sending) "Sending…" else "Send", text.isNotBlank()) { model.send(c, text.trim()) }
    }
}

@Composable
private fun NewChatPage(model: DevicesModel, d: DeviceItem) {
    var text by remember(d.name) { mutableStateOf("") }
    var cwd by remember(d.name) { mutableStateOf(d.cwd) }
    var name by remember(d.name) { mutableStateOf("") }
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageTop(model, "New chat on ${d.name}", "Claude Code, in the background (claude --bg)")
        OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
            placeholder = { Text("What should it do?") }, minLines = 3, maxLines = 8)
        OutlinedTextField(cwd, { cwd = it }, Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
            label = { Text("Folder") }, singleLine = true)
        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
            label = { Text("Name (optional)") }, singleLine = true)
        SendRow(model, if (model.sending) "Starting…" else "Start", text.isNotBlank() && cwd.isNotBlank()) { model.start(d, text.trim(), cwd, name) }
    }
}

@Composable
private fun SendRow(model: DevicesModel, label: String, enabled: Boolean, go: () -> Unit) {
    model.sendError?.let {
        Text(it, Modifier.padding(horizontal = 14.dp, vertical = 4.dp), color = MaterialTheme.colorScheme.error, fontSize = 12.sp)
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp), horizontalArrangement = Arrangement.End,
        verticalAlignment = Alignment.CenterVertically) {
        if (model.sending) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        Spacer(Modifier.width(10.dp))
        Button(onClick = go, enabled = enabled && !model.sending) { Text(label) }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AllChatsPage(model: DevicesModel, d: DeviceItem) {
    val cs = MaterialTheme.colorScheme
    val chats = model.chats[d.name].orEmpty().sortedWith(compareBy<ChatItem>({ if (it.running) 0 else 1 }, { -it.lastActive }))
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageTop(model, "Chats on ${d.name}", "${chats.size} in the last 3 days")
        chats.forEach { c ->
            Row(Modifier.fillMaxWidth().combinedClickable(onClick = { model.page = GridPage.Chat(c) }, onLongClick = { model.copy(c) })
                .padding(horizontal = 14.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Dot(when (c.state) { "busy" -> cs.primary; "idle" -> cs.onSurfaceVariant; else -> null }, small = true)
                Spacer(Modifier.width(8.dp))
                Text(c.label, Modifier.weight(1f), fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(if (c.state == "busy") "busy" else ago(c.lastActive / 1000), fontSize = 12.sp, color = cs.onSurfaceVariant)
            }
        }
    }
}

private fun shortAgo(iso: String): String = try { ago(Instant.parse(iso).toEpochMilli() / 1000.0) } catch (_: Exception) { "" }

private fun nextShort(iso: String?): String {
    if (iso.isNullOrEmpty()) return "-"
    return try {
        val t = Instant.parse(iso)
        val z = java.time.ZoneId.systemDefault()
        val f = if (t.atZone(z).toLocalDate() == java.time.LocalDate.now(z)) "HH:mm" else "EEE HH:mm"
        java.time.format.DateTimeFormatter.ofPattern(f).withZone(z).format(t)
    } catch (_: Exception) { iso }
}
