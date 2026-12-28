package com.redsteadz.relaydeviceingress

import android.content.Context
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Checks 1, 2 and 5 of `docs/operations/testing.md`, against the encrypted queue: a waiting capture
 * keeps reaching the reader until someone can see it.
 *
 * The queue loads in batches of 50 so a pass never decrypts the whole backlog at once; every
 * waiting row still reaches a pass across batches. Each expected failure reproduces an ADR-0024
 * loss listed in `docs/product/direction.md`: the seven-day queue expiry, and a capture that is
 * never read again after it fails to upload or decrypt.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class QueueReachabilityLossesTest {
  private val tenant = "74000000-0000-4000-8000-000000000004"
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
    "13000000-0000-4000-8000-${index.toString().padStart(12, '0')}"

  private fun envelopeJson(index: Int): String = """{"id":"${envelopeId(index)}"}"""

  private fun readyIds(now: Long): List<String> =
    store.ready(tenant, now, true).map { it["envelopeId"] as String }

  @Test
  fun `keeps a waiting capture after seven days without upload`() =
    expectKnownLoss("ADR-0024: waiting captures are deleted after 7 days") {
      val now = System.currentTimeMillis()
      val id = envelopeId(1)
      store.enqueue(tenant, id, "notification", now, envelopeJson(1))

      val afterEightDays = now + 8L * 24 * 60 * 60 * 1000
      val ready = readyIds(afterEightDays)

      assertEquals(
        "The waiting capture was deleted before it could be read",
        listOf(id),
        ready
      )
    }

  @Test
  fun `waiting captures load in batches of fifty and reach a pass after the first batch`() {
    val now = System.currentTimeMillis()
    for (index in 0 until 51) {
      store.enqueue(
        tenant,
        envelopeId(index),
        "notification",
        now + index,
        envelopeJson(index)
      )
    }

    val first = readyIds(now + 100)
    assertEquals(
      "A pass must load the queue in batches of 50, oldest first",
      (0 until 50).map(::envelopeId),
      first
    )
    for (id in first) store.acknowledge(tenant, id)

    val second = readyIds(now + 100)
    assertEquals(
      "The 51st waiting capture never reached the next pass",
      listOf(envelopeId(50)),
      second
    )
  }

  @Test
  fun `keeps a capture readable after eight failed uploads`() =
    expectKnownLoss("ADR-0024: a capture that fails 8 uploads is never read again") {
      val now = System.currentTimeMillis()
      val id = envelopeId(2)
      store.enqueue(tenant, id, "notification", now, envelopeJson(2))
      for (attempt in 1..8) {
        store.fail(tenant, id, attempt == 8)
      }

      assertEquals(
        "The capture was marked failed and never handed out again",
        listOf(id),
        readyIds(now + 1)
      )
    }

  @Test
  fun `reads a capture again after a decrypt failed once`() =
    expectKnownLoss("ADR-0024: one decrypt failure makes a capture unreadable forever") {
      val now = System.currentTimeMillis()
      val id = envelopeId(3)
      store.enqueue(tenant, id, "notification", now, envelopeJson(3))

      val originalCiphertext = store.readableDatabase.rawQuery(
        "SELECT ciphertext FROM capture_queue WHERE tenant_id=? AND envelope_id=?",
        arrayOf(tenant, id)
      ).use { cursor ->
        check(cursor.moveToFirst()) { "Seeded capture row is missing" }
        cursor.getBlob(0)
      }
      store.writableDatabase.execSQL(
        "UPDATE capture_queue SET ciphertext = ? WHERE tenant_id = ? AND envelope_id = ?",
        arrayOf(byteArrayOf(0, 1, 2, 3), tenant, id)
      )
      val failedPass = readyIds(now + 1)
      check(failedPass.isEmpty()) { "Corrupted ciphertext unexpectedly decrypted" }

      store.writableDatabase.execSQL(
        "UPDATE capture_queue SET ciphertext = ? WHERE tenant_id = ? AND envelope_id = ?",
        arrayOf(originalCiphertext, tenant, id)
      )
      val nextPass = readyIds(now + 1)

      assertEquals(
        "The capture was marked failed by one decrypt failure and never read again",
        listOf(id),
        nextPass
      )
    }
}
