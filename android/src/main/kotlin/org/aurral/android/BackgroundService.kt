package org.aurral.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import java.util.concurrent.atomic.AtomicInteger

/** Android pauses apps nobody is looking at. This is Desktop's tray: it keeps the server running. */
class BackgroundService : Service() {
    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val channel = NotificationChannel(CHANNEL, "Running in the background", NotificationManager.IMPORTANCE_LOW)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_note)
            .setContentTitle("Aurral is running")
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        startForeground(NOTIFICATION, notification, type)
        running = this
        if (!isNeeded(this)) stopSelf(startId)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "background"
        private const val NOTIFICATION = 2

        @Volatile
        private var running: BackgroundService? = null

        private val holds = AtomicInteger()

        /** Keeps the app running for a short job, even without a local server. */
        fun <T> hold(context: Context, job: () -> T): T {
            holds.incrementAndGet()
            update(context)
            try {
                return job()
            } finally {
                holds.decrementAndGet()
                update(context)
            }
        }

        fun update(context: Context) {
            val service = running
            if (!isNeeded(context)) {
                // One that is still starting checks for itself. Stopping it earlier crashes the app.
                service?.stopSelf()
                return
            }
            if (service != null) return
            val intent = Intent(context, BackgroundService::class.java)
            try {
                context.startForegroundService(intent)
            } catch (error: IllegalStateException) {
                // Android refuses once the app is out of sight. Opening it again retries.
                Log.w("Aurral", "Can't keep running in the background", error)
            }
        }

        private fun isNeeded(context: Context): Boolean {
            val settings = (context.applicationContext as AurralApp).server.settings
            return holds.get() > 0 || settings.getBoolean("runServer", false) && settings.getBoolean("closeToTray", true)
        }
    }
}

/** Brings the server back after the phone restarts, if asked to, and after an update. */
class StartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val settings = (context.applicationContext as AurralApp).server.settings
        val start = when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED -> settings.getBoolean("openAtLogin", false)
            Intent.ACTION_MY_PACKAGE_REPLACED -> true
            else -> false
        }
        if (start) BackgroundService.update(context)
    }
}
