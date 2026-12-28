package com.redsteadz.relaydeviceingress

import android.content.Context
import android.database.sqlite.SQLiteFullException
import android.os.StatFs
import java.util.Locale

/** Warn below 500 MB free, and keep a 64 MB reserve so the warning arrives before saves fail. */
internal const val LOW_SPACE_THRESHOLD_BYTES = 500L * 1024 * 1024
internal const val WRITE_RESERVE_BYTES = 64L * 1024 * 1024

internal object DeviceStorage {
  fun status(context: Context): Map<String, Any> {
    val stat = StatFs(context.filesDir.absolutePath)
    val freeBytes = stat.availableBytes
    return mapOf(
      "freeBytes" to freeBytes,
      "lowSpace" to (freeBytes < LOW_SPACE_THRESHOLD_BYTES),
      "writeReserveBytes" to WRITE_RESERVE_BYTES
    )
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
