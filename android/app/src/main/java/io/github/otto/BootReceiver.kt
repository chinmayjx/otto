package io.github.otto

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Settings

/**
 * Brings the handle (and with it the tunnel to the box) back after a restart or an app update, if it was on. Not
 * Otto Dev: after a restart or an update it stays off until it's opened and switched on.
 * An update through Otto itself ends with MY_PACKAGE_REPLACED here; the accessibility service, which Android
 * binds again after an update, is the second way back (AgentAccessibility.onServiceConnected).
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (DEV) {
            // Otto Dev starts only when opened and switched on: after a restart or an update its handle is off.
            OverlayService.turnOffSaved(ctx)
            return Events.add(ctx, "${intent.action?.substringAfterLast('.')}: Otto Dev stays off until opened")
        }
        val wanted = OverlayService.wanted(ctx)
        Events.add(ctx, "${intent.action?.substringAfterLast('.')}: version ${BuildConfig.VERSION_CODE}, handle ${if (wanted) "wanted" else "off"}")
        if (wanted) restore(ctx, "receiver")
    }

    companion object {
        /** Otto Dev (the debug build): it doesn't come back on by itself after a restart or an update. */
        val DEV = BuildConfig.APPLICATION_ID.endsWith(".dev")

        /** Starts the handle's service, if it's wanted and isn't running; says why not in the events log. */
        fun restore(ctx: Context, from: String) {
            if (!OverlayService.wanted(ctx) || OverlayService.running) return
            if (DEV) return // Otto Dev: only when opened (see onReceive)
            if (!Settings.canDrawOverlays(ctx)) return Events.add(ctx, "$from: can't draw over other apps; the handle stays off")
            try {
                OverlayService.send(ctx, OverlayService.ACTION_START)
                Events.add(ctx, "$from: started the handle")
            } catch (e: Exception) {
                Events.add(ctx, "$from: couldn't start the handle: $e")
            }
        }
    }
}
