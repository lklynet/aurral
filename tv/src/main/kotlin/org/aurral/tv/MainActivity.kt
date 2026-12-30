package org.aurral.tv

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.webkit.MimeTypeMap
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.IOException

private const val APP_HOST = "music.aurral.org"

/**
 * The app answers for this address itself and never contacts it. Servers and aurral.org
 * already trust it, so the TV app works with the ones people run today.
 */
const val APP_ORIGIN = "https://$APP_HOST"

/** The oldest Chromium with everything the web app uses. */
private const val OLDEST_WEBVIEW = 120

class MainActivity : Activity() {
    private var webView: WebView? = null
    private val updates by lazy { Updates(this) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!canRunWebApp()) {
            setContentView(TextView(this).apply {
                setText(R.string.old_webview)
                gravity = Gravity.CENTER
                textSize = 20f
                setPadding(120, 0, 120, 0)
            })
            return
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        val view = createWebView()
        webView = view
        setContentView(FrameLayout(this).apply {
            setOnApplyWindowInsetsListener(::keepClearOfSystemBars)
            addView(view)
        })
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(0, ::goBack)
        startForegroundService(Intent(this, PlaybackService::class.java))
        Bridge(this, view)
        view.loadUrl(APP_ORIGIN)
        view.requestFocus()
    }

    override fun onStart() {
        super.onStart()
        updates.check()
    }

    override fun onDestroy() {
        stopService(Intent(this, PlaybackService::class.java))
        webView?.destroy()
        super.onDestroy()
    }

    private fun canRunWebApp(): Boolean {
        val version = WebViewCompat.getCurrentWebViewPackage(this)?.versionName ?: return false
        val major = version.substringBefore('.').toIntOrNull() ?: return true
        return major >= OLDEST_WEBVIEW &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView() = WebView(this).apply {
        setBackgroundColor(getColor(R.color.background))
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        // Servers at home are plain http, and the page itself counts as https.
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        settings.userAgentString += " AurralTv/${BuildConfig.VERSION_NAME}"
        // Music goes on after Home is pressed.
        setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        webViewClient = AppClient()
    }

    @Deprecated("Android 13 and later use the callback registered in onCreate")
    override fun onBackPressed() = goBack()

    /** The web app closes what's open, and says when there was nothing to close. */
    private fun goBack() {
        val view = webView ?: return finish()
        view.evaluateJavascript("window.dispatchEvent(new Event('aurral:back', { cancelable: true }))") {
            if (it != "false") moveTaskToBack(true)
        }
    }

    private fun keepClearOfSystemBars(view: View, insets: WindowInsets): WindowInsets {
        if (Build.VERSION.SDK_INT >= 30) {
            val types = WindowInsets.Type.systemBars() or
                WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
            val bars = insets.getInsets(types)
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            return WindowInsets.CONSUMED
        }
        return view.onApplyWindowInsets(insets)
    }

    private inner class AppClient : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.url.host != APP_HOST) return null
            val path = request.url.path.orEmpty().trim('/')
            val file = if ('.' in path.substringAfterLast('/')) path else "index.html"
            return asset(file) ?: WebResourceResponse("text/plain", null, 404, "Not Found", emptyMap(), null)
        }

        private fun asset(path: String): WebResourceResponse? = try {
            val extension = path.substringAfterLast('.')
            val type = when (extension) {
                "js", "mjs" -> "text/javascript"
                "webmanifest" -> "application/manifest+json"
                else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
            }
            val encoding = if (type?.startsWith("text/") == true) "utf-8" else null
            WebResourceResponse(type, encoding, assets.open("web/$path"))
        } catch (_: IOException) {
            null
        }

        /** Few TVs have a browser, so the address is shown to open somewhere else. */
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame || request.url.host == APP_HOST) return false
            try {
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(this@MainActivity, request.url.toString(), Toast.LENGTH_LONG).show()
            }
            return true
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recreate()
            return true
        }
    }
}
