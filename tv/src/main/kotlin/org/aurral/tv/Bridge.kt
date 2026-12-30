package org.aurral.tv

import android.app.Activity
import android.os.Build
import android.provider.Settings
import android.view.WindowManager
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import org.json.JSONObject

/** Answers `window.aurralTv`. The contract is AurralTv in lib/tv.ts. */
class Bridge(private val activity: Activity, webView: WebView) {
    private var page: JavaScriptReplyProxy? = null

    init {
        val origins = setOf(APP_ORIGIN)
        WebViewCompat.addWebMessageListener(webView, "aurralNative", origins) {
                _, message, _, isMainFrame, reply ->
            if (isMainFrame) receive(JSONObject(message.data.orEmpty()), reply)
        }
        val device = JSONObject().put("deviceName", deviceName()).put("tunnelPort", LanTunnel.port)
        val script = activity.assets.open("bridge.js").bufferedReader().use { it.readText() }
        WebViewCompat.addDocumentStartJavaScript(webView, "globalThis.aurralDevice = $device;$script", origins)
        PlaybackService.onCommand = { page?.postMessage(it) }
    }

    private fun deviceName(): String =
        Settings.Global.getString(activity.contentResolver, Settings.Global.DEVICE_NAME)
            ?.ifBlank { null } ?: Build.MODEL

    private fun receive(message: JSONObject, reply: JavaScriptReplyProxy) {
        when (message.getString("channel")) {
            "bridge:ready" -> {
                page = reply
                PlaybackService.update(null)
                keepScreenOn(false)
            }
            "nowPlaying:set" -> PlaybackService.update(message.optJSONObject("payload"))
            "screen:keepOn" -> keepScreenOn(message.optBoolean("payload"))
        }
    }

    private fun keepScreenOn(on: Boolean) {
        val flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        if (on) activity.window.addFlags(flag) else activity.window.clearFlags(flag)
    }
}
