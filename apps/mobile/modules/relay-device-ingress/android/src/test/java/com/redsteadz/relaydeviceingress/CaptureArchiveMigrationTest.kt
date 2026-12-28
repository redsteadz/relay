package com.redsteadz.relaydeviceingress

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Step 1 slice 1: the permanent archive, the one-time copy of old rows, and paged reading.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CaptureArchiveMigrationTest {
  private val tenant = "75000000-0000-4000-8000-000000000005"
  private val secondTenant = "76000000-0000-4000-8000-000000000006"
  private lateinit var context: Context

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    context.deleteDatabase("relay-capture.db")
  }

  private fun createVersionFourDatabase() {
    val databaseFile = context.getDatabasePath("relay-capture.db")
    databaseFile.parentFile?.mkdirs()
    val database = SQLiteDatabase.openOrCreateDatabase(databaseFile, null)
    try {
      database.execSQL("""
        CREATE TABLE capture_queue (
          tenant_id TEXT NOT NULL,
          envelope_id TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK(source_kind IN ('notification','sms')),
          captured_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          byte_count INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL CHECK(state IN ('pending','failed')),
          nonce BLOB NOT NULL,
          ciphertext BLOB NOT NULL,
          PRIMARY KEY (tenant_id, envelope_id)
        )
      """.trimIndent())
      database.execSQL("CREATE INDEX capture_ready ON capture_queue(tenant_id, state, captured_at)")
      database.execSQL("""
        CREATE TABLE capture_content (
          tenant_id TEXT NOT NULL,
          envelope_id TEXT NOT NULL,
          captured_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          byte_count INTEGER NOT NULL,
          nonce BLOB NOT NULL,
          ciphertext BLOB NOT NULL,
          PRIMARY KEY (tenant_id, envelope_id)
        )
      """.trimIndent())
      database.execSQL("""
        CREATE TABLE silence_outcome (
          tenant_id TEXT NOT NULL,
          envelope_id TEXT NOT NULL,
          application_id TEXT NOT NULL,
          filter_rule_id TEXT,
          decision TEXT NOT NULL,
          decided_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, envelope_id)
        )
      """.trimIndent())
      database.execSQL(
        "CREATE INDEX silence_outcome_recent ON silence_outcome(tenant_id, decided_at DESC)"
      )
      database.version = 4
    } finally {
      database.close()
    }
  }

  private fun seedLegacyRows(now: Long) {
    val crypto = CaptureQueueCrypto()
    val db = SQLiteDatabase.openDatabase(
      context.getDatabasePath("relay-capture.db").path,
      null,
      SQLiteDatabase.OPEN_READWRITE
    )
    try {
      fun queue(id: String, state: String, capturedAt: Long, body: String) {
        val plaintext = """{"id":"$id","body":"$body"}""".toByteArray()
        val encrypted = crypto.encrypt(tenant, id, plaintext)
        db.execSQL(
          """INSERT INTO capture_queue
             (tenant_id, envelope_id, source_kind, captured_at, expires_at, byte_count, attempts,
              state, nonce, ciphertext)
             VALUES (?, ?, 'notification', ?, ?, ?, 0, ?, ?, ?)""",
          arrayOf<Any>(
            tenant, id, capturedAt, capturedAt + 7L * 24 * 60 * 60 * 1000,
            plaintext.size, state, encrypted.nonce, encrypted.ciphertext
          )
        )
      }
      fun content(owner: String, id: String, capturedAt: Long, body: String) {
        val plaintext = """{"body":"$body"}""".toByteArray()
        val encrypted = crypto.encrypt(owner, id, plaintext)
        db.execSQL(
          """INSERT INTO capture_content
             (tenant_id, envelope_id, captured_at, expires_at, byte_count, nonce, ciphertext)
             VALUES (?, ?, ?, ?, ?, ?, ?)""",
          arrayOf<Any>(
            owner, id, capturedAt, capturedAt + 30L * 24 * 60 * 60 * 1000,
            plaintext.size, encrypted.nonce, encrypted.ciphertext
          )
        )
      }
      val old = now - 40L * 24 * 60 * 60 * 1000
      queue("pending-1", "pending", now, "pending body")
      content(tenant, "pending-1", now, "pending body")
      queue("failed-1", "failed", now, "failed body")
      content(tenant, "failed-1", now, "failed body")
      queue("expired-1", "pending", old, "expired body")
      content(tenant, "expired-1", old, "expired body")
      queue("queue-only-1", "pending", now, "queue only")
      content(tenant, "content-only-1", now, "content only")
      content(secondTenant, "secondary-1", now, "secondary only")
      for (index in 0 until 1_005) {
        db.execSQL(
          """INSERT INTO silence_outcome
             (tenant_id, envelope_id, application_id, filter_rule_id, decision, decided_at, expires_at)
             VALUES (?, ?, 'com.example.syntheticchat', NULL, 'kept', ?, ?)""",
          arrayOf<Any>(
            tenant, "legacy-outcome-%04d".format(index), old + index, old + index
          )
        )
      }
    } finally {
      db.close()
    }
  }

  private fun historyCount(store: CaptureQueueStore, owner: String): Int =
    store.readableDatabase.rawQuery(
      "SELECT COUNT(*) FROM silence_outcome_history WHERE tenant_id=?",
      arrayOf(owner)
    ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }

  @Test
  fun `upgrade copies every queue, content and quiet row into the permanent tables`() {
    val now = System.currentTimeMillis()
    createVersionFourDatabase()
    seedLegacyRows(now)

    val store = CaptureQueueStore(context)
    try {
      store.ensureMigrated()
      assertEquals(5, store.archiveCount(tenant))
      assertEquals(1, store.archiveCount(secondTenant))
      assertEquals(1005, historyCount(store, tenant))

      val content = store.readContent(
        tenant,
        listOf("pending-1", "failed-1", "expired-1", "content-only-1")
      )
      assertEquals("""{"body":"pending body"}""", content["pending-1"])
      assertEquals("""{"body":"failed body"}""", content["failed-1"])
      assertEquals("""{"body":"expired body"}""", content["expired-1"])
      assertEquals("""{"body":"content only"}""", content["content-only-1"])

      val page = store.archivePage(null, null, null, 10)
      val items = page["items"] as List<*>
      assertEquals(6, items.size)
      assertEquals(false, page["hasMore"])
      assertEquals(
        setOf(tenant, secondTenant),
        items.map { (it as Map<*, *>)["profileId"] as String }.toSet()
      )
      val states = items.map { (it as Map<*, *>)["status"] as String }
      assertTrue(states.contains(ARCHIVE_COMPLETE))
      assertTrue(states.contains(ARCHIVE_INCOMPLETE))
    } finally {
      store.close()
    }
  }

  @Test
  fun `reopening after the upgrade adds no duplicate rows`() {
    val now = System.currentTimeMillis()
    createVersionFourDatabase()
    seedLegacyRows(now)

    val first = CaptureQueueStore(context)
    try {
      first.ensureMigrated()
    } finally {
      first.close()
    }
    val second = CaptureQueueStore(context)
    try {
      second.ensureMigrated()
      assertEquals(5, second.archiveCount(tenant))
      assertEquals(1, second.archiveCount(secondTenant))
      assertEquals(1005, historyCount(second, tenant))
    } finally {
      second.close()
    }
  }

  @Test
  fun `archive page returns every row including unreadable and pages by cursor`() {
    val store = CaptureQueueStore(context)
    try {
      val now = System.currentTimeMillis()
      for (index in 0 until 5) {
        store.archiveCapture(
          tenant,
          "archive-$index",
          "notification",
          now + index,
          """{"id":"archive-$index","subject":"Subject $index","body":"Body $index"}""",
          """{"subject":"Subject $index","body":"Body $index"}"""
        )
      }
      // Make one row unreadable without deleting it.
      store.writableDatabase.execSQL(
        "UPDATE capture_archive SET content_ciphertext = ? WHERE tenant_id=? AND envelope_id=?",
        arrayOf(byteArrayOf(0, 1, 2, 3), tenant, "archive-3")
      )
      store.recordDerivedOnlyArchiveEntry(tenant, "derived-1", "notification", now + 10)

      val first = store.archivePage(null, null, null, 4)
      val firstItems = first["items"] as List<*>
      assertEquals(4, firstItems.size)
      assertEquals(true, first["hasMore"])
      val firstIds = firstItems.map { (it as Map<*, *>)["id"] as String }
      assertEquals(listOf("derived-1", "archive-4", "archive-3", "archive-2"), firstIds)
      val unreadable = firstItems.first { (it as Map<*, *>)["id"] == "archive-3" } as Map<*, *>
      assertEquals(ARCHIVE_UNREADABLE, unreadable["status"])
      val derived = firstItems.first { (it as Map<*, *>)["id"] == "derived-1" } as Map<*, *>
      assertEquals(ARCHIVE_DERIVED_ONLY, derived["status"])

      val last = firstItems.last() as Map<*, *>
      val second = store.archivePage(
        last["capturedAt"] as Long,
        last["profileId"] as String,
        last["id"] as String,
        4
      )
      val secondItems = second["items"] as List<*>
      assertEquals(listOf("archive-1", "archive-0"), secondItems.map { (it as Map<*, *>)["id"] })
      assertEquals(false, second["hasMore"])
      assertNotNull(store.readContent(tenant, listOf("archive-0"))["archive-0"])
    } finally {
      store.close()
    }
  }

  @Test
  fun `acknowledging a queue row never removes its archived copy`() {
    val store = CaptureQueueStore(context)
    try {
      val now = System.currentTimeMillis()
      store.archiveCapture(tenant, "saved-1", "notification", now, """{"id":"saved-1"}""", null)
      store.enqueue(tenant, "saved-1", "notification", now, """{"id":"saved-1"}""")
      store.acknowledge(tenant, "saved-1")
      store.deleteBySource(tenant, "sms")

      assertEquals(1, store.archiveCount(tenant))
      assertTrue(store.hasArchived(tenant, "saved-1"))
    } finally {
      store.close()
    }
  }
}
