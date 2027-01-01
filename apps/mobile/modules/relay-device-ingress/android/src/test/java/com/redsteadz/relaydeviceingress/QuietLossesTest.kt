package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.os.Process
import android.provider.Settings
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Check 3 of `docs/operations/testing.md`: a notification that could not be saved is never cleared.
 *
 * Two paths are covered: a failed archive write (trigger raises ABORT) must record no outcome and
 * leave the notification alone, while a full legacy upload queue no longer stops the save or the
 * quieting because the archive commit already succeeded.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class QuietLossesTest {
  private val tenant = "72000000-0000-4000-8000-000000000002"
  private val packageName = "com.example.syntheticchat"
  private lateinit var context: Context

  private val snapshotJson = """
    {
      "mode": "enforcing",
      "killSwitchEngaged": false,
      "revision": 1,
      "rules": [
        {
          "filterRuleId": "rule-synthetic",
          "action": "dismiss",
          "observing": false,
          "awaitsModel": false,
          "unscoped": false,
          "clauses": [
            {
              "tests": [
                {
                  "field": "source.applicationId",
                  "operator": "equals",
                  "values": ["$packageName"]
                }
              ]
            }
          ]
        }
      ]
    }
  """.trimIndent()

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    NotificationCaptureSettings(context).write(tenant, emptySet(), false)
    Settings.Secure.putString(
      context.contentResolver,
      "enabled_notification_listeners",
      ComponentName(context, RelayNotificationListenerService::class.java).flattenToString()
    )
    NotificationSilenceSettings(context).write(tenant, snapshotJson, 1L)
    CaptureQueueStore(context).use {
      it.writableDatabase.execSQL("DROP TRIGGER IF EXISTS reject_archive_insert")
      it.writableDatabase.execSQL("DROP TRIGGER IF EXISTS corrupt_archive_content")
      it.clearTenant(tenant)
    }
  }

  private fun postedNotification(now: Long): StatusBarNotification = postedNotification(now, handBuiltNotification())

  private fun handBuiltNotification(): Notification =
    Notification().apply {
      extras = Bundle().apply {
        putCharSequence(Notification.EXTRA_TITLE, "Synthetic title")
        putCharSequence(Notification.EXTRA_TEXT, "Synthetic body")
      }
    }

  private fun realBuilderNotification(ongoing: Boolean = false): Notification =
    NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic title")
      .setContentText("Synthetic body")
      .setOngoing(ongoing)
      .build()

  private fun postedNotification(now: Long, notification: Notification): StatusBarNotification =
    StatusBarNotification(
      packageName,
      packageName,
      1,
      null,
      10001,
      1,
      0,
      notification,
      Process.myUserHandle(),
      now
    )

  @Test
  fun `a quiet rule does not act when the archive write fails`() {
    // Simulate the archive commit failing, as on a full disk.
    CaptureQueueStore(context).use { store ->
      store.writableDatabase.execSQL(
        """
        CREATE TRIGGER reject_archive_insert BEFORE INSERT ON capture_archive
        BEGIN SELECT RAISE(ABORT, 'synthetic archive write failure'); END
        """.trimIndent()
      )
    }
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(System.currentTimeMillis()))

    CaptureQueueStore(context).use { store ->
      assertTrue(
        "A quiet rule acted on a notification Relay failed to archive",
        store.silenceOutcomes(tenant, 10).isEmpty()
      )
      assertEquals(0, store.archiveCount(tenant))
    }
  }

  @Test
  fun `a quiet rule does not act when the archived copy cannot be read back`() {
    CaptureQueueStore(context).use { store ->
      store.writableDatabase.execSQL(
        """
        CREATE TRIGGER corrupt_archive_content AFTER INSERT ON capture_archive
        BEGIN
          UPDATE capture_archive SET content_ciphertext = X'00010203'
          WHERE tenant_id = NEW.tenant_id AND envelope_id = NEW.envelope_id;
        END
        """.trimIndent()
      )
    }
    val now = System.currentTimeMillis()
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(now))

    CaptureQueueStore(context).use { store ->
      val id = NotificationEnvelopeFactory.create(postedNotification(now), now).envelopeId
      assertTrue(
        "A quiet rule acted on a notification whose archived copy is unreadable",
        store.silenceOutcomes(tenant, 10).isEmpty()
      )
      assertEquals(1, store.archiveCount(tenant))
      assertTrue("The unreadable row should stay in the archive", !store.archivedCopyReadable(tenant, id))
    }
  }

  @Test
  fun `an existing unreadable archive row does not let quiet clear the only good copy`() {
    val now = System.currentTimeMillis()
    val envelopeId = NotificationEnvelopeFactory.create(postedNotification(now), now).envelopeId
    CaptureQueueStore(context).use { store ->
      store.archiveCapture(
        tenant,
        envelopeId,
        "notification",
        now,
        """{"id":"$envelopeId","subject":"Synthetic title","body":"Synthetic body"}""",
        """{"subject":"Synthetic title","body":"Synthetic body"}"""
      )
      store.writableDatabase.execSQL(
        "UPDATE capture_archive SET content_ciphertext = ? WHERE tenant_id=? AND envelope_id=?",
        arrayOf(byteArrayOf(0, 1, 2, 3), tenant, envelopeId)
      )
      assertTrue(!store.archivedCopyReadable(tenant, envelopeId))
    }
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(now))

    CaptureQueueStore(context).use { store ->
      assertTrue(
        "A quiet rule cleared the live notification while the only archived row was unreadable",
        store.silenceOutcomes(tenant, 10).isEmpty()
      )
      assertTrue(
        "The existing unreadable row must stay in the archive",
        !store.archivedCopyReadable(tenant, envelopeId)
      )
    }
  }

  @Test
  fun `a failed save is recaptured once saving works without reconnecting the listener`() {
    val now = System.currentTimeMillis()
    CaptureQueueStore(context).use { store ->
      store.writableDatabase.execSQL(
        """
        CREATE TRIGGER reject_archive_insert BEFORE INSERT ON capture_archive
        BEGIN SELECT RAISE(ABORT, 'synthetic archive write failure'); END
        """.trimIndent()
      )
    }
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(now))
    CaptureQueueStore(context).use { store ->
      assertEquals(0, store.archiveCount(tenant))
      assertTrue(store.silenceOutcomes(tenant, 10).isEmpty())
      store.writableDatabase.execSQL("DROP TRIGGER reject_archive_insert")
    }

    RelayNotificationListenerService.retryPendingCaptures()

    CaptureQueueStore(context).use { store ->
      val id = NotificationEnvelopeFactory.create(postedNotification(now), now).envelopeId
      assertEquals(1, store.archiveCount(tenant))
      assertTrue(store.archivedCopyReadable(tenant, id))
      assertTrue(
        "The rule should finish once the recaptured notification is safely archived",
        store.silenceOutcomes(tenant, 10).isNotEmpty()
      )
    }
  }

  @Test
  fun `a quiet rule acts on a message built with the real notification builder`() {
    val notification = realBuilderNotification()
    assertFalse(NotificationEnvelopeFactory.isOngoingOrProgress(notification))
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(System.currentTimeMillis(), notification))

    CaptureQueueStore(context).use { store ->
      assertEquals(1, store.archiveCount(tenant))
      assertTrue(
        "A quiet rule should act on an ordinary message built by NotificationCompat",
        store.silenceOutcomes(tenant, 10).isNotEmpty()
      )
    }
  }

  @Test
  fun `an ongoing notification is skipped before capture and quieting`() {
    val notification = realBuilderNotification(ongoing = true)
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(System.currentTimeMillis(), notification))

    CaptureQueueStore(context).use { store ->
      assertEquals(0, store.archiveCount(tenant))
      assertTrue(
        "An ongoing notification must never be quieted",
        store.silenceOutcomes(tenant, 10).isEmpty()
      )
    }
  }

  @Test
  fun `a full legacy queue still archives and allows quieting`() {
    val now = System.currentTimeMillis()
    val store = CaptureQueueStore(context)
    try {
      for (index in 0 until 500) {
        val id = "11000000-0000-4000-8000-${index.toString().padStart(12, '0')}"
        store.enqueue(tenant, id, "notification", now, """{"id":"$id"}""")
      }
    } finally {
      store.close()
    }
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(now))

    CaptureQueueStore(context).use { store ->
      assertEquals(1, store.archiveCount(tenant))
      assertTrue(
        "The archived notification should still be quieted",
        store.silenceOutcomes(tenant, 10).isNotEmpty()
      )
    }
  }
}
