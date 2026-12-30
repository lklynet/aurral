package org.aurral.android

import java.io.File
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

/** Deletes a folder. Unlike `deleteRecursively`, it removes links instead of what they point to. */
fun deleteTree(root: File) {
    if (!Files.exists(root.toPath(), LinkOption.NOFOLLOW_LINKS)) return
    Files.walkFileTree(root.toPath(), object : SimpleFileVisitor<Path>() {
        override fun visitFile(file: Path, attributes: BasicFileAttributes): FileVisitResult {
            Files.delete(file)
            return FileVisitResult.CONTINUE
        }

        override fun postVisitDirectory(folder: Path, error: java.io.IOException?): FileVisitResult {
            if (error != null) throw error
            Files.delete(folder)
            return FileVisitResult.CONTINUE
        }
    })
}
