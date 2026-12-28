package com.redsteadz.relaydeviceingress

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Check 4 of `docs/operations/testing.md` for the encrypted queue: an update that runs the database
 * migration keeps every queued capture, including its stable identity.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CaptureQueueUpgradeTest {
  private val tenant = "73000000-0000-4000-8000-000000000003"

  @Test
  fun `an app update keeps every queued row`() {
    installFakeAndroidKeyStore()
    val context: Context = RuntimeEnvironment.getApplication()
    context.deleteDatabase("relay-capture.db")

    val now = System.currentTimeMillis()
    val id = "12000000-0000-4000-8000-000000000001"
    val payload = """{"id":"$id","body":"synthetic"}"""
    val payloadBytes = payload.toByteArray(Charsets.UTF_8)
    val encrypted = CaptureQueueCrypto().encrypt(tenant, id, payloadBytes)

    val databaseFile = context.getDatabasePath("relay-capture.db")
    databaseFile.parentFile?.mkdirs()
    val database = SQLiteDatabase.openOrCreateDatabase(databaseFile, null)
    try {
      database.execSQL(
        """
        CREATE TABLE capture_queue (
          tenant_id TEXT NOT NULL,
          envelope_id TEXT NOT NULL,
          captured_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          byte_count INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL CHECK(state IN ('pending','failed')),
          nonce BLOB NOT NULL,
          ciphertext BLOB NOT NULL,
          PRIMARY KEY (tenant_id, envelope_id)
        )
        """.trimIndent()
      )
      database.execSQL("CREATE INDEX capture_ready ON capture_queue(tenant_id, state, captured_at)")
      database.execSQL(
        """
        INSERT INTO capture_queue
          (tenant_id, envelope_id, captured_at, expires_at, byte_count, attempts, state, nonce, ciphertext)
        VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?)
        """.trimIndent(),
        arrayOf(
          tenant,
          id,
          now,
          now + 7L * 24 * 60 * 60 * 1000,
          payloadBytes.size,
          encrypted.nonce,
          encrypted.ciphertext
        )
      )
      database.version = 1
    } finally {
      database.close()
    }

    val store = CaptureQueueStore(context)
    try {
      val ready = store.ready(tenant, now, true)
      assertEquals(1, ready.size)
      assertEquals(id, ready.first()["envelopeId"])
      assertEquals(payload, ready.first()["envelopeJson"])
    } finally {
      store.close()
    }
  }
}
