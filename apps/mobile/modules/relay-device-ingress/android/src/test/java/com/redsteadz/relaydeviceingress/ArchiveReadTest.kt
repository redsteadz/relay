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
    app: String = "com.example.syntheticchat",
    sourceKind: String = "notification",
    groupKey: String? = null,
    groupSummary: Boolean = false,
    conversationTitle: String? = null
  ) {
    val source = if (sourceKind == "sms") {
      """{"kind":"sms","externalId":"synthetic-$id"}"""
    } else {
      """{"kind":"notification","externalId":"synthetic-$id","applicationId":"$app"}"""
    }
    val envelope = """{"id":"$id","occurredAt":"2026-12-28T10:00:00Z","source":$source,"subject":"Subject $id","body":"$body"}"""
    val titleField = if (conversationTitle == null) {
      ""
    } else {
      ""","conversationTitle":"$conversationTitle""""
    }
    val content = """{"subject":"Subject $id","body":"$body"$titleField}"""
    store.archiveCapture(
      tenantId, id, sourceKind, capturedAt, envelope, content, groupKey, groupSummary
    )
  }

  private fun pageKeys(page: Map<String, Any>): List<Triple<Long, String, String>> =
    (page["items"] as List<*>).map { item ->
      val row = item as Map<*, *>
      Triple(row["capturedAt"] as Long, row["profileId"] as String, row["id"] as String)
    }

  @Test
  fun `sets a busy timeout on the archive connection`() {
    val timeout = store.readableDatabase.rawQuery("PRAGMA busy_timeout", emptyArray()).use { cursor ->
      assertTrue(cursor.moveToFirst())
      cursor.getInt(0)
    }
    assertEquals(5000, timeout)
  }

  @Test
  fun `reads the saved conversation title from the device content record`() {
    archive(tenantA, "group-chat", now + 5, conversationTitle = "Weekend Trip")

    val page = store.archivePage(null, null, null, 10)
    val row = (page["items"] as List<*>).single() as Map<*, *>
    assertEquals("Weekend Trip", row["conversationTitle"])
    assertEquals("Weekend Trip", store.archiveItem(tenantA, "group-chat")?.get("conversationTitle"))
    assertEquals(
      "Weekend Trip",
      (store.archiveItems(listOf(mapOf("profileId" to tenantA, "id" to "group-chat"))).single())["conversationTitle"]
    )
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
  fun `candidate metadata walks every account and envelopes decrypt only chosen readable rows`() {
    archive(tenantA, "env-a", now + 3)
    archive(tenantB, "env-b", now + 2)
    archive(tenantA, "env-corrupt", now + 1)
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET envelope_ciphertext = ? WHERE tenant_id=? AND envelope_id=?",
      arrayOf(byteArrayOf(0, 1, 2, 3), tenantA, "env-corrupt")
    )
    store.recordDerivedOnlyArchiveEntry(tenantB, "derived-only", "notification", now)

    val first = store.archiveCandidatePage(null, null, null, 3)
    assertEquals(3, (first["items"] as List<*>).size)
    assertEquals(true, first["hasMore"])
    val secondLast = (first["items"] as List<*>).last() as Map<*, *>
    val second = store.archiveCandidatePage(
      secondLast["capturedAt"] as Long,
      secondLast["profileId"] as String,
      secondLast["id"] as String,
      3
    )
    val rows = ((first["items"] as List<*>) + (second["items"] as List<*>))
      .associateBy { (it as Map<*, *>)["id"] as String }
    assertEquals(4, rows.size)
    // Metadata pages never carry decrypted content or blobs.
    assertTrue(rows.values.none { it as Map<*, *>; it.containsKey("envelopeJson") })
    assertEquals(ARCHIVE_COMPLETE, (rows["env-a"] as Map<*, *>)["status"])
    assertEquals(ARCHIVE_COMPLETE, (rows["env-corrupt"] as Map<*, *>)["status"])
    assertEquals(ARCHIVE_DERIVED_ONLY, (rows["derived-only"] as Map<*, *>)["status"])

    val envelopes = store.archiveEnvelopes(
      listOf(
        mapOf("profileId" to tenantA, "id" to "env-a"),
        mapOf("profileId" to tenantB, "id" to "env-b"),
        mapOf("profileId" to tenantA, "id" to "env-corrupt"),
        mapOf("profileId" to tenantB, "id" to "derived-only"),
        mapOf("profileId" to tenantA, "id" to "missing")
      )
    ).associateBy { (it as Map<*, *>)["id"] as String }
    assertEquals(4, envelopes.size)
    assertNotNull((envelopes["env-a"] as Map<*, *>)["envelopeJson"])
    assertNotNull((envelopes["env-b"] as Map<*, *>)["envelopeJson"])
    val corrupt = envelopes["env-corrupt"] as Map<*, *>
    assertEquals(ARCHIVE_UNREADABLE, corrupt["status"])
    assertNull(corrupt["envelopeJson"])
    val derived = envelopes["derived-only"] as Map<*, *>
    assertEquals(ARCHIVE_DERIVED_ONLY, derived["status"])
    assertNull(derived["envelopeJson"])
  }

  @Test
  fun `quiet comes only from recorded dismissed or snoozed decisions`() {
    archive(tenantA, "dismissed-row", now + 4)
    archive(tenantA, "snoozed-row", now + 3)
    archive(tenantB, "declined-row", now + 2)
    archive(tenantA, "plain-row", now + 1)
    store.recordSilenceOutcome(
      tenantA, "dismissed-row", "com.example.syntheticchat", "rule", "dismissed", now
    )
    store.recordSilenceOutcome(
      tenantA, "snoozed-row", "com.example.syntheticchat", "rule", "snoozed", now
    )
    store.recordSilenceOutcome(
      tenantB, "declined-row", "com.example.syntheticchat", "rule", "declined", now
    )

    val rows = (store.archivePage(null, null, null, 10)["items"] as List<*>)
      .associate { (it as Map<*, *>)["id"] as String to it["quiet"] as Boolean }
    assertEquals(true, rows["dismissed-row"])
    assertEquals(true, rows["snoozed-row"])
    assertEquals(false, rows["declined-row"])
    assertEquals(false, rows["plain-row"])
  }

  @Test
  fun `quiet-only page filters in SQL before decrypting anything else`() {
    archive(tenantA, "quiet-old", now + 1)
    archive(tenantA, "noisy-new", now + 2)
    archive(tenantA, "quiet-new", now + 3)
    store.recordSilenceOutcome(
      tenantA, "quiet-old", "com.example.syntheticchat", "rule", "dismissed", now
    )
    store.recordSilenceOutcome(
      tenantA, "quiet-new", "com.example.syntheticchat", "rule", "snoozed", now
    )
    // If the noisy row were read at all it would come back unreadable, so a clean page proves the
    // quiet filter ran in SQL before decryption.
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET envelope_ciphertext = ?, content_ciphertext = ? " +
        "WHERE tenant_id=? AND envelope_id=?",
      arrayOf(byteArrayOf(0, 1, 2, 3), byteArrayOf(0, 1, 2, 3), tenantA, "noisy-new")
    )

    val first = store.archivePage(null, null, null, 1, quietOnly = true)
    val firstItems = first["items"] as List<*>
    assertEquals(1, firstItems.size)
    val firstRow = firstItems[0] as Map<*, *>
    assertEquals("quiet-new", firstRow["id"])
    assertEquals(true, firstRow["quiet"])
    assertEquals(ARCHIVE_COMPLETE, firstRow["status"])
    assertEquals(true, first["hasMore"])

    val second = store.archivePage(
      firstRow["capturedAt"] as Long,
      firstRow["profileId"] as String,
      firstRow["id"] as String,
      1,
      quietOnly = true
    )
    val secondItems = second["items"] as List<*>
    assertEquals(1, secondItems.size)
    val secondRow = secondItems[0] as Map<*, *>
    assertEquals("quiet-old", secondRow["id"])
    assertEquals(ARCHIVE_COMPLETE, secondRow["status"])
    assertEquals(false, second["hasMore"])
  }

  @Test
  fun `date bounds narrow the archive scan with inclusive lower and exclusive upper`() {
    archive(tenantA, "too-old", now)
    archive(tenantA, "at-lower", now + 100)
    archive(tenantA, "inside", now + 200)
    archive(tenantA, "at-upper", now + 300)

    val page = store.archivePage(null, null, null, 10, now + 100, now + 300)
    val ids = (page["items"] as List<*>).map { (it as Map<*, *>)["id"] as String }
    assertEquals(listOf("inside", "at-lower"), ids)
    assertEquals(false, page["hasMore"])
  }

  @Test
  fun `reads one item by profile and id and decodes only selected rows`() {
    archive(tenantA, "a-one", now + 3)
    archive(tenantB, "b-one", now + 2)
    archive(tenantA, "a-corrupt", now + 1)
    archive(tenantA, "a-oversized", now, body = "x".repeat(1_600_000))
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET content_ciphertext = ? WHERE tenant_id=? AND envelope_id=?",
      arrayOf(byteArrayOf(0, 1, 2, 3), tenantA, "a-corrupt")
    )

    val one = store.archiveItem(tenantA, "a-one")
    assertNotNull(one)
    assertEquals("a-one", one?.get("id"))
    assertEquals(tenantA, one?.get("profileId"))
    assertEquals(ARCHIVE_COMPLETE, one?.get("status"))
    assertEquals("Body a-one", one?.get("body"))
    assertNull(store.archiveItem(tenantA, "missing"))
    assertNull(store.archiveItem("", "a-one"))

    val corrupt = store.archiveItem(tenantA, "a-corrupt")
    assertEquals(ARCHIVE_UNREADABLE, corrupt?.get("status"))
    val oversized = store.archiveItem(tenantA, "a-oversized")
    assertEquals(ARCHIVE_TOO_LARGE, oversized?.get("status"))

    val rows = store.archiveItems(
      listOf(
        mapOf("profileId" to tenantB, "id" to "b-one"),
        mapOf("profileId" to tenantA, "id" to "a-one"),
        mapOf("profileId" to tenantA, "id" to "a-corrupt"),
        mapOf("profileId" to tenantA, "id" to "missing")
      )
    ).associateBy { it["id"] as String }
    assertEquals(3, rows.size)
    assertEquals(ARCHIVE_COMPLETE, rows["b-one"]?.get("status"))
    assertEquals(ARCHIVE_COMPLETE, rows["a-one"]?.get("status"))
    assertEquals(ARCHIVE_UNREADABLE, rows["a-corrupt"]?.get("status"))
  }

  @Test
  fun `inbox metadata page narrows in SQL without reading content`() {
    archive(tenantA, "quiet-old", now + 1)
    archive(tenantA, "quiet-new", now + 2)
    archive(tenantB, "sms-newest", now + 3, sourceKind = "sms")
    store.recordSilenceOutcome(
      tenantA, "quiet-new", "com.example.syntheticchat", "rule", "snoozed", now
    )
    store.recordSilenceOutcome(
      tenantA, "quiet-old", "com.example.syntheticchat", "rule", "dismissed", now
    )
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET envelope_ciphertext = ?, content_ciphertext = ? " +
        "WHERE tenant_id=? AND envelope_id=?",
      arrayOf(byteArrayOf(0, 1, 2, 3), byteArrayOf(0, 1, 2, 3), tenantA, "quiet-old")
    )

    val quiet = store.archiveInboxMetadataPage(null, null, null, 10, quietOnly = true)
    val quietRows = quiet["items"] as List<*>
    assertEquals(2, quietRows.size)
    val quietNew = quietRows[0] as Map<*, *>
    assertEquals("quiet-new", quietNew["id"])
    assertEquals(true, quietNew["quiet"])
    assertEquals(ARCHIVE_COMPLETE, quietNew["status"])
    assertFalse(quietNew.containsKey("body"))
    assertFalse(quietNew.containsKey("envelopeJson"))

    val sms = store.archiveInboxMetadataPage(null, null, null, 10, sourceKind = "sms")
    val smsIds = (sms["items"] as List<*>).map { (it as Map<*, *>)["id"] as String }
    assertEquals(listOf("sms-newest"), smsIds)

    val bounded = store.archiveInboxMetadataPage(null, null, null, 10, now + 2, now + 3)
    val boundedIds = (bounded["items"] as List<*>).map { (it as Map<*, *>)["id"] as String }
    assertEquals(listOf("quiet-new"), boundedIds)
  }

  @Test
  fun `visible count and inbox metadata hide group summaries with a captured child`() {
    archive(tenantA, "child", now + 1, groupKey = "group-1", groupSummary = false)
    archive(tenantA, "summary-hidden", now + 2, groupKey = "group-1", groupSummary = true)
    archive(tenantA, "summary-only", now + 3, groupKey = "group-2", groupSummary = true)

    val page = store.archiveInboxMetadataPage(null, null, null, 10)
    val ids = (page["items"] as List<*>).map { (it as Map<*, *>)["id"] as String }
    assertEquals(listOf("summary-only", "child"), ids)
    assertEquals(2, store.archiveVisibleCount())
    assertEquals(
      listOf("summary-hidden"),
      store.archiveHiddenSummaryKeys().map { it["id"] as String }
    )

    archive(tenantB, "child-two", now + 4, groupKey = "group-1", groupSummary = false)
    // A child under another profile does not hide this profile's summary.
    val pageAgain = store.archiveInboxMetadataPage(null, null, null, 10)
    val idsAgain = (pageAgain["items"] as List<*>).map { (it as Map<*, *>)["id"] as String }
    assertEquals(listOf("child-two", "summary-only", "child"), idsAgain)
    assertEquals(3, store.archiveVisibleCount())
    assertEquals(
      listOf("summary-hidden"),
      store.archiveHiddenSummaryKeys().map { it["id"] as String }
    )
    assertEquals(1, store.archiveVisibleCount(now + 2, now + 4))
    assertEquals(1, store.archiveVisibleCount(sourceKind = "notification", fromCapturedAt = now + 4))
  }

  @Test
  fun `archive reads do not hold the capture lock`() {
    val source = listOf(
      java.io.File("src/main/java/com/redsteadz/relaydeviceingress/RelayDeviceIngressModule.kt"),
      java.io.File(
        "apps/mobile/modules/relay-device-ingress/android/src/main/java/" +
          "com/redsteadz/relaydeviceingress/RelayDeviceIngressModule.kt"
      )
    ).first { it.exists() }.readText()
    for (
      name in listOf(
        "getArchivePage",
        "getArchiveMetadataPage",
        "getArchiveEnvelopes",
        "getArchiveItem",
        "getArchiveItems",
        "getArchiveInboxMetadataPage",
        "getArchiveInboxGroupMetadata",
        "backfillRepeatKeys",
        "getArchiveVisibleCount",
        "getArchiveHiddenSummaryKeys"
      )
    ) {
      val start = source.indexOf("AsyncFunction(\"$name\")")
      assertTrue("missing $name", start >= 0)
      val next = source.indexOf("AsyncFunction(", start + 1)
      val block = if (next < 0) source.substring(start) else source.substring(start, next)
      assertFalse(
        "$name must decrypt outside the capture lock",
        block.contains("synchronized(NotificationCaptureStateLock)")
      )
    }
  }
}
