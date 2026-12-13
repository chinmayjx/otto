package io.github.otto

import android.content.Context

/** What the handle does on a long press, as the user set it on Otto's main screen (MainActivity). */
object HandleSettings {
    const val CHATS = "chats" // the second screen, on Chats
    const val ASSISTANT = "assistant" // calls the assistant; during a call, hangs up
    const val TELEGRAM = "telegram" // Telegram, in the assistant bot's chat (offered when the assistant has one)
    const val LENS = "lens"
    const val NOTHING = "nothing" // a long press is a tap

    private val ALL = listOf(CHATS to "Chats", ASSISTANT to "Call the assistant", TELEGRAM to "The assistant's Telegram chat",
        LENS to "The lens", NOTHING to "Nothing")

    /** What can be picked: Telegram only when the assistant is on it ([telegram]). */
    fun choices(ctx: Context) = ALL.filter { it.first != TELEGRAM || telegram(ctx) != null }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("handle", Context.MODE_PRIVATE)

    /**
     * The assistant's Telegram chat when the assistant is on Telegram, else a call to it, unless the user chose
     * otherwise. (Chats was the default from 2026-12-10 to 12-12, a call from then to 12-13; a double tap on the
     * handle opens Chats, and the second screen's Assistant calls.)
     */
    fun longPress(ctx: Context): String {
        val p = prefs(ctx)
        // Once: to the new default, whatever was set before Telegram was it.
        if (!p.getBoolean("telegram_default", false)) p.edit().remove("long_press").putBoolean("telegram_default", true).apply()
        val default = if (telegram(ctx) != null) TELEGRAM else ASSISTANT
        return p.getString("long_press", null)?.takeIf { v -> choices(ctx).any { it.first == v } } ?: default
    }

    fun setLongPress(ctx: Context, v: String) = prefs(ctx).edit().putString("long_press", v).apply()

    fun label(v: String) = ALL.first { it.first == v }.second

    /**
     * The assistant bot's Telegram username (no @), as the box last said (GET /voice/assistant's "telegram", kept so
     * the handle needs no network to open the chat); null when the assistant has no Telegram channel.
     */
    fun telegram(ctx: Context): String? = prefs(ctx).getString("telegram", null)

    fun setTelegram(ctx: Context, username: String?) {
        val u = username?.trim()?.removePrefix("@")?.takeIf { it.matches(Regex("[A-Za-z0-9_]{3,64}")) }
        prefs(ctx).edit().apply { if (u == null) remove("telegram") else putString("telegram", u) }.apply()
    }
}
