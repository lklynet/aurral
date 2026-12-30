package org.aurral.tv

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject

/** Offers new versions from GitHub Releases, once a day. A nightly follows nightlies. */
class Updates(private val activity: Activity) {
    private val settings = activity.getSharedPreferences("settings", Context.MODE_PRIVATE)
    private val current = versionKey(BuildConfig.VERSION_NAME)

    fun check() {
        val now = System.currentTimeMillis()
        if (current == null || now - settings.getLong(CHECKED_AT, 0) < TimeUnit.DAYS.toMillis(1)) return
        thread {
            val release = runCatching(::newestRelease).getOrElse { return@thread }
            settings.edit().putLong(CHECKED_AT, now).apply()
            val key = release?.let { versionKey(versionOf(it)) } ?: return@thread
            if (key > current) onScreen { offer(versionOf(release), apkOf(release).orEmpty()) }
        }
    }

    private fun offer(version: String, url: String) {
        AlertDialog.Builder(activity)
            .setTitle("Update Aurral")
            .setMessage("Aurral $version is ready to install.")
            .setPositiveButton("Update") { _, _ -> download(url) }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun download(url: String) {
        toast("Downloading the update…")
        thread {
            val apk = File(activity.cacheDir, "updates/Aurral.apk")
            runCatching {
                apk.parentFile?.mkdirs()
                open(url).inputStream.use { input -> apk.outputStream().use(input::copyTo) }
            }.onSuccess { onScreen { install(apk) } }
                .onFailure { onScreen { toast("Couldn't download the update. Try again tomorrow.") } }
        }
    }

    /**
     * Android asks the user first, and only accepts an app signed with the same key as this one.
     * Other apps can claim the newer way to open an APK, and then Android asks which to use.
     */
    @Suppress("DEPRECATION")
    private fun install(apk: File) {
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk)
        activity.startActivity(
            Intent(Intent.ACTION_INSTALL_PACKAGE, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
        )
    }

    private fun newestRelease(): JSONObject? {
        val nightly = isNightly(BuildConfig.VERSION_NAME)
        val releases = if (nightly) {
            JSONArray(read("${BuildConfig.RELEASES}?per_page=30"))
        } else {
            JSONArray().put(JSONObject(read("${BuildConfig.RELEASES}/latest")))
        }
        return List(releases.length(), releases::getJSONObject)
            .filter { isNightly(versionOf(it)) == nightly && apkOf(it) != null }
            .maxByOrNull { versionKey(versionOf(it)).orEmpty() }
    }

    private fun read(url: String) = open(url).inputStream.bufferedReader().use { it.readText() }

    private fun open(url: String) = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 15_000
        readTimeout = 30_000
        setRequestProperty("User-Agent", "Aurral-TV")
    }

    private fun onScreen(work: () -> Unit) =
        activity.runOnUiThread { if (!activity.isDestroyed) work() }

    private fun toast(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    private fun versionOf(release: JSONObject) = release.optString("tag_name").removePrefix("v")

    private fun apkOf(release: JSONObject): String? {
        val assets = release.optJSONArray("assets") ?: return null
        return List(assets.length(), assets::getJSONObject)
            .firstOrNull { it.optString("name").endsWith("-android-tv.apk") }
            ?.optString("browser_download_url")
    }

    private fun isNightly(version: String) = "-nightly." in version

    /** Text that sorts in version order. A release sorts after its own nightlies. */
    private fun versionKey(version: String): String? {
        val (major, minor, patch, date, run) =
            VERSION.matchEntire(version)?.groupValues?.drop(1) ?: return null
        return listOf(major, minor, patch, date.ifEmpty { "99999999" }, run)
            .joinToString(".") { it.padStart(9, '0') }
    }

    private companion object {
        const val CHECKED_AT = "updateCheckedAt"
        val VERSION = Regex("""(\d+)\.(\d+)\.(\d+)(?:-nightly\.(\d{8})\.(\d+))?""")
    }
}
