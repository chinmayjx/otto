package io.github.otto

import android.content.Context

/** What the handle does on a long press, as the user set it on Otto's main screen (MainActivity). */
object HandleSettings {
    const val CHATS = "chats" // the second screen, on Chats
    const val ASSISTANT = "assistant" // calls the assistant; during a call, hangs up
    const val LENS = "lens"
    const val NOTHING = "nothing" // a long press is a tap

    val CHOICES = listOf(CHATS to "Chats", ASSISTANT to "Call the assistant", LENS to "The lens", NOTHING to "Nothing")

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("handle", Context.MODE_PRIVATE)

    /**
     * The assistant unless the user chose otherwise. (Chats was the default from 2026-12-10 to 12-12; a double tap
     * on the handle opens Chats now.)
     */
    fun longPress(ctx: Context): String {
        val p = prefs(ctx)
        // Once: back to the assistant, whatever was set while Chats was the default.
        if (!p.getBoolean("assistant_default", false)) p.edit().remove("long_press").putBoolean("assistant_default", true).apply()
        return p.getString("long_press", ASSISTANT)?.takeIf { v -> CHOICES.any { it.first == v } } ?: ASSISTANT
    }

    fun setLongPress(ctx: Context, v: String) = prefs(ctx).edit().putString("long_press", v).apply()

    fun label(v: String) = CHOICES.first { it.first == v }.second
}
