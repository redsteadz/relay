package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.os.Process
import android.provider.Settings
import android.service.notification.StatusBarNotification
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
 * The queue is filled to its 500-item limit so capture of the posted notification fails, and an
 * enforcing dismiss rule covers its application. A correct listener records nothing and acts on
 * nothing. Today it runs the quiet rule after the failed save, which is the ADR-0024 loss.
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

    val store = CaptureQueueStore(context)
    try {
      store.clearTenant(tenant)
      val now = System.currentTimeMillis()
      for (index in 0 until 500) {
        val id = "11000000-0000-4000-8000-${index.toString().padStart(12, '0')}"
        store.enqueue(tenant, id, "notification", now, """{"id":"$id"}""")
      }
    } finally {
      store.close()
    }
  }

  @Suppress("DEPRECATION")
  @Test
  fun `a quiet rule does not act when the notification could not be saved`() =
    expectKnownLoss("ADR-0024: a quiet rule can clear a notification Relay failed to save") {
      val now = System.currentTimeMillis()
      val notification = Notification().apply {
        extras = Bundle().apply {
          putCharSequence(Notification.EXTRA_TITLE, "Synthetic title")
          putCharSequence(Notification.EXTRA_TEXT, "Synthetic body")
        }
      }
      val statusBarNotification = StatusBarNotification(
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
      val service = Robolectric
        .buildService(RelayNotificationListenerService::class.java)
        .create()
        .get()

      service.onNotificationPosted(statusBarNotification)

      val store = CaptureQueueStore(context)
      try {
        val outcomes = store.silenceOutcomes(tenant, 10)
        assertTrue(
          "A quiet rule acted on a notification Relay failed to save: $outcomes",
          outcomes.isEmpty()
        )
      } finally {
        store.close()
      }
    }
}
