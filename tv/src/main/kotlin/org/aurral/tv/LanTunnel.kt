package org.aurral.tv

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.Executors
import kotlin.concurrent.thread

/**
 * WebView never loads http images or audio from a bare IP address into an https page, and that is
 * where most servers at home live. The page asks for `192-168-1-5-3001.localhost` instead, which
 * counts as secure, and the bytes pass through here untouched. The web side is lib/tv.ts.
 */
object LanTunnel {
    /** Fixed, so covers stay cached and a saved queue still plays after a restart. */
    private const val PORT = 28775
    private const val SUFFIX = ".localhost"
    private const val HEAD_LIMIT = 64 * 1024
    private const val CONNECT_TIMEOUT_MS = 10_000

    private val loopback = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
    private val listener = try {
        ServerSocket(PORT, 0, loopback)
    } catch (_: IOException) {
        ServerSocket(0, 0, loopback)
    }
    private val workers = Executors.newCachedThreadPool()

    val port: Int = listener.localPort

    init {
        thread(isDaemon = true, name = "lan-tunnel") {
            while (true) {
                val client = listener.accept()
                workers.execute { quietly { client.use(::serve) } }
            }
        }
    }

    /** The address behind a tunnel URL, for anything in the app that isn't the WebView. */
    fun direct(url: URL): URL {
        val server = serverFor(url.host) ?: return url
        return URL(url.protocol, server.address.hostAddress, server.port, url.file)
    }

    private fun serve(client: Socket) {
        val input = client.getInputStream()
        val head = readHead(input) ?: return
        val host = HOST.find(String(head, Charsets.ISO_8859_1))?.groupValues?.get(1) ?: return
        val address = serverFor(host) ?: return
        Socket().use { server ->
            server.connect(address, CONNECT_TIMEOUT_MS)
            server.getOutputStream().write(head)
            workers.execute { quietly { input.pipeTo(server.getOutputStream()); server.shutdownOutput() } }
            server.getInputStream().pipeTo(client.getOutputStream())
        }
    }

    private val HOST = Regex("\r\nhost: *([^:\r]+)", RegexOption.IGNORE_CASE)
    private val IPV4 = Regex("""\d+(-\d+){3}""")
    private val IPV6 = Regex("[0-9a-f-]+")

    private fun serverFor(host: String): InetSocketAddress? {
        if (!host.endsWith(SUFFIX)) return null
        val label = host.removeSuffix(SUFFIX)
        val ip = label.substringBeforeLast('-')
        val port = label.substringAfterLast('-').toIntOrNull() ?: return null
        val address = when {
            IPV4.matches(ip) -> ip.replace('-', '.')
            IPV6.matches(ip) -> ip.replace('-', ':')
            else -> return null
        }
        return InetSocketAddress(InetAddress.getByName(address), port)
    }

    private fun readHead(input: InputStream): ByteArray? {
        val buffer = ByteArray(HEAD_LIMIT)
        var length = 0
        while (length < HEAD_LIMIT) {
            val read = input.read(buffer, length, HEAD_LIMIT - length)
            if (read < 0) return null
            length += read
            if (String(buffer, 0, length, Charsets.ISO_8859_1).contains("\r\n\r\n")) return buffer.copyOf(length)
        }
        return null
    }

    private fun InputStream.pipeTo(output: OutputStream) {
        val buffer = ByteArray(HEAD_LIMIT)
        while (true) {
            val read = read(buffer)
            if (read < 0) return
            output.write(buffer, 0, read)
        }
    }

    /** Either side hanging up is how these end. */
    private fun quietly(work: () -> Unit) {
        try {
            work()
        } catch (_: IOException) {
        }
    }
}
