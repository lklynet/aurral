package org.aurral.tv

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Keeps the web player running and reachable while another app or the screensaver is showing, and
 * gives the remote's media keys and the home screen something to control. The audio itself plays
 * in the web app.
 */
class PlaybackService : Service() {
    private lateinit var session: MediaSession
    private lateinit var wakeLock: PowerManager.WakeLock
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val open by lazy {
        PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
    }
    private var artworkUrl = ""
    private var artwork: Bitmap? = null

    override fun onBind(intent: Intent?) = null

    override fun onCreate() {
        super.onCreate()
        running = this
        val channel = NotificationChannel(CHANNEL, "Now playing", NotificationManager.IMPORTANCE_LOW)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        // The device may otherwise sleep in the gap between two songs.
        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aurral:playback")
        session = MediaSession(this, "Aurral").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = toggleTo(true)
                override fun onPause() = toggleTo(false)
                override fun onStop() = toggleTo(false)
                override fun onSkipToNext() = command("next")
                override fun onSkipToPrevious() = command("previous")
            })
            setSessionActivity(open)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_TOGGLE -> command("toggle")
            ACTION_NEXT -> command("next")
            ACTION_PREVIOUS -> command("previous")
        }
        show()
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) = stopSelf()

    override fun onDestroy() {
        running = null
        session.release()
        if (wakeLock.isHeld) wakeLock.release()
        worker.shutdownNow()
        super.onDestroy()
    }

    private fun toggleTo(playing: Boolean) {
        if (nowPlaying?.optBoolean("playing") != playing) command("toggle")
    }

    private fun command(name: String) {
        onCommand?.invoke(name)
    }

    @Suppress("WakelockTimeout")
    private fun show() {
        val track = nowPlaying ?: JSONObject()
        val playing = track.optBoolean("playing")
        if (playing && !wakeLock.isHeld) wakeLock.acquire()
        if (!playing && wakeLock.isHeld) wakeLock.release()
        loadArtwork(track.optString("artwork"))
        session.isActive = nowPlaying != null

        session.setMetadata(
            MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, track.optString("title"))
                .putString(MediaMetadata.METADATA_KEY_ARTIST, track.optString("artist"))
                .putString(MediaMetadata.METADATA_KEY_ALBUM, track.optString("album"))
                .putLong(MediaMetadata.METADATA_KEY_DURATION, track.optLong("durationMs", -1))
                .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, artwork)
                .build(),
        )
        session.setPlaybackState(
            PlaybackState.Builder()
                .setActions(ACTIONS)
                .setState(
                    if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
                    track.optLong("positionMs"),
                    if (playing) 1f else 0f,
                )
                .build(),
        )
        val notification = notification(track, playing)
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        } else {
            startForeground(NOTIFICATION, notification)
        }
    }

    private fun notification(track: JSONObject, playing: Boolean): Notification {
        val toggle = if (playing) R.drawable.ic_pause to "Pause" else R.drawable.ic_play to "Play"
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_note)
            .setContentTitle(track.optString("title", "Ready to play"))
            .setContentText(track.optString("artist"))
            .setLargeIcon(artwork)
            .setContentIntent(open)
            .setOngoing(playing)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(action(R.drawable.ic_previous, "Previous", ACTION_PREVIOUS))
            .addAction(action(toggle.first, toggle.second, ACTION_TOGGLE))
            .addAction(action(R.drawable.ic_next, "Next", ACTION_NEXT))
            .setStyle(
                Notification.MediaStyle()
                    .setMediaSession(session.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2),
            )
            .build()
    }

    private fun action(icon: Int, title: String, name: String): Notification.Action {
        val intent = Intent(this, PlaybackService::class.java).setAction(name)
        val pending = PendingIntent.getService(this, 0, intent, PendingIntent.FLAG_IMMUTABLE)
        return Notification.Action.Builder(Icon.createWithResource(this, icon), title, pending).build()
    }

    private fun loadArtwork(url: String) {
        if (url == artworkUrl) return
        artworkUrl = url
        artwork = null
        if (!url.startsWith("http")) return
        worker.execute {
            val bitmap = runCatching {
                LanTunnel.direct(URL(url)).openStream().use { BitmapFactory.decodeStream(it) }
            }.getOrNull() ?: return@execute
            main.post {
                if (running !== this || url != artworkUrl) return@post
                artwork = bitmap
                show()
            }
        }
    }

    companion object {
        private const val CHANNEL = "playback"
        private const val NOTIFICATION = 1
        private const val ACTION_TOGGLE = "toggle"
        private const val ACTION_NEXT = "next"
        private const val ACTION_PREVIOUS = "previous"
        private const val ACTIONS = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP or
            PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS

        private var running: PlaybackService? = null
        private var nowPlaying: JSONObject? = null
        var onCommand: ((String) -> Unit)? = null

        fun update(track: JSONObject?) {
            nowPlaying = track
            running?.show()
        }
    }
}
