package com.redsteadz.relaydeviceingress

import android.database.sqlite.SQLiteFullException
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RuntimeEnvironment
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DeviceStorageTest {
  @Test
  fun `warns below 500 MB free and not at the threshold`() {
    assertTrue(DeviceStorage.isLowSpace(LOW_SPACE_THRESHOLD_BYTES - 1))
    assertFalse(DeviceStorage.isLowSpace(LOW_SPACE_THRESHOLD_BYTES))
    assertFalse(DeviceStorage.isLowSpace(LOW_SPACE_THRESHOLD_BYTES + 1))
  }

  @Test
  fun `counts Relay database files and their sidecars, ignoring missing ones`() {
    val context = RuntimeEnvironment.getApplication()
    val capture = context.getDatabasePath("relay-capture.db")
    capture.parentFile?.mkdirs()
    capture.writeBytes(ByteArray(2048))
    File(capture.path + "-wal").writeBytes(ByteArray(512))
    val local = context.getDatabasePath("relay-local.db")
    local.parentFile?.mkdirs()
    local.writeBytes(ByteArray(1024))
    assertEquals(2048L + 512L + 1024L, DeviceStorage.relayBytes(context))
  }

  @Test
  fun `recognizes a full storage migration failure in a cause chain`() {
    assertTrue(DeviceStorage.isFullError(SQLiteFullException("database or disk is full")))
    assertTrue(
      DeviceStorage.isFullError(RuntimeException("wrapped", SQLiteFullException("full")))
    )
    assertTrue(
      DeviceStorage.isFullError(RuntimeException("database or disk is full (code 13 SQLITE_FULL)"))
    )
    assertFalse(DeviceStorage.isFullError(RuntimeException("synthetic unrelated failure")))
  }
}
