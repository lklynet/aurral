package org.aurral.android

import android.app.Activity
import android.app.DownloadManager
import android.net.Uri
import android.os.Environment
import android.webkit.URLUtil
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

/** Answers `window.aurralDesktop`. The contract is AurralDesktop in lib/desktop.ts. */
class Bridge(private val activity: Activity, webView: WebView) {
    private val server = (activity.application as AurralApp).server
    private val updates = (activity.application as AurralApp).updates
    private val signIn = SignIn(activity)
    private val worker = Executors.newCachedThreadPool()
    private var page: JavaScriptReplyProxy? = null

    init {
        val origins = setOf(APP_ORIGIN)
        WebViewCompat.addWebMessageListener(webView, "aurralNative", origins) {
                _, message, _, isMainFrame, reply ->
            if (isMainFrame) receive(JSONObject(message.data.orEmpty()), reply)
        }
        val script = activity.assets.open("bridge.js").bufferedReader().use { it.readText() }
        WebViewCompat.addDocumentStartJavaScript(webView, script, origins)
        server.onChange = { emit("server:changed", it) }
        updates.onChange = { emit("update:changed", it) }
        PlaybackService.onCommand = { emit("media:command", it) }
    }

    private fun emit(event: String, payload: Any) {
        page?.postMessage(JSONObject().put("event", event).put("payload", payload).toString())
    }

    private fun receive(message: JSONObject, reply: JavaScriptReplyProxy) {
        val id = message.getInt("id")
        val channel = message.getString("channel")
        val args = message.getJSONArray("args")
        if (id == 0) return receiveSend(channel, args, reply)
        worker.execute {
            val answer = JSONObject().put("id", id)
            runCatching { invoke(channel, args) }
                .onSuccess { answer.put("result", if (it == null || it == Unit) JSONObject.NULL else it) }
                .onFailure { answer.put("error", it.message ?: "Failed") }
            activity.runOnUiThread { reply.postMessage(answer.toString()) }
        }
    }

    private fun receiveSend(channel: String, args: JSONArray, reply: JavaScriptReplyProxy) {
        when (channel) {
            "bridge:ready" -> {
                page = reply
                PlaybackService.update(activity, null)
            }
            "nowPlaying:set" -> PlaybackService.update(activity, args.optJSONObject(0))
        }
    }

    private fun invoke(channel: String, args: JSONArray): Any? = when (channel) {
        "app:info" -> JSONObject()
            .put("version", BuildConfig.VERSION_NAME)
            .put("dataDir", server.dataDir.path)
            .put("libraryDir", server.libraryDir.path)
            .put("update", updates.state)
        "server:state" -> server.state
        "server:start" -> server.start().also { BackgroundService.update(activity) }
        "server:stop" -> server.stop().also { BackgroundService.update(activity) }
        "server:teardown" -> server.remove(pathsToKeep(args.optJSONObject(0)))
            .also { BackgroundService.update(activity) }
        "server:probe" -> probe(args.getString(0), args.optInt(1, PROBE_TIMEOUT_MS))
        "server:request" -> requestLocalServer(args.getJSONObject(0))
        "settings:get" -> settings()
        "settings:update" -> updateSettings(args.getJSONObject(0))
        "folder:choose" -> server.libraryDir.path
        "file:download" -> download(args.getString(0))
        "signIn:begin" -> signIn.begin(args.optString(0))
        "signIn:finish" -> signIn.finish(args.getString(0))
        "signIn:cancel" -> signIn.cancel()
        "update:check" -> updates.check(quiet = false)
        "update:download" -> updates.download(args.optBoolean(0))
        "update:install" -> updates.install()
        "server:reveal" -> null
        else -> error("Aurral for Android doesn't support $channel yet")
    }

    private fun pathsToKeep(options: JSONObject?): List<File> {
        val paths = options?.optJSONArray("preservePaths") ?: return emptyList()
        return List(paths.length()) { paths.getString(it).trim() }.filter(String::isNotEmpty).map(::File)
    }

    private fun settings() = JSONObject()
        .put("runServer", server.settings.getBoolean("runServer", false))
        .put("shareOnNetwork", server.settings.getBoolean("shareOnNetwork", false))
        .put("openAtLogin", server.settings.getBoolean("openAtLogin", false))
        .put("discordPresence", false)
        .put("closeToTray", server.settings.getBoolean("closeToTray", true))
        .put("updateChannel", updates.channel)

    private fun updateSettings(patch: JSONObject): JSONObject {
        if (patch.has("shareOnNetwork")) {
            val share = patch.getBoolean("shareOnNetwork")
            if (share != server.settings.getBoolean("shareOnNetwork", false)) {
                server.settings.edit().putBoolean("shareOnNetwork", share).apply()
                server.restart()
            }
        }
        for (name in listOf("openAtLogin", "closeToTray")) {
            if (patch.has(name)) server.settings.edit().putBoolean(name, patch.getBoolean(name)).apply()
        }
        patch.optString("updateChannel").takeIf { it == "stable" || it == "nightly" }
            ?.let { updates.channel = it }
        BackgroundService.update(activity)
        return settings()
    }

    private fun probe(address: String, timeoutMs: Int): JSONObject? {
        val base = Uri.parse(address)
        if (base.scheme != "http" && base.scheme != "https") return null
        val timeout = timeoutMs.coerceIn(200, PROBE_TIMEOUT_MS)
        val url = "${address.substringBefore('?').substringBefore('#').trimEnd('/')}/api/health/bootstrap"
        val response = request(url, timeoutMs = timeout) ?: return null
        if (response.getInt("status") !in 200..299) return null
        val body = runCatching { JSONObject(response.getString("body")) }.getOrNull() ?: return null
        val version = body.opt("appVersion") as? String ?: return null
        val api = body.optJSONObject("api")
        return JSONObject()
            .put("version", version)
            .put("apiVersion", api?.optInt("version", 1)?.coerceAtLeast(1) ?: 1)
            .put("authRequired", body.optBoolean("authRequired"))
            .put("onboardingRequired", body.optBoolean("onboardingRequired"))
            .put("features", api?.optJSONArray("features") ?: JSONArray())
            .apply { body.optString("connectInstanceId").ifEmpty { null }?.let { put("connectInstanceId", it) } }
    }

    private fun requestLocalServer(details: JSONObject): JSONObject? {
        val url = Uri.parse(details.getString("url"))
        if ("${url.scheme}://${url.authority}" != LocalServer.ADDRESS) return null
        if (url.path !in LOCAL_REQUEST_PATHS) return null
        return request(
            url.toString(),
            method = details.getString("method"),
            headers = details.getJSONObject("headers"),
            body = details.opt("body") as? String,
        )
    }

    private fun request(
        url: String,
        method: String = "GET",
        headers: JSONObject = JSONObject(),
        body: String? = null,
        timeoutMs: Int = 0,
    ): JSONObject? = runCatching {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = timeoutMs
            connection.readTimeout = timeoutMs
            for (name in listOf("authorization", "content-type")) {
                headers.optString(name).ifEmpty { null }?.let { connection.setRequestProperty(name, it) }
            }
            if (method == "POST" && body != null) {
                connection.doOutput = true
                connection.outputStream.use { it.write(body.toByteArray()) }
            }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            JSONObject()
                .put("status", status)
                .put("contentType", connection.contentType.orEmpty())
                .put("body", stream?.bufferedReader()?.use { it.readText() }.orEmpty())
        } finally {
            connection.disconnect()
        }
    }.getOrNull()

    private fun download(url: String) {
        require(URLUtil.isNetworkUrl(url)) { "Invalid download URL" }
        val request = DownloadManager.Request(Uri.parse(url))
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(
                Environment.DIRECTORY_DOWNLOADS,
                URLUtil.guessFileName(url, null, null),
            )
        activity.getSystemService(DownloadManager::class.java).enqueue(request)
    }

    private companion object {
        const val PROBE_TIMEOUT_MS = 10_000
        val LOCAL_REQUEST_PATHS = setOf(
            "/api/onboarding/complete",
            "/api/onboarding/hub-link",
            "/api/onboarding/restore",
            "/api/onboarding/restore/apply",
        )
    }
}
