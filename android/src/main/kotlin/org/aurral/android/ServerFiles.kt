package org.aurral.android

import android.content.Context
import android.system.Os
import java.io.File
import java.util.zip.ZipInputStream

/** Unpacks the bundled server and points its program names at the ones Android installed. */
class ServerFiles(private val context: Context) {
    private val root = File(context.filesDir, "runtime")
    val server = File(root, "server")
    val lib = File(root, "lib")
    val etc = File(root, "etc")
    val bin = File(context.filesDir, "bin")

    fun prepare() {
        unpack()
        deleteTree(bin)
        bin.mkdirs()
        val programs = context.applicationInfo.nativeLibraryDir
        for ((name, library) in PROGRAMS) {
            Os.symlink("$programs/$library", File(bin, name).path)
        }
    }

    private fun unpack() {
        val installed = context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime
        val stamp = File(root, ".installed")
        if (stamp.exists() && stamp.readText() == installed.toString()) return
        deleteTree(root)
        ZipInputStream(context.assets.open("runtime.zip").buffered()).use { zip ->
            generateSequence { zip.nextEntry }.forEach { entry ->
                val target = File(root, entry.name)
                if (entry.isDirectory) {
                    target.mkdirs()
                } else {
                    target.parentFile?.mkdirs()
                    target.outputStream().use { zip.copyTo(it) }
                }
            }
        }
        stamp.writeText(installed.toString())
    }

    private companion object {
        val PROGRAMS = mapOf(
            "node" to "libnode.so",
            "python3" to "libpython.so",
            "ffmpeg" to "libffmpeg.so",
            "yt-dlp" to "libytdlp.so",
        )
    }
}
