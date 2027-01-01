package com.redsteadz.relaydeviceingress

import android.content.Context
import android.database.sqlite.SQLiteFullException
import android.os.StatFs
import java.io.File
import java.util.Locale

/** Warn below 500 MB free, and keep a 64 MB reserve so the warning arrives before saves fail. */
internal const val LOW_SPACE_THRESHOLD_BYTES = 500L * 1024 * 1024
internal const val WRITE_RESERVE_BYTES = 64L * 1024 * 1024

/** Relay's own SQLite databases, used to say how much space Relay takes on this phone. */
private val RELAY_DATABASES = listOf("relay-capture.db", "relay-local.db")
private val SQLITE_SIDECARS = listOf("-wal", "-shm", "-journal")

internal object DeviceStorage {
  fun status(context: Context): Map<String, Any> {
    val stat = StatFs(context.filesDir.absolutePath)
    val freeBytes = stat.availableBytes
    return mapOf(
      "freeBytes" to freeBytes,
      "lowSpace" to (freeBytes < LOW_SPACE_THRESHOLD_BYTES),
      "writeReserveBytes" to WRITE_RESERVE_BYTES,
      "relayBytes" to relayBytes(context)
    )
  }

  /** Bytes held by Relay's SQLite databases and their write-ahead logs. Missing files count as 0. */
  fun relayBytes(context: Context): Long =
    RELAY_DATABASES.sumOf { name ->
      val base = context.getDatabasePath(name)
      (listOf(base) + SQLITE_SIDECARS.map { suffix -> File(base.path + suffix) })
        .filter { file -> file.isFile }
        .sumOf { file -> file.length() }
    }

  fun isLowSpace(freeBytes: Long): Boolean = freeBytes < LOW_SPACE_THRESHOLD_BYTES

  /** SQLite reports a full disk as SQLiteFullException, a coded message, or an errno string. */
  fun isFullError(error: Throwable): Boolean {
    var current: Throwable? = error
    while (current != null) {
      if (current is SQLiteFullException) return true
      val message = current.message?.uppercase(Locale.ROOT).orEmpty()
      if (
        message.contains("SQLITE_FULL") ||
          message.contains("DATABASE OR DISK IS FULL") ||
          message.contains("NO SPACE LEFT ON DEVICE") ||
          message.contains("ENOSPC")
      ) {
        return true
      }
      current = current.cause
    }
    return false
  }
}
