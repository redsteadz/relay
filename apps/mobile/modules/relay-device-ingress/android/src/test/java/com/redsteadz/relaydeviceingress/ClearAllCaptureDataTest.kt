package com.redsteadz.relaydeviceingress

import android.content.Context
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Delete all data must clear every profile on the phone, not only the one signed in now. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ClearAllCaptureDataTest {
  private val profileA = "79000000-0000-4000-8000-000000000021"
  private val profileB = "79000000-0000-4000-8000-000000000022"
  private val extraProfile = "79000000-0000-4000-8000-000000000023"
  private lateinit var context: Context
  private lateinit var store: CaptureQueueStore
  private val now = 1_800_000_000_000L

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    store = CaptureQueueStore(context)
    store.clearTenant(profileA)
    store.clearTenant(profileB)
    store.clearTenant(extraProfile)
  }

  @After
  fun tearDown() {
    store.close()
  }

  private fun seedProfile(profileId: String, id: String) {
    val envelope = """{"id":"$id","source":{"kind":"notification","applicationId":"com.example.syntheticchat"}}"""
    val content = """{"body":"Synthetic body $id","subject":"Synthetic $id"}"""
    store.archiveCapture(profileId, id, "notification", now, envelope, content)
    store.enqueue(profileId, id, "notification", now, envelope)
    store.retainContent(profileId, id, now, content)
    store.recordSilenceOutcome(
      profileId,
      id,
      "com.example.syntheticchat",
      "rule-synthetic",
      "dismissed",
      now
    )
    store.writableDatabase.execSQL(
      "INSERT INTO silence_outcome " +
        "(tenant_id, envelope_id, application_id, filter_rule_id, decision, decided_at, expires_at) " +
        "VALUES (?, ?, 'com.example.syntheticchat', 'rule-synthetic', 'awaiting-model', ?, ?)",
      arrayOf(profileId, id, now, now + 60_000)
    )
  }

  private fun count(table: String): Int =
    store.readableDatabase.rawQuery("SELECT COUNT(*) FROM $table", null).use { cursor ->
      cursor.moveToFirst()
      cursor.getInt(0)
    }

  @Test
  fun `clears every profile's capture rows and keys and returns the profiles wiped`() {
    seedProfile(profileA, "capture-a")
    seedProfile(profileB, "capture-b")
    assertTrue(FakeAndroidKeyStoreKeys.keys.isNotEmpty())

    val cleared = store.clearAll(setOf(extraProfile))

    assertEquals(setOf(profileA, profileB, extraProfile), cleared.toSet())
    for (table in listOf(
      "capture_archive",
      "capture_queue",
      "capture_content",
      "silence_outcome",
      "silence_outcome_history"
    )) {
      assertEquals("$table still holds rows after Delete all data", 0, count(table))
    }
    assertNull(store.archiveItem(profileA, "capture-a"))
    assertNull(store.archiveItem(profileB, "capture-b"))
    assertTrue(
      "capture keys survived: ${FakeAndroidKeyStoreKeys.keys.keys}",
      FakeAndroidKeyStoreKeys.keys.keys.none { it.startsWith("relay.capture.") },
    )
  }

  @Test
  fun `delete all keeps turned-off apps and the capture pause while forgetting the profile`() {
    val capture = NotificationCaptureSettings(context)
    capture.write(profileA, setOf("com.example.chat"), paused = true)
    capture.clearAll()
    assertNull(capture.read())

    capture.rememberTenant(profileA)
    val restored = capture.read()
    assertEquals(setOf("com.example.chat"), restored?.disabledPackages)
    assertEquals(true, restored?.paused)
    assertFalse(restored!!.captures(profileA, "com.example.chat", "com.redsteadz.relay"))
    assertFalse(restored.captures(profileA, "com.example.bank", "com.redsteadz.relay"))

    val sms = SmsCaptureSettings(context)
    sms.write(profileB, setOf("+15550100"), false)
    sms.clearAll()
    assertNull(sms.read())

    val silence = NotificationSilenceSettings(context)
    silence.write(profileA, """{"mode":"off","killSwitchEngaged":false,"revision":1,"rules":[]}""", 1L)
    silence.clearAll()
    assertNull(silence.tenantId())
  }

  @Test
  fun `clear per tenant keeps turned-off apps and pause too`() {
    val capture = NotificationCaptureSettings(context)
    capture.write(profileA, setOf("com.example.chat"), paused = true)
    capture.clear(profileA)
    assertNull(capture.read())

    capture.rememberTenant(profileA)
    val restored = capture.read()
    assertEquals(setOf("com.example.chat"), restored?.disabledPackages)
    assertEquals(true, restored?.paused)
  }
}
