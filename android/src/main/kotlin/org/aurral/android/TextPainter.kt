package org.aurral.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.fonts.Font
import android.graphics.fonts.FontFamily
import android.graphics.fonts.FontStyle
import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.util.Log
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import kotlin.math.ceil
import org.json.JSONObject

/**
 * Draws playlist cover titles for the server, whose image library can't draw text on Android.
 * Each connection sends one line of text as JSON and gets it back as a PNG.
 */
class TextPainter(val socket: File) {
    private val typefaces = ConcurrentHashMap<String, Typeface>()
    // Must stay referenced. Garbage collecting it closes the listening socket below.
    private val bound = LocalSocket()
    private val workers = Executors.newFixedThreadPool(2)

    init {
        socket.delete()
        val address = LocalSocketAddress(socket.path, LocalSocketAddress.Namespace.FILESYSTEM)
        bound.bind(address)
        val server = LocalServerSocket(bound.fileDescriptor)
        thread(isDaemon = true) {
            while (true) {
                val connection = server.accept()
                workers.execute { answer(connection) }
            }
        }
    }

    private fun answer(connection: LocalSocket) = connection.use {
        runCatching {
            val request = JSONObject(it.inputStream.bufferedReader().readText())
            it.outputStream.write(draw(request))
        }.onFailure { error -> Log.w("Aurral", "Couldn't draw a cover title", error) }
    }

    private fun draw(request: JSONObject): ByteArray {
        val text = request.getString("text")
        val size = request.getDouble("size").toFloat()
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
            typeface = typefaces.computeIfAbsent(request.getString("fontFile"), ::loadTypeface)
            textSize = size
            letterSpacing = request.getDouble("letterSpacing").toFloat() / size
            color = Color.parseColor(request.getString("color"))
        }
        val ink = Rect().also { paint.getTextBounds(text, 0, text.length, it) }
        val width = maxOf(ceil(paint.measureText(text)).toInt(), ink.right, 1)
        // One baseline for every line of a size, with room for accents and other scripts.
        val bitmap = Bitmap.createBitmap(width, ceil(size * HEIGHT).toInt(), Bitmap.Config.ARGB_8888)
        Canvas(bitmap).drawText(text, 0f, ceil(size * BASELINE).toFloat(), paint)
        return ByteArrayOutputStream()
            .also { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
            .toByteArray()
    }

    /** The cover font, then the phone's own fonts for characters it lacks. */
    private fun loadTypeface(path: String): Typeface =
        Typeface.CustomFallbackBuilder(FontFamily.Builder(Font.Builder(File(path)).build()).build())
            .setStyle(FontStyle(FontStyle.FONT_WEIGHT_BLACK, FontStyle.FONT_SLANT_UPRIGHT))
            .setSystemFallback("sans-serif")
            .build()

    private companion object {
        const val BASELINE = 1.25
        const val HEIGHT = 1.75
    }
}
