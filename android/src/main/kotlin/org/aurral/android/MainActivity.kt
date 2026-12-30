package org.aurral.android

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.webkit.MimeTypeMap
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import java.io.IOException

private const val APP_HOST = "aurral.localhost"

// Plain http, so the web app may reach plain http servers. Browsers still treat
// localhost names as secure.
const val APP_ORIGIN = "http://$APP_HOST"

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView = WebView(this).apply {
            setBackgroundColor(getColor(R.color.background))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            webViewClient = AppClient()
            webChromeClient = FileChooserClient()
        }
        setContentView(FrameLayout(this).apply {
            setOnApplyWindowInsetsListener(::keepClearOfSystemBars)
            addView(webView)
        })
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(0, ::goBack)
        Bridge(this, webView)
        webView.loadUrl(APP_ORIGIN)
    }

    override fun onStart() {
        super.onStart()
        BackgroundService.update(this)
        (application as AurralApp).updates.checkSometimes()
    }

    override fun onDestroy() {
        PlaybackService.update(this, null)
        webView.destroy()
        super.onDestroy()
    }

    @Deprecated("Android 13 and later use the callback registered in onCreate")
    override fun onBackPressed() = goBack()

    private fun goBack() {
        if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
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

    @Deprecated("The replacement needs androidx.activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
        fileCallback = null
    }

    private inner class AppClient : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.url.host != APP_HOST) return null
            val path = request.url.path.orEmpty().trim('/')
            return asset(path) ?: if ('.' in path.substringAfterLast('/')) {
                WebResourceResponse("text/plain", null, 404, "Not Found", emptyMap(), null)
            } else {
                asset("index.html")
            }
        }

        private fun asset(path: String): WebResourceResponse? = try {
            val extension = path.substringAfterLast('.', "")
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

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame || request.url.host == APP_HOST) return false
            try {
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
            } catch (_: ActivityNotFoundException) {
            }
            return true
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recreate()
            return true
        }
    }

    private inner class FileChooserClient : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            startActivityForResult(params.createIntent(), 0)
            return true
        }
    }
}
