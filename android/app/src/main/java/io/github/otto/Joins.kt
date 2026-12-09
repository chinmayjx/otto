package io.github.otto

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * A machine asks to join the hub (`otto setup --hub …` without an invite code): the relay tells the phone
 * ("join? <id> <name> <check> <address> [replaces]", box/relay/src/devices.ts), and this shows it as a notification to
 * approve or deny. The machine shows six digits too: the same here, it's the machine you're setting up. The relay says
 * "join- <id>" once the ask is settled (here, on the hub, or it lapsed), and the notification goes.
 */
object Joins {
    private const val CHANNEL = "joins"
    private const val ACTION = "io.github.otto.JOIN"

    fun ask(ctx: Context, line: String) {
        val w = line.split(" ")
        if (w.size < 5) return
        val (id, name, check, address) = listOf(w[1], w[2], w[3], w[4])
        val replaces = w.getOrNull(5) == "replaces"
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Machines joining", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "A machine asks to join your Otto hub"
            })
        }
        val digits = if (check.length == 6) "${check.take(3)} ${check.drop(3)}" else check
        val text = "It should show $digits. Asking from $address." +
            if (replaces) " A machine named $name is on the hub already: approving replaces it (its old key stops working)." else ""
        nm.notify(TAG, id.hashCode(), Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_screen)
            .setContentTitle("$name wants to join your hub")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .addAction(Notification.Action.Builder(null, "Deny", action(ctx, id, "deny")).build())
            .addAction(Notification.Action.Builder(null, "Approve", action(ctx, id, "approve")).build())
            .setOngoing(true)
            .build())
    }

    /** The ask was settled: its notification goes. */
    fun done(ctx: Context, id: String?) {
        if (id == null) return
        ctx.getSystemService(NotificationManager::class.java).cancel(TAG, id.hashCode())
    }

    private const val TAG = "join"

    private fun action(ctx: Context, id: String, what: String) = PendingIntent.getBroadcast(ctx, (id + what).hashCode(),
        Intent(ctx, Receiver::class.java).setAction(ACTION).putExtra("id", id).putExtra("what", what),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    class Receiver : BroadcastReceiver() {
        override fun onReceive(ctx: Context, i: Intent) {
            val id = i.getStringExtra("id") ?: return
            val what = i.getStringExtra("what") ?: return
            if (what != "approve" && what != "deny") return
            Tunnel.send("join $what $id")
            done(ctx, id)
        }
    }
}
