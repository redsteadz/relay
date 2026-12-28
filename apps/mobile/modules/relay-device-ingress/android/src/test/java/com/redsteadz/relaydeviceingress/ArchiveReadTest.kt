package com.redsteadz.relaydeviceingress

import android.content.Context
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Step 1 slice 3: reading every profile's archive, including oversized and derived-only rows. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ArchiveReadTest {
  private val tenantA = "78000000-0000-4000-8000-000000000012"
  private val tenantB = "78000000-0000-4000-8000-000000000013"
  private lateinit var context: Context
  private lateinit var store: CaptureQueueStore
  private var now = System.currentTimeMillis()

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    store = CaptureQueueStore(context)
    store.clearTenant(tenantA)
    store.clearTenant(tenantB)
  }

  private fun archive(
    tenantId: String,
    id: String,
    capturedAt: Long,
    body: String = "Body $id",
    app: String = "com.example.syntheticchat"
  ) {
    val envelope = """{"id":"$id","occurredAt":"2026-12-28T10:00:00Z","source":{"kind":"notification","applicationId":"$app"},"subject":"Subject $id","body":"$body"}"""
    val content = """{"subject":"Subject $id","body":"$body"}"""
    store.archiveCapture(tenantId, id, "notification", capturedAt, envelope, content)
  }

  private fun pageKeys(page: Map<String, Any>): List<Triple<Long, String, String>> =
    (page["items"] as List<*>).map { item ->
      val row = item as Map<*, *>
      Triple(row["capturedAt"] as Long, row["profileId"] as String, row["id"] as String)
    }

  @Test
  fun `pages the archive across every account with no prepared tenant`() {
    archive(tenantA, "a-old", now)
    archive(tenantB, "b-old", now)
    archive(tenantA, "a-new", now + 10)
    archive(tenantB, "b-new", now + 10)

    val seen = mutableListOf<Triple<Long, String, String>>()
    var page = store.archivePage(null, null, null, 2)
    seen += pageKeys(page)
    assertEquals(true, page["hasMore"])
    while (page["hasMore"] == true) {
      val last = (page["items"] as List<*>).last() as Map<*, *>
      page = store.archivePage(
        last["capturedAt"] as Long,
        last["profileId"] as String,
        last["id"] as String,
        2
      )
      seen += pageKeys(page)
    }

    assertEquals(4, seen.size)
    assertEquals(4, seen.toSet().size)
    assertEquals(setOf(tenantA, tenantB), seen.map { it.second }.toSet())
    assertTrue(seen.contains(Triple(now + 10, tenantA, "a-new")))
    assertTrue(seen.contains(Triple(now + 10, tenantB, "b-new")))
  }

  @Test
  fun `an oversized row is reported as too-large without stopping its page or deleting it`() {
    archive(tenantA, "normal", now + 3)
    archive(tenantA, "oversized", now + 2, body = "x".repeat(1_600_000))
    archive(tenantA, "corrupt", now + 1)
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET content_ciphertext = ? WHERE tenant_id=? AND envelope_id=?",
      arrayOf(byteArrayOf(0, 1, 2, 3), tenantA, "corrupt")
    )

    val page = store.archivePage(null, null, null, 10)
    val items = page["items"] as List<*>
    assertEquals(3, items.size)
    val byId = items.associate { (it as Map<*, *>)["id"] as String to it["status"] as String }
    assertEquals(ARCHIVE_COMPLETE, byId["normal"])
    assertEquals(ARCHIVE_TOO_LARGE, byId["oversized"])
    assertEquals(ARCHIVE_UNREADABLE, byId["corrupt"])
    assertFalse("too-large must be separate from unreadable", byId["oversized"] == byId["corrupt"])

    assertTrue(
      store.readableDatabase.rawQuery(
        "SELECT COUNT(*) FROM capture_archive WHERE tenant_id=? AND envelope_id='oversized'",
        arrayOf(tenantA)
      ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) == 1 }
    )
  }

  @Test
  fun `bulk placeholders list derived-only rows without overwriting a real capture`() {
    archive(tenantA, "real-1", now + 5)

    store.recordDerivedOnlyArchiveEntries(
      listOf(
        mapOf(
          "profileId" to tenantA,
          "id" to "derived-a",
          "sourceKind" to "notification",
          "capturedAt" to now
        ),
        mapOf(
          "profileId" to tenantB,
          "id" to "derived-b",
          "sourceKind" to "sms",
          "capturedAt" to now + 1
        ),
        mapOf(
          "profileId" to tenantA,
          "id" to "real-1",
          "sourceKind" to "notification",
          "capturedAt" to now + 5
        )
      )
    )

    val items = store.archivePage(null, null, null, 10)["items"] as List<*>
    val byKey = items.associate {
      val row = it as Map<*, *>
      "${row["profileId"]}:${row["id"]}" to row["status"] as String
    }
    assertEquals(3, byKey.size)
    assertEquals(ARCHIVE_DERIVED_ONLY, byKey["$tenantA:derived-a"])
    assertEquals(ARCHIVE_DERIVED_ONLY, byKey["$tenantB:derived-b"])
    assertEquals(ARCHIVE_COMPLETE, byKey["$tenantA:real-1"])
  }

  @Test
  fun `envelope pages walk every account and skip rows without a readable envelope`() {
    archive(tenantA, "env-a", now + 3)
    archive(tenantB, "env-b", now + 2)
    archive(tenantA, "env-corrupt", now + 1)
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET envelope_ciphertext = ? WHERE tenant_id=? AND envelope_id=?",
      arrayOf(byteArrayOf(0, 1, 2, 3), tenantA, "env-corrupt")
    )
    store.recordDerivedOnlyArchiveEntry(tenantB, "derived-only", "notification", now)

    val first = store.archiveEnvelopePage(null, null, null, 2)
    assertEquals(2, (first["items"] as List<*>).size)
    assertEquals(true, first["hasMore"])
    val secondLast = (first["items"] as List<*>).last() as Map<*, *>
    val second = store.archiveEnvelopePage(
      secondLast["capturedAt"] as Long,
      secondLast["profileId"] as String,
      secondLast["id"] as String,
      2
    )
    val thirdLast = (second["items"] as List<*>).last() as Map<*, *>
    val third = store.archiveEnvelopePage(
      thirdLast["capturedAt"] as Long,
      thirdLast["profileId"] as String,
      thirdLast["id"] as String,
      2
    )

    val rows = ((first["items"] as List<*>) + (second["items"] as List<*>) + (third["items"] as List<*>))
      .associateBy { (it as Map<*, *>)["id"] as String }
    assertEquals(4, rows.size)
    val envA = rows["env-a"] as Map<*, *>
    val envB = rows["env-b"] as Map<*, *>
    val corrupt = rows["env-corrupt"] as Map<*, *>
    val derived = rows["derived-only"] as Map<*, *>
    assertNotNull(envA["envelopeJson"])
    assertNotNull(envB["envelopeJson"])
    assertEquals(ARCHIVE_UNREADABLE, corrupt["status"])
    assertNull(corrupt["envelopeJson"])
    assertEquals(ARCHIVE_DERIVED_ONLY, derived["status"])
    assertNull(derived["envelopeJson"])
  }
}
