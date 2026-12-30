package org.aurral.android

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.concurrent.thread
import org.json.JSONObject

private const val HUB_ORIGIN = "https://aurral.org"
private const val CONNECT_CALLBACK = "/connect/callback"
private const val HUB_CALLBACK = "/api/auth/hub/callback"
private const val OIDC_CALLBACK = "/api/auth/oidc/callback"
private const val TIMEOUT_MINUTES = 10L
private const val REQUEST_TIMEOUT_MS = 10_000

/** Signs in through the browser and a loopback address. Matches desktop/src/signIn.ts. */
class SignIn(private val activity: Activity) {
    private class Pending(val callbackPath: String) {
        val socket = ServerSocket(0, 0, InetAddress.getByName("127.0.0.1"))
        val redirectUri = "http://127.0.0.1:${socket.localPort}$callbackPath"
        val result = CompletableFuture<JSONObject>()
    }

    private var pending: Pending? = null

    fun begin(requestedPath: String): String {
        val path = requestedPath.takeIf { it == HUB_CALLBACK || it == OIDC_CALLBACK } ?: CONNECT_CALLBACK
        val current = Pending(path)
        synchronized(this) {
            pending?.let { settle(it, failure("cancelled")) }
            pending = current
        }
        thread { listen(current) }
        return current.redirectUri
    }

    fun finish(authorizeUrl: String): JSONObject {
        val current = synchronized(this) { pending } ?: return failure("not_started")
        if (!isValidAuthorizeUrl(authorizeUrl, current)) {
            settle(current, failure("invalid_request"))
            return failure("invalid_request")
        }
        // Android would otherwise pause the app, and the listener, behind the browser.
        try {
            return BackgroundService.hold(activity) {
                activity.startActivity(browserTab(authorizeUrl))
                current.result.get(TIMEOUT_MINUTES, TimeUnit.MINUTES)
            }
        } catch (_: TimeoutException) {
            return failure("cancelled")
        } catch (_: RuntimeException) {
            return failure("failed")
        } finally {
            settle(current, failure("cancelled"))
        }
    }

    fun cancel() {
        synchronized(this) { pending }?.let { settle(it, failure("cancelled")) }
    }

    private fun settle(current: Pending, outcome: JSONObject) {
        synchronized(this) { if (pending === current) pending = null }
        current.result.complete(outcome)
        current.socket.close()
    }

    // Browsers open spare connections, so one that stays silent must not hold up the rest.
    private fun listen(current: Pending) {
        while (true) {
            val connection = runCatching { current.socket.accept() }.getOrNull() ?: return
            thread { runCatching { connection.use { answer(it, current) } } }
        }
    }

    private fun answer(connection: Socket, current: Pending) {
        connection.soTimeout = REQUEST_TIMEOUT_MS
        val reader = connection.getInputStream().bufferedReader()
        val target = reader.readLine()?.split(' ')?.getOrNull(1) ?: return
        while (!reader.readLine().isNullOrEmpty()) Unit
        val url = Uri.parse("http://127.0.0.1$target")
        if (url.path != current.callbackPath) {
            respond(connection, "404 Not Found", "")
            return
        }
        val outcome = outcome(url, current.callbackPath)
        val message = if (outcome.has("error")) {
            "Sign-in didn't finish. Go back to Aurral and try again."
        } else {
            "You're signed in. You can close this tab."
        }
        respond(connection, "200 OK", page(message))
        settle(current, outcome)
        activity.runOnUiThread {
            activity.startActivity(
                Intent(activity, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
    }

    private fun respond(connection: Socket, status: String, body: String) {
        val bytes = body.toByteArray()
        val head = "HTTP/1.1 $status\r\nContent-Type: text/html; charset=utf-8\r\n" +
            "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        connection.getOutputStream().apply {
            write(head.toByteArray() + bytes)
            flush()
        }
    }

    private fun page(message: String) =
        "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\">" +
            "<title>Aurral</title><style>body{margin:0;padding:24px;box-sizing:border-box;display:grid;" +
            "place-items:center;min-height:100vh;background:#000;color:#fff;text-align:center;" +
            "font:16px system-ui,sans-serif}</style><p>$message</p>"

    private fun outcome(url: Uri, callbackPath: String): JSONObject {
        val code = url.getQueryParameter("code").orEmpty()
        val state = url.getQueryParameter("state").orEmpty()
        if (code.isNotEmpty() && (state.isNotEmpty() || callbackPath == OIDC_CALLBACK)) {
            return JSONObject().put("code", code).put("state", state)
        }
        return failure(url.getQueryParameter("error") ?: "failed")
    }

    private fun isValidAuthorizeUrl(address: String, current: Pending): Boolean {
        // java.net.URI rejects malformed addresses that Uri would guess at.
        val strict = runCatching { URI(address) }.getOrNull() ?: return false
        if (strict.host == null || strict.rawUserInfo != null) return false
        val url = Uri.parse(address)
        val path = strict.path.orEmpty()
        fun has(name: String) = !url.getQueryParameter(name).isNullOrEmpty()
        fun returnsHere(name: String) = url.getQueryParameter(name) == current.redirectUri

        if (current.callbackPath == OIDC_CALLBACK) {
            return (strict.scheme == "https" || strict.scheme == "http") &&
                path.endsWith("/api/auth/oidc/login") &&
                returnsHere("app_redirect") && has("code_challenge")
        }
        if ("${strict.scheme}://${strict.rawAuthority}" != HUB_ORIGIN) return false
        if (current.callbackPath == HUB_CALLBACK) {
            return path == "/sign-in" && has("request") && has("state")
        }
        if (!returnsHere("redirect_uri")) return false
        return path == "/connect/authorize" ||
            PROVIDER_PATH.matches(path) && url.getQueryParameter("desktop") == "1" &&
            has("code_challenge") && has("state")
    }

    /** A null session makes browsers show the page as a tab on top of this app. */
    private fun browserTab(address: String) = Intent(Intent.ACTION_VIEW, Uri.parse(address))
        .addCategory(Intent.CATEGORY_BROWSABLE)
        .putExtras(Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) })

    private fun failure(reason: String) = JSONObject().put("error", reason)

    private companion object {
        val PROVIDER_PATH = Regex("/account/sign-in/[A-Za-z0-9-]+")
    }
}
