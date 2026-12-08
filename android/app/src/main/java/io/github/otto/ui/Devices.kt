package io.github.otto.ui

import android.content.Context
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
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
) {
    /** It has chats (the assistant's container has none: it serves otto-bots only). */
    val hasChats get() = serves?.contains("sessions") ?: true

    /** The relay's own machine: where Files, Terminal, Desktop and Status are today. */
    val isBox get() = hub && serves?.contains("bots") != true

    companion object {
        fun parse(o: JSONObject): DeviceItem {
            val info = o.optJSONObject("info") ?: JSONObject()
            return DeviceItem(
                o.getString("name"), o.optString("state") == "online", info.str("host") ?: "", info.str("arch") ?: "",
                info.str("cwd") ?: "~", info.optJSONArray("agents").strings(), info.optBoolean("hub"), info.optJSONArray("serves")?.strings(),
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
        fun parse(device: String, o: JSONObject) = ChatItem(device, o.getString("id"), o.str("name") ?: "", o.str("title") ?: "",
            o.str("cwd") ?: "", o.optDouble("lastActive", 0.0), o.str("state") ?: "", o.optBoolean("remote"))
    }
}

/** A string field; null when it's missing or JSON null (optString would give "null"). */
private fun JSONObject.str(k: String): String? = if (!has(k) || isNull(k)) null else optString(k).ifEmpty { null }
private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { getString(it) }

/** The hub's devices and their chats, through the relay's box API. Blocking: call off the main thread. */
object DevicesApi {
    private val JSON = "application/json".toMediaType()
    /** Lists: a slow device mustn't hold things up. */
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
    fun chats(device: String, limit: Int = 50): String = call(quick, "GET", "/devices/${enc(device)}/sessions?limit=$limit")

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

/** What the Chats section shows: its list, one chat (to send into), or a new chat's form. */
sealed class ChatsPage {
    object List : ChatsPage()
    class Chat(val chat: ChatItem) : ChatsPage()
    object New : ChatsPage()
}

/**
 * The machines (for the sheet; what was known last at once, from Store "devices", then the box's), and the Chats
 * section's machine and its chats, refreshed every 10 s while the section is in view.
 */
@Stable
class DevicesModel(private val ctx: Context) {
    var devices by mutableStateOf<List<DeviceItem>>(emptyList())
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
    var page by mutableStateOf<ChatsPage>(ChatsPage.List)
    var sending by mutableStateOf(false)
        private set
    var sendError by mutableStateOf<String?>(null)

    private val scope = MainScope()
    private var loop: Job? = null

    init {
        Store.read(ctx, "devices")?.let { runCatching { devices = DevicesApi.parseDevices(it) } }
        device = ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE).getString("chats", null)
    }

    val current get() = devices.firstOrNull { it.name == device }

    /** The machines from the box; then() with them, on the main thread (not called when the box can't be reached). */
    fun refreshDevices(then: (List<DeviceItem>) -> Unit = {}) {
        scope.launch {
            try {
                val text = withContext(Dispatchers.IO) { DevicesApi.list() }
                val ds = DevicesApi.parseDevices(text)
                Store.write(ctx, "devices", text)
                if (ds != devices) { devices = ds; then(ds) }
            } catch (_: Exception) {
            }
        }
    }

    /** The Chats section shows this machine's chats. */
    fun open(name: String) {
        if (name != device) {
            device = name
            chats = emptyList()
            chatsError = null
            fetched = false
            ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE).edit().putString("chats", name).apply()
        }
        page = ChatsPage.List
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

    suspend fun refresh() {
        val d = device ?: return
        busy = true
        try {
            val list = withContext(Dispatchers.IO) { DevicesApi.parseChats(d, DevicesApi.chats(d)) }
            if (d == device) { chats = list; chatsError = null; fetched = true }
        } catch (e: Exception) {
            if (d == device) chatsError = e.message ?: e.toString()
        } finally {
            busy = false
        }
    }

    fun pull() { scope.launch { refresh() } }

    fun send(chat: ChatItem, text: String) = act({ DevicesApi.send(chat.device, chat.id, text) }) { r ->
        toast(ctx, if (r.optString("how") == "live") "Sent (live)" else "Sent (resumed in the background)")
    }

    fun start(text: String, cwd: String, name: String) {
        val d = device ?: return
        act({ DevicesApi.start(d, text, cwd, name) }) { toast(ctx, "Started on $d") }
    }

    private fun act(f: () -> JSONObject, done: (JSONObject) -> Unit) {
        if (sending) return
        sending = true
        sendError = null
        scope.launch {
            try {
                val r = withContext(Dispatchers.IO) { f() }
                done(r)
                page = ChatsPage.List
                refresh()
            } catch (e: Exception) {
                sendError = e.message ?: e.toString()
            } finally {
                sending = false
            }
        }
    }

    fun copy(chat: ChatItem) = copyText(ctx, "otto sessions send --device ${chat.device} ${chat.id.take(8)} \"\"", "Copied the command")

    fun destroy() = scope.cancel()
}

/**
 * The Chats section: one machine's chats (the sheet's Chats row picks the machine), running ones first. A tap opens a
 * chat, to send into it; + New chat starts one there. A long press copies the command for messaging it from a terminal.
 */
@Composable
fun ChatsScreen(model: DevicesModel) {
    val cs = MaterialTheme.colorScheme
    Surface(Modifier.fillMaxSize(), color = cs.surface) {
        when (val p = model.page) {
            is ChatsPage.Chat -> ChatPage(model, p.chat)
            ChatsPage.New -> NewChatPage(model)
            ChatsPage.List -> ChatList(model)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatList(model: DevicesModel) {
    val cs = MaterialTheme.colorScheme
    val d = model.current
    val list = model.chats.sortedWith(compareBy<ChatItem>({ if (it.running) 0 else 1 }, { -it.lastActive }))
    Column(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxWidth().height(2.dp)) {
            if (model.busy && !model.fetched) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
        }
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(bottom = 80.dp)) {
            item {
                Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 6.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(model.device ?: "No machine", fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                        Text(when {
                            d == null -> "Pick a machine from the menu"
                            !d.online -> "offline"
                            else -> listOf(d.host, d.cwd).filter { it.isNotEmpty() }.joinToString(" · ")
                        }, fontSize = 12.sp, color = cs.onSurfaceVariant)
                    }
                    if (d?.online == true && "claude" in d.agents) Button(onClick = { model.sendError = null; model.page = ChatsPage.New }) { Text("New chat") }
                }
            }
            when {
                model.chatsError != null -> item { Empty("Couldn't list the chats: ${model.chatsError}") }
                model.fetched && list.isEmpty() -> item { Empty("No chats in the last 3 days") }
                !model.fetched && list.isEmpty() -> item { Empty("Loading…") }
            }
            items(list, key = { it.id }) { c ->
                Row(Modifier.fillMaxWidth()
                    .combinedClickable(onClick = { model.sendError = null; model.page = ChatsPage.Chat(c) }, onLongClick = { model.copy(c) })
                    .padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    StateDot(c.state)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(c.label, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(shortCwd(c.cwd), fontSize = 12.sp, color = cs.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Spacer(Modifier.width(8.dp))
                    Text(if (c.state == "busy") "working" else ago(c.lastActive / 1000), fontSize = 12.sp,
                        color = if (c.state == "busy") cs.primary else cs.onSurfaceVariant)
                }
                HorizontalDivider(color = cs.outlineVariant)
            }
        }
    }
}

@Composable
private fun StateDot(state: String) {
    val cs = MaterialTheme.colorScheme
    val m = Modifier.size(8.dp).clip(CircleShape)
    when (state) {
        "busy" -> Box(m.background(cs.primary))
        "idle" -> Box(m.background(cs.onSurfaceVariant))
        else -> Box(m.border(1.5.dp, cs.onSurfaceVariant.copy(alpha = 0.6f), CircleShape))
    }
}

@Composable
private fun PageTop(model: DevicesModel, title: String, sub: String) {
    val cs = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 16.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = { model.page = ChatsPage.List }) { Text("‹ Chats") }
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(sub, fontSize = 12.sp, color = cs.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
    OnBack(true) { model.page = ChatsPage.List }
}

@Composable
private fun ChatPage(model: DevicesModel, c: ChatItem) {
    var text by remember(c.id) { mutableStateOf("") }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        PageTop(model, c.label, listOfNotNull(c.device, shortCwd(c.cwd),
            when (c.state) { "busy" -> "working"; "idle" -> "idle"; else -> "not running" },
            if (c.state == "busy") null else ago(c.lastActive / 1000), if (c.remote) "remote" else null).joinToString(" · "))
        if (c.name.isNotEmpty() && c.title.isNotEmpty()) Text(c.title, Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 3, overflow = TextOverflow.Ellipsis)
        OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            placeholder = { Text("A message for this chat") }, minLines = 4, maxLines = 10)
        SendRow(model, if (c.running) "Goes straight into the running chat" else "It resumes in the background",
            if (model.sending) "Sending…" else "Send", text.isNotBlank()) { model.send(c, text.trim()) }
    }
}

@Composable
private fun NewChatPage(model: DevicesModel) {
    val d = model.current
    var text by remember { mutableStateOf("") }
    var cwd by remember(model.device) { mutableStateOf(d?.cwd ?: "~") }
    var name by remember { mutableStateOf("") }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        PageTop(model, "New chat on ${model.device}", "Claude Code, in the background")
        OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
            placeholder = { Text("What should it do?") }, minLines = 4, maxLines = 10)
        OutlinedTextField(cwd, { cwd = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
            label = { Text("Folder") }, singleLine = true)
        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
            label = { Text("Name (optional)") }, singleLine = true)
        SendRow(model, null, if (model.sending) "Starting…" else "Start", text.isNotBlank() && cwd.isNotBlank()) { model.start(text.trim(), cwd, name) }
    }
}

@Composable
private fun SendRow(model: DevicesModel, hint: String?, label: String, enabled: Boolean, go: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    model.sendError?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), color = cs.error, fontSize = 13.sp) }
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.End) {
        hint?.let { Text(it, Modifier.weight(1f), fontSize = 12.sp, color = cs.onSurfaceVariant) }
        if (model.sending) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        Spacer(Modifier.width(10.dp))
        Button(onClick = go, enabled = enabled && !model.sending) { Text(label) }
    }
}

private fun shortCwd(p: String) = p.replace(Regex("^/home/[^/]+"), "~").replace(Regex("^/Users/[^/]+"), "~")
