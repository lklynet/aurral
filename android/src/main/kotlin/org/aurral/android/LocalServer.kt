package org.aurral.android

import android.content.Context
import android.os.Environment
import android.os.Handler
import android.os.Looper
import java.io.File
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** Runs the bundled Aurral server as a child process. Matches Desktop's local server. */
class LocalServer(private val context: Context) {
    val settings = context.getSharedPreferences("settings", Context.MODE_PRIVATE)
    val dataDir = File(context.filesDir, "server")
    val libraryDir: File
        get() = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC)
            ?: File(context.filesDir, "Music")
    val logFile = File(context.filesDir, "server.log")

    @Volatile
    var state = JSONObject().put("status", "off")
        private set
    var onChange: ((JSONObject) -> Unit)? = null

    private val textPainter by lazy { TextPainter(File(context.cacheDir, "text.sock")) }
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()

    @Volatile
    private var process: Process? = null

    @Volatile
    private var wanted = false

    // The web app's calls arrive on several threads, so only one may start or stop the server at a time.
    @Synchronized
    fun start(): JSONObject {
        settings.edit().putBoolean("runServer", true).apply()
        if (wanted) return state
        wanted = true
        setState("starting")
        worker.execute { launch(1) }
        return state
    }

    @Synchronized
    fun stop() {
        settings.edit().putBoolean("runServer", false).apply()
        halt()
    }

    @Synchronized
    fun restart() {
        if (!wanted) return
        halt()
        start()
    }

    /** Stops the server and deletes its data, except entries that hold a path to keep. */
    @Synchronized
    fun remove(keep: List<File>) {
        stop()
        val kept = keep.map { it.canonicalFile }
        worker.submit {
            dataDir.listFiles().orEmpty()
                .filter { entry ->
                    val target = entry.canonicalFile
                    kept.none { it.startsWith(target) || target.startsWith(it) }
                }
                .forEach(::deleteTree)
        }.get()
    }

    private fun halt() {
        wanted = false
        process?.destroy()
        worker.submit {
            process?.let {
                if (!it.waitFor(STOP_TIMEOUT_SECONDS, TimeUnit.SECONDS)) it.destroyForcibly().waitFor()
            }
            process = null
            setState("off")
        }.get()
    }

    private fun setState(status: String, details: Map<String, Any?> = emptyMap()) {
        val next = JSONObject().put("status", status)
        details.forEach { (name, value) -> next.put(name, value ?: JSONObject.NULL) }
        state = next
        main.post { onChange?.invoke(next) }
    }

    private fun launch(attempt: Int) {
        if (!wanted) return
        val started = runCatching {
            val files = ServerFiles(context).apply { prepare() }
            dataDir.mkdirs()
            libraryDir.mkdirs()
            spawn(files)
        }.getOrElse { error ->
            wanted = false
            setState("failed", mapOf("reason" to "crashed", "detail" to error.toString()))
            return
        }
        process = started
        val ready = waitUntilReady(started)
        if (!wanted) return
        if (ready) {
            setState("running", mapOf("networkAddress" to networkAddress()))
            Thread { restartAfterExit(started) }.start()
            return
        }
        started.destroyForcibly().waitFor()
        val output = logFile.readText().takeLast(OUTPUT_TAIL_CHARS).trim()
        val portInUse = started.exitValue() == EXIT_DATA_DIR_OWNED || "already in use" in output
        if (!portInUse && attempt < STARTUP_ATTEMPTS) return launch(attempt + 1)
        wanted = false
        val reason = if (portInUse) "portInUse" else "crashed"
        setState("failed", mapOf("reason" to reason, "detail" to output))
    }

    private fun restartAfterExit(running: Process) {
        running.waitFor()
        worker.execute {
            if (!wanted || process !== running) return@execute
            setState("starting")
            launch(1)
        }
    }

    private fun spawn(files: ServerFiles): Process {
        val node = "${context.applicationInfo.nativeLibraryDir}/libnode.so"
        val arguments =
            listOf(node, "--max-semi-space-size=4", "--optimize-for-size", "backend/dist/server.mjs")
        val host = if (settings.getBoolean("shareOnNetwork", false)) "0.0.0.0" else "127.0.0.1"
        return ProcessBuilder(arguments)
            .directory(files.server)
            .redirectErrorStream(true)
            .redirectOutput(logFile)
            .apply {
                environment() += mapOf(
                    "PATH" to "${files.bin}:${System.getenv("PATH")}",
                    "LD_LIBRARY_PATH" to files.lib.path,
                    "PYTHONHOME" to files.lib.parent.orEmpty(),
                    "PYTHONDONTWRITEBYTECODE" to "1",
                    "SSL_CERT_FILE" to "${files.etc}/cert.pem",
                    "OPENSSL_CONF" to "${files.etc}/openssl.cnf",
                    "HOME" to context.filesDir.path,
                    "TMPDIR" to context.cacheDir.path,
                    "PORT" to PORT.toString(),
                    "AURRAL_HOST" to host,
                    "AURRAL_DATA_DIR" to dataDir.path,
                    "APP_VERSION" to BuildConfig.VERSION_NAME,
                    "AURRAL_TEXT_SOCKET" to textPainter.socket.path,
                    "NODE_COMPILE_CACHE" to "${context.cacheDir}/node",
                )
            }
            .start()
    }

    private fun waitUntilReady(server: Process): Boolean {
        val deadline = System.nanoTime() + TimeUnit.MINUTES.toNanos(READY_TIMEOUT_MINUTES)
        while (wanted && server.isAlive && System.nanoTime() < deadline) {
            if (isLive()) return true
            Thread.sleep(READY_POLL_MS)
        }
        return false
    }

    private fun isLive() = runCatching {
        val connection = URL("$ADDRESS/api/health/live").openConnection() as HttpURLConnection
        connection.connectTimeout = 1000
        connection.readTimeout = 1000
        try {
            connection.responseCode == 200
        } finally {
            connection.disconnect()
        }
    }.getOrDefault(false)

    private fun networkAddress(): String? {
        if (!settings.getBoolean("shareOnNetwork", false)) return null
        val addresses = NetworkInterface.getNetworkInterfaces().asSequence()
            .flatMap { it.inetAddresses.asSequence() }
            .filterIsInstance<Inet4Address>()
            .filter { !it.isLoopbackAddress }
            .toList()
        val pick = addresses.firstOrNull { it.isSiteLocalAddress } ?: addresses.firstOrNull()
        return pick?.let { "http://${it.hostAddress}:$PORT" }
    }

    companion object {
        const val PORT = 2875
        const val ADDRESS = "http://127.0.0.1:$PORT"
        private const val EXIT_DATA_DIR_OWNED = 75
        private const val STARTUP_ATTEMPTS = 3
        private const val OUTPUT_TAIL_CHARS = 4000
        private const val STOP_TIMEOUT_SECONDS = 10L
        private const val READY_TIMEOUT_MINUTES = 3L
        private const val READY_POLL_MS = 100L
    }
}
