package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.os.Process
import android.provider.Settings
import android.service.notification.StatusBarNotification
import org.junit.Assert.assertEquals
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
    NotificationCaptureSettings(context).write(tenant, setOf(packageName), false)
    Settings.Secure.putString(
      context.contentResolver,
      "enabled_notification_listeners",
      ComponentName(context, RelayNotificationListenerService::class.java).flattenToString()
    )
    NotificationSilenceSettings(context).write(tenant, snapshotJson, 1L)
    CaptureQueueStore(context).use {
      it.writableDatabase.execSQL("DROP TRIGGER IF EXISTS reject_archive_insert")
      it.clearTenant(tenant)
    }
  }

  private fun postedNotification(now: Long): StatusBarNotification {
    val notification = Notification().apply {
      extras = Bundle().apply {
        putCharSequence(Notification.EXTRA_TITLE, "Synthetic title")
        putCharSequence(Notification.EXTRA_TEXT, "Synthetic body")
      }
    }
    return StatusBarNotification(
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
  }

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
