package com.redsteadz.relaydeviceingress

import android.content.Context
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Checks 1 and 2 of `docs/operations/testing.md`, against the device's encrypted stores.
 *
 * These use Robolectric's real SQLite and a test AndroidKeyStore, so the retention and queue limits
 * themselves are exercised rather than modelled. Each expected failure names the ADR-0024 clause it
 * reproduces.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CaptureQueueLossesTest {
  private val tenant = "71000000-0000-4000-8000-000000000001"
  private lateinit var context: Context
  private lateinit var store: CaptureQueueStore

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    store = CaptureQueueStore(context)
    store.clearTenant(tenant)
  }

  @After
  fun tearDown() {
    store.close()
  }

  private fun envelopeId(index: Int): String =
    "10000000-0000-4000-8000-${index.toString().padStart(12, '0')}"

  private fun envelopeJson(index: Int): String = """{"id":"${envelopeId(index)}"}"""

  @Test
  fun `capture continues past 500 queued notifications with no network`() =
    expectKnownLoss(
      "ADR-0024: capture stops at 500 queued items",
      IllegalArgumentException::class.java
    ) {
      val now = System.currentTimeMillis()
      for (index in 0 until 500) {
        store.enqueue(tenant, envelopeId(index), "notification", now, envelopeJson(index))
      }

      store.enqueue(tenant, envelopeId(500), "notification", now, envelopeJson(500))

      assertEquals(501, store.count(tenant, "notification", now))
    }

  @Test
  fun `keeps a notification text after 31 days`() =
    expectKnownLoss("ADR-0024: message text is deleted after 30 days") {
      val now = System.currentTimeMillis()
      val capturedAt = now - (31L * 24 * 60 * 60 * 1000)
      val id = envelopeId(1)
      store.retainContent(tenant, id, capturedAt, """{"body":"kept"}""")

      assertEquals("""{"body":"kept"}""", store.readContent(tenant, listOf(id))[id])
    }

  @Test
  fun `keeps a notification text after the store restarts`() {
    val now = System.currentTimeMillis()
    val id = envelopeId(9)
    store.retainContent(tenant, id, now, """{"body":"after restart"}""")
    store.close()

    store = CaptureQueueStore(context)

    assertEquals("""{"body":"after restart"}""", store.readContent(tenant, listOf(id))[id])
  }

  @Test
  fun `keeps the first notification text after 2001 newer captures`() =
    expectKnownLoss("ADR-0024: message text is deleted after 2000 items") {
      val now = System.currentTimeMillis()
      val first = envelopeId(0)
      store.retainContent(tenant, first, now - 10_000, """{"body":"first"}""")
      for (index in 1..2000) {
        store.retainContent(tenant, envelopeId(index), now, """{"body":"newer-$index"}""")
      }

      assertEquals("""{"body":"first"}""", store.readContent(tenant, listOf(first))[first])
    }

  @Test
  fun `keeps a notification text that fails to decrypt`() =
    expectKnownLoss("ADR-0024: a read failure is a deletion") {
      val now = System.currentTimeMillis()
      val id = envelopeId(7)
      store.retainContent(tenant, id, now, """{"body":"unreadable"}""")
      store.writableDatabase.execSQL(
        "UPDATE capture_content SET ciphertext = ? WHERE tenant_id = ? AND envelope_id = ?",
        arrayOf(byteArrayOf(0, 1, 2, 3), tenant, id)
      )

      store.readContent(tenant, listOf(id))

      store.readableDatabase.rawQuery(
        "SELECT COUNT(*) FROM capture_content WHERE tenant_id = ? AND envelope_id = ?",
        arrayOf(tenant, id)
      ).use { cursor ->
        assertTrue(cursor.moveToFirst())
        assertEquals("The unreadable row was deleted", 1, cursor.getInt(0))
      }
    }
}
