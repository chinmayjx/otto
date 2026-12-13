package io.github.otto

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo

/**
 * The one notification Otto shows while its handle is on. Both foreground services post it, under the same id
 * and channel: the overlay's (main process) and the browser's (":browser"), so the two show as one.
 */
object Notifications {
    const val ID = 1
    private const val CHANNEL = "otto"

    fun build(ctx: Context): Notification {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Otto", NotificationManager.IMPORTANCE_MIN))
        }
        val show = PendingIntent.getForegroundService(ctx, 1,
            Intent(ctx, OverlayService::class.java).setAction(OverlayService.ACTION_SHOW), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getForegroundService(ctx, 2,
            Intent(ctx, OverlayService::class.java).setAction(OverlayService.ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_screen)
            .setContentTitle("Otto")
            .setContentText(if (OverlayService.instance?.hidden == true) "The handle is hidden: tap here to bring it back"
                else "Tap the handle on the right edge (swipe it in for the lens and the assistant), or tap here")
            .setContentIntent(show)
            .addAction(Notification.Action.Builder(null, "Turn off", stop).build())
            .setOngoing(true)
            .build()
    }

    private const val MESSAGES = "assistant"
    private const val TAGGED = 99 // with a tag, the tag tells them apart
    private var next = 100

    /**
     * Something the assistant said with no call on, or anything `otto send notify` sends (the box's device command
     * "notify"): a notification that pops up, its whole text when expanded. With a link, a tap opens it in whichever
     * app takes that link; with [telegram] (the assistant bot's username), a tap opens its Telegram chat
     * (Links.telegramIntent); with a tag, it replaces the last one sent with that tag. Throws when notifications are
     * off, so the sender knows it wasn't seen.
     */
    fun message(ctx: Context, title: String, text: String, link: String = "", tag: String = "", telegram: String? = null) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (!nm.areNotificationsEnabled()) throw IllegalStateException("notifications are off for Otto on the phone")
        if (nm.getNotificationChannel(MESSAGES) == null) {
            nm.createNotificationChannel(NotificationChannel(MESSAGES, "Assistant", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "What your assistant says when no call is on"
            })
        }
        val n = Notification.Builder(ctx, MESSAGES)
            .setSmallIcon(R.drawable.ccm_mic)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setAutoCancel(true)
        val open = when {
            telegram != null -> Links.telegramIntent(ctx, telegram)
            link.isNotEmpty() -> Intent(Intent.ACTION_VIEW, android.net.Uri.parse(link)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            else -> null
        }
        // A request code of its own for each, or one notification's tap would open another's link.
        if (open != null) n.setContentIntent(PendingIntent.getActivity(ctx, next++, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        if (tag.isNotEmpty()) nm.notify(tag, TAGGED, n.build()) else nm.notify(next++, n.build())
    }

    /** Posts the notification again, its text up to date (the handle hidden or not). */
    fun refresh(ctx: Context) {
        ctx.getSystemService(NotificationManager::class.java).notify(ID, build(ctx))
    }

    fun startForeground(service: Service) {
        service.startForeground(ID, build(service), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    }
}
