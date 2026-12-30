package com.redsteadz.relaydeviceingress

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** A store created by slice 1 (v5) gains group metadata columns without touching archive rows. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ArchiveV5UpgradeTest {
  private val tenant = "78000000-0000-4000-8000-000000000008"

  @Test
  fun `v5 archive upgrades to include group columns and keeps its rows`() {
    installFakeAndroidKeyStore()
    val context: Context = RuntimeEnvironment.getApplication()
    context.deleteDatabase("relay-capture.db")
    val now = System.currentTimeMillis()
    val id = "archive-v5-row"
    val envelope = """{"id":"$id","subject":"Saved","body":"Body"}""".toByteArray()
    val content = """{"subject":"Saved","body":"Body"}""".toByteArray()
    val crypto = CaptureQueueCrypto()
    val encryptedEnvelope = crypto.encrypt(tenant, id, envelope)
    val encryptedContent = crypto.encrypt(tenant, id, content)
    val file = context.getDatabasePath("relay-capture.db")
    file.parentFile?.mkdirs()
    val db = SQLiteDatabase.openOrCreateDatabase(file, null)
    try {
      db.execSQL(
        """
        CREATE TABLE silence_outcome_history (
          tenant_id TEXT NOT NULL,
          envelope_id TEXT NOT NULL,
          application_id TEXT NOT NULL,
          filter_rule_id TEXT,
          decision TEXT NOT NULL,
          decided_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, envelope_id)
        )
        """.trimIndent()
      )
      db.execSQL(
        """
        CREATE TABLE capture_archive (
          tenant_id TEXT NOT NULL,
          envelope_id TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK(source_kind IN ('notification','sms','unknown')),
          captured_at INTEGER NOT NULL,
          byte_count INTEGER NOT NULL DEFAULT 0,
          envelope_nonce BLOB,
          envelope_ciphertext BLOB,
          content_nonce BLOB,
          content_ciphertext BLOB,
          completeness TEXT NOT NULL DEFAULT 'complete'
            CHECK(completeness IN ('complete','incomplete','derived-only')),
          PRIMARY KEY (tenant_id, envelope_id)
        )
        """.trimIndent()
      )
      db.execSQL(
        """
        INSERT INTO capture_archive
          (tenant_id, envelope_id, source_kind, captured_at, byte_count,
           envelope_nonce, envelope_ciphertext, content_nonce, content_ciphertext, completeness)
        VALUES (?, ?, 'notification', ?, ?, ?, ?, ?, ?, 'complete')
        """.trimIndent(),
        arrayOf(
          tenant, id, now, envelope.size + content.size,
          encryptedEnvelope.nonce, encryptedEnvelope.ciphertext,
          encryptedContent.nonce, encryptedContent.ciphertext
        )
      )
      db.version = 5
    } finally {
      db.close()
    }

    val store = CaptureQueueStore(context)
    try {
      store.ensureMigrated()
      val columns = mutableListOf<String>()
      store.readableDatabase.rawQuery("PRAGMA table_info(capture_archive)", arrayOf()).use {
        while (it.moveToNext()) columns += it.getString(1)
      }
      assertTrue(columns.contains("group_key"))
      assertTrue(columns.contains("group_summary"))
      assertTrue(columns.contains("repeat_key"))
      assertEquals(1, store.archiveCount(tenant))
      assertTrue(store.archivedCopyReadable(tenant, id))
      assertEquals(1, (store.archivePage(null, null, null, 10)["items"] as List<*>).size)
    } finally {
      store.close()
    }
  }
}
