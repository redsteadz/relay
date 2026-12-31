package com.redsteadz.relaydeviceingress

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** ADR-0026: opaque repeat keys, complete-only grouping, legacy backfill and archive read fixes. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class RepeatGroupingTest {
  private val tenant = "78000000-0000-4000-8000-000000000020"
  private val otherTenant = "78000000-0000-4000-8000-000000000021"
  private lateinit var context: Context
  private lateinit var store: CaptureQueueStore
  private val day = 1_800_000_000_000L

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    store = CaptureQueueStore(context)
    store.clearTenant(tenant)
    store.clearTenant(otherTenant)
  }

  private fun archive(
    id: String,
    capturedAt: Long,
    body: String = "Shared body",
    app: String = "com.example.chatapp",
    sourceKind: String = "notification",
    conversationTitle: String? = null,
    sender: String? = null,
    subject: String? = "Headline",
    tenantId: String = tenant
  ) {
    val source = if (sourceKind == "sms") {
      """{"kind":"sms","externalId":"$id"}"""
    } else {
      """{"kind":"notification","externalId":"$id","applicationId":"$app"}"""
    }
    val envelope = JSONObject()
      .put("id", id)
      .put("occurredAt", "2026-12-28T10:00:00Z")
      .put("source", JSONObject(source))
      .put("body", body)
    if (subject != null) envelope.put("subject", subject)
    val content = JSONObject()
      .put("body", body)
      .put("sourceKind", sourceKind)
      .put("applicationId", app)
    if (subject != null) content.put("subject", subject)
    if (conversationTitle != null) content.put("conversationTitle", conversationTitle)
    if (sender != null) content.put("sender", sender)
    store.archiveCapture(
      tenantId,
      id,
      sourceKind,
      capturedAt,
      envelope.toString(),
      content.toString()
    )
  }

  private fun repeatKey(id: String, tenantId: String = tenant): String? =
    store.readableDatabase.rawQuery(
      "SELECT repeat_key FROM capture_archive WHERE tenant_id=? AND envelope_id=?",
      arrayOf(tenantId, id)
    ).use { cursor ->
      if (!cursor.moveToFirst()) return@use null
      if (cursor.isNull(0)) null else cursor.getString(0)
    }

  @Test
  fun `key is opaque, versioned and identical only for app title and full text`() {
    archive("a1", day, body = "Are we still on for 7?", sender = "Ada Lovelace")
    archive("a2", day + 1_000, body = "Are we still on for 7?", sender = "Ada Lovelace")
    archive("different-body", day + 2_000, body = "Different text", sender = "Ada Lovelace")
    archive("other-app", day + 3_000, body = "Are we still on for 7?", app = "com.example.other", sender = "Ada Lovelace")

    val key = repeatKey("a1")
    assertNotNull(key)
    assertEquals(key, repeatKey("a2"))
    assertFalse(key == repeatKey("different-body"))
    assertFalse(key == repeatKey("other-app"))
    assertTrue(key!!.matches(Regex("[0-9a-f]{64}")))
    assertFalse(key.contains("Ada", ignoreCase = true))
    assertFalse(key.contains("Dinner", ignoreCase = true))
  }

  @Test
  fun `group chat sender stays out of the key while direct chats separate by sender`() {
    archive("group-a", day, conversationTitle = "Weekend Trip", sender = "Linus")
    archive("group-b", day + 1, conversationTitle = "Weekend Trip", sender = "Grace Hopper")
    archive("direct-a", day + 2, sender = "Linus")
    archive("direct-b", day + 3, sender = "Grace Hopper")
    archive("sms-a", day + 4, sourceKind = "sms", sender = "+923001234567")
    archive("sms-b", day + 5, sourceKind = "sms", sender = "+923001234567")

    assertEquals(repeatKey("group-a"), repeatKey("group-b"))
    assertFalse(repeatKey("direct-a") == repeatKey("direct-b"))
    assertEquals(repeatKey("sms-a"), repeatKey("sms-b"))
    assertFalse(repeatKey("sms-a") == repeatKey("group-a"))
  }

  @Test
  fun `trailing message counts are stripped from the key and own sender is ignored`() {
    archive("count-1", day, conversationTitle = "Weekend Trip (3 messages)", sender = "Linus")
    archive("count-2", day + 1, conversationTitle = "Weekend Trip (4 messages)", sender = "Linus")
    archive("plain", day + 2, conversationTitle = "Weekend Trip", sender = "Linus")
    archive("people", day + 3, conversationTitle = "Weekend Trip (3 people)", sender = "Linus")

    assertEquals(repeatKey("plain"), repeatKey("count-1"))
    assertEquals(repeatKey("plain"), repeatKey("count-2"))
    assertFalse(repeatKey("plain") == repeatKey("people"))

    archive("own-reply", day + 4, conversationTitle = null, sender = "You", subject = "Ada Lovelace")
    archive("real-sender", day + 5, sender = "Ada Lovelace", subject = "Ada Lovelace")
    assertEquals(repeatKey("real-sender"), repeatKey("own-reply"))
  }

  @Test
  fun `concurrent first key creation uses one keystore key`() {
    val envelope = JSONObject()
      .put("id", "race")
      .put(
        "source",
        JSONObject().put("kind", "notification").put("applicationId", "com.example.chat")
      )
      .put("subject", "Weekend Trip")
      .put("body", "On my way")
      .toString()
    val content = JSONObject()
      .put("sourceKind", "notification")
      .put("applicationId", "com.example.chat")
      .put("conversationTitle", "Weekend Trip")
      .put("sender", "Linus")
      .put("subject", "Weekend Trip")
      .put("body", "On my way")
      .toString()
    FakeHmacKeyGate.delayMs = 250
    val pool = Executors.newFixedThreadPool(2)
    try {
      val start = CountDownLatch(1)
      val tasks = List(2) {
        pool.submit<String?> {
          start.await()
          RepeatKey.compute(envelope, content, "notification")
        }
      }
      start.countDown()
      val first = tasks[0].get(5, TimeUnit.SECONDS)
      val second = tasks[1].get(5, TimeUnit.SECONDS)
      assertNotNull(first)
      assertEquals(first, second)
      assertEquals(1, FakeHmacKeyGate.generatedCount)
    } finally {
      FakeHmacKeyGate.delayMs = 0
      pool.shutdownNow()
    }
  }

  private fun archiveLongChat(id: String, capturedAt: Long, messageText: String) {
    val prefix = "x".repeat(1_024)
    val envelope = JSONObject()
      .put("id", id)
      .put("occurredAt", "2026-12-28T10:00:00Z")
      .put(
        "source",
        JSONObject()
          .put("kind", "notification")
          .put("externalId", id)
          .put("applicationId", "com.example.chatapp")
      )
      .put("sender", "Linus")
      .put("subject", "Weekend Trip")
      .put("body", prefix)
    val content = JSONObject()
      .put("subject", "Weekend Trip")
      .put("conversationTitle", "Weekend Trip")
      .put("sender", "Linus")
      .put("body", prefix)
      .put("shortText", prefix)
      .put("applicationId", "com.example.chatapp")
      .put("sourceKind", "notification")
      .put(
        "messages",
        JSONArray()
          .put(JSONObject().put("sender", "Grace Hopper").put("text", prefix + "older message"))
          .put(JSONObject().put("sender", "Linus").put("text", messageText))
      )
    store.archiveCapture(
      tenant,
      id,
      "notification",
      capturedAt,
      envelope.toString(),
      content.toString()
    )
  }

  @Test
  fun `long chat body uses the full newest message in the read and the repeat key`() {
    val prefix = "x".repeat(1_024)
    val first = prefix + "A".repeat(4_096)
    val second = prefix + "B".repeat(4_096)
    archiveLongChat("long-a", day, first)
    archiveLongChat("long-a-copy", day + 1, first)
    archiveLongChat("long-b", day + 2, second)

    val read = store.archiveItem(tenant, "long-a")
    assertEquals(first, read?.get("body"))
    assertEquals(first, store.archiveItem(tenant, "long-a-copy")?.get("body"))
    assertEquals(repeatKey("long-a"), repeatKey("long-a-copy"))
    assertFalse(repeatKey("long-a") == repeatKey("long-b"))
  }

  @Test
  fun `key failure never blocks saving a capture`() {
    val envelope = JSONObject()
      .put("id", "broken-content")
      .put("source", JSONObject().put("kind", "notification").put("applicationId", "com.example.chat"))
    store.archiveCapture(
      tenant,
      "broken-content",
      "notification",
      day,
      envelope.toString(),
      "{\"body\":\"unterminated\""
    )

    assertNull(repeatKey("broken-content"))
    val count = store.readableDatabase.rawQuery(
      "SELECT COUNT(*) FROM capture_archive WHERE tenant_id=? AND envelope_id=?",
      arrayOf(tenant, "broken-content")
    ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }
    assertEquals(1, count)
  }

  @Test
  fun `only complete rows get a repeat key`() {
    archive("complete", day, sender = "Ada")
    store.retainContent(
      tenant,
      "content-only",
      day + 1,
      """{"body":"Shared body","sender":"Ada"}"""
    )
    store.recordDerivedOnlyArchiveEntry(tenant, "derived-only", "notification", day + 2)

    assertNotNull(repeatKey("complete"))
    assertNull(repeatKey("content-only"))
    assertNull(repeatKey("derived-only"))
  }

  @Test
  fun `backfill writes only repeat_key, pages by cursor and skips unreadable rows`() {
    archive("old-1", day + 3, sender = "Ada")
    archive("bad", day + 2, sender = "Ada")
    archive("old-2", day + 1, sender = "Ada")
    // Simulate legacy rows and one corrupt complete row.
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET repeat_key = NULL WHERE tenant_id = ?",
      arrayOf(tenant)
    )
    store.writableDatabase.execSQL(
      "UPDATE capture_archive SET envelope_ciphertext = ?, content_ciphertext = ? " +
        "WHERE tenant_id = ? AND envelope_id = ?",
      arrayOf(byteArrayOf(1, 2, 3), byteArrayOf(1, 2, 3), tenant, "bad")
    )
    val before = store.readableDatabase.rawQuery(
      "SELECT envelope_ciphertext, content_ciphertext, completeness, source_kind, captured_at " +
        "FROM capture_archive WHERE tenant_id = ? AND envelope_id = ?",
      arrayOf(tenant, "old-1")
    ).use { cursor ->
      cursor.moveToFirst()
      Triple(
        cursor.getBlob(0).toList(),
        cursor.getBlob(1).toList(),
        "${cursor.getString(2)}:${cursor.getString(3)}:${cursor.getLong(4)}"
      )
    }

    val first = store.backfillRepeatKeys(null, null, null, 1)
    assertEquals(1, first["processed"])
    assertEquals(1, first["updated"])
    assertEquals(true, first["hasMore"])
    val cursorAt = first["nextBeforeCapturedAt"] as Long
    val cursorProfile = first["nextBeforeProfileId"] as String
    val cursorId = first["nextBeforeId"] as String
    val second = store.backfillRepeatKeys(cursorAt, cursorProfile, cursorId, 1)
    assertEquals(1, second["processed"])
    assertEquals(0, second["updated"])
    assertEquals(true, second["hasMore"])
    val third = store.backfillRepeatKeys(
      second["nextBeforeCapturedAt"] as Long,
      second["nextBeforeProfileId"] as String,
      second["nextBeforeId"] as String,
      1
    )
    assertEquals(1, third["processed"])
    assertEquals(1, third["updated"])
    assertEquals(false, third["hasMore"])

    assertNotNull(repeatKey("old-1"))
    assertEquals(repeatKey("old-1"), repeatKey("old-2"))
    assertNull(repeatKey("bad"))
    val after = store.readableDatabase.rawQuery(
      "SELECT envelope_ciphertext, content_ciphertext, completeness, source_kind, captured_at " +
        "FROM capture_archive WHERE tenant_id = ? AND envelope_id = ?",
      arrayOf(tenant, "old-1")
    ).use { cursor ->
      cursor.moveToFirst()
      Triple(
        cursor.getBlob(0).toList(),
        cursor.getBlob(1).toList(),
        "${cursor.getString(2)}:${cursor.getString(3)}:${cursor.getLong(4)}"
      )
    }
    assertEquals(before, after)
  }

  @Test
  fun `group metadata returns copies inside the window with quiet state`() {
    archive("copy-1", day + 2_000, body = "On my way", sender = "Linus", conversationTitle = "Weekend Trip")
    archive("copy-2", day + 1_000, body = "On my way", sender = "Grace Hopper", conversationTitle = "Weekend Trip")
    archive("other-day", day + 86_400_000L, body = "On my way", sender = "Linus", conversationTitle = "Weekend Trip")
    archive("other-key", day + 3_000, body = "Different", sender = "Linus", conversationTitle = "Weekend Trip")
    val key = repeatKey("copy-1")!!
    store.recordSilenceOutcome(
      tenant,
      "copy-1",
      "com.example.chatapp",
      "rule",
      "dismissed",
      day
    )

    val result = store.archiveInboxGroupMetadata(listOf(key), day, day + 86_400_000L)
    val items = result["items"] as List<*>
    assertEquals(2, items.size)
    val rows = items.map { it as Map<*, *> }
    assertEquals(listOf("copy-1", "copy-2"), rows.map { it["id"] })
    assertEquals(true, rows[0]["quiet"])
    assertEquals(false, rows[1]["quiet"])
    assertEquals(key, rows[0]["repeatKey"])
  }

  @Test
  fun `archive read strips message counts and ignores the own sender fallback`() {
    archive(
      "group-count",
      day,
      conversationTitle = "Weekend Trip (3 messages)",
      sender = "Linus",
      subject = "Weekend Trip (3 messages)",
      body = "Bringing snacks"
    )
    archive(
      "only-count",
      day + 1,
      conversationTitle = "(3 messages)",
      sender = "Grace Hopper",
      subject = "Grace Hopper",
      body = "Bringing snacks"
    )
    archive(
      "own-reply",
      day + 2,
      sender = "You",
      subject = "Ada Lovelace",
      body = "On my way"
    )
    archive(
      "people",
      day + 3,
      conversationTitle = "Weekend Trip (3 people)",
      sender = "Linus",
      subject = "Weekend Trip (3 people)",
      body = "Bringing snacks"
    )

    val group = store.archiveItem(tenant, "group-count")!!
    assertEquals("Weekend Trip", group["conversationTitle"])
    assertEquals("Weekend Trip", group["subject"])
    assertEquals("Linus", group["sender"])

    val onlyCount = store.archiveItem(tenant, "only-count")!!
    assertNull(onlyCount["conversationTitle"])
    assertEquals("Grace Hopper", onlyCount["sender"])

    val own = store.archiveItem(tenant, "own-reply")!!
    assertNull(own["sender"])
    assertEquals("Ada Lovelace", own["subject"])

    val people = store.archiveItem(tenant, "people")!!
    assertEquals("Weekend Trip (3 people)", people["conversationTitle"])
  }
}
