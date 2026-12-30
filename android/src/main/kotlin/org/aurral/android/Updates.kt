package org.aurral.android

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.core.content.FileProvider
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject

/** Finds, downloads and installs new versions from GitHub Releases. Matches desktop/src/updates.ts. */
class Updates(private val context: Context) {
    private val settings = context.getSharedPreferences("settings", Context.MODE_PRIVATE)
    private val apk = File(context.cacheDir, "updates/Aurral.apk")
    private val current = versionKey(BuildConfig.VERSION_NAME)

    @Volatile
    var state: JSONObject = status(if (current == null) "off" else "idle")
        private set
    var onChange: ((JSONObject) -> Unit)? = null

    @Volatile
    private var lastCheck = 0L

    var channel: String
        get() = settings.getString("updateChannel", null)
            ?: if (isNightly(BuildConfig.VERSION_NAME)) "nightly" else "stable"
        @Synchronized
        set(next) {
            if (next == channel) return
            settings.edit().putString("updateChannel", next).apply()
            if (state.getString("status") in setOf("off", "downloading", "ready")) return
            set(status("idle"))
            thread { check(quiet = false) }
        }

    init {
        apk.delete()
    }

    fun checkSometimes() {
        val now = SystemClock.elapsedRealtime()
        if (lastCheck != 0L && now - lastCheck < TimeUnit.HOURS.toMillis(1)) return
        thread { check(quiet = true) }
    }

    fun check(quiet: Boolean) {
        if (state.getString("status") in setOf("off", "checking", "downloading", "ready")) return
        lastCheck = SystemClock.elapsedRealtime()
        if (!quiet) set(status("checking"))
        val checked = channel
        val next = runCatching { findUpdate(checked) ?: status("current") }
            .getOrElse { failed(null) }
        synchronized(this) {
            if (checked != channel || state.getString("status") in setOf("downloading", "ready")) return
            if (!quiet || next.getString("status") == "available") set(next)
        }
    }

    fun download(installWhenReady: Boolean) {
        val offered = synchronized(this) {
            state.takeIf { it.getString("status") == "available" }
                ?.also { set(copy(it, "downloading").put("percent", 0)) }
        } ?: return
        val version = offered.getString("version")
        val downloaded = runCatching {
            BackgroundService.hold(context) {
                fetch(offered.getString("apkUrl")) { percent -> set(copy(offered, "downloading").put("percent", percent)) }
            }
        }
        if (downloaded.isFailure) return set(failed(version))
        set(copy(offered, "ready"))
        if (installWhenReady) install()
    }

    /**
     * Android asks the user first, and only accepts an app signed with the same key as this one.
     * Other apps can claim the newer way to open an APK, and then Android asks which to use.
     */
    @Suppress("DEPRECATION")
    fun install() {
        if (state.getString("status") != "ready") return
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", apk)
        context.startActivity(
            Intent(Intent.ACTION_INSTALL_PACKAGE, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }

    private fun findUpdate(channel: String): JSONObject? {
        val nightly = channel == "nightly"
        val releases = if (nightly) {
            JSONArray(read("${BuildConfig.RELEASES}?per_page=30"))
        } else {
            JSONArray().put(JSONObject(read("${BuildConfig.RELEASES}/latest")))
        }
        val newer = List(releases.length(), releases::getJSONObject)
            .filter { isNightly(versionOf(it)) == nightly && apkOf(it) != null }
            .mapNotNull { release -> versionKey(versionOf(release))?.let { it to release } }
            .filter { (key) -> key > current.orEmpty() }
            .sortedByDescending { (key) -> key }
            .map { (_, release) -> release }
        val newest = newer.firstOrNull() ?: return null
        // The web app turns these into the notes it shows.
        val notes = newer.map {
            JSONObject().put("version", versionOf(it)).put("note", it.optString("body"))
        }
        return status("available")
            .put("version", versionOf(newest))
            .put("apkUrl", apkOf(newest))
            .put("releaseNotes", JSONArray(notes))
            .put("omittedReleaseCount", 0)
    }

    private fun read(url: String) = open(url).run {
        setRequestProperty("Accept", "application/vnd.github+json")
        inputStream.bufferedReader().use { it.readText() }
    }

    private fun fetch(url: String, onProgress: (Int) -> Unit) {
        val connection = open(url)
        val total = connection.contentLengthLong
        apk.parentFile?.mkdirs()
        connection.inputStream.use { input ->
            apk.outputStream().use { output ->
                val buffer = ByteArray(256 * 1024)
                var received = 0L
                var shown = 0
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    output.write(buffer, 0, count)
                    received += count
                    val percent = if (total > 0) (received * 100 / total).toInt() else 0
                    if (percent != shown) onProgress(percent)
                    shown = percent
                }
                if (total > 0 && received != total) error("The download stopped early")
            }
        }
    }

    private fun open(url: String) = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 15_000
        readTimeout = 30_000
        setRequestProperty("User-Agent", "Aurral-Android")
    }

    private fun set(next: JSONObject) {
        state = next
        context.mainExecutor.execute { onChange?.invoke(next) }
    }

    private fun status(name: String) = JSONObject().put("status", name)

    private fun failed(version: String?) = status("failed").put("version", version ?: JSONObject.NULL)

    private fun copy(offered: JSONObject, status: String) =
        JSONObject(offered.toString()).put("status", status)

    private fun versionOf(release: JSONObject) = release.optString("tag_name").removePrefix("v")

    private fun apkOf(release: JSONObject): String? {
        val assets = release.optJSONArray("assets") ?: return null
        return List(assets.length(), assets::getJSONObject)
            .firstOrNull { it.optString("name").endsWith("-android-arm64.apk") }
            ?.optString("browser_download_url")
    }

    private fun isNightly(version: String) = "-nightly." in version

    /** Text that sorts in version order. A release sorts after its own nightlies. */
    private fun versionKey(version: String): String? {
        val parts = VERSION.matchEntire(version)?.groupValues?.drop(1) ?: return null
        val (major, minor, patch, date, run) = parts
        return listOf(major, minor, patch, date.ifEmpty { "99999999" }, run)
            .joinToString(".") { it.padStart(9, '0') }
    }

    private companion object {
        val VERSION = Regex("""(\d+)\.(\d+)\.(\d+)(?:-nightly\.(\d{8})\.(\d+))?""")
    }
}
