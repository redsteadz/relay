package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Process
import android.provider.Settings
import android.service.notification.StatusBarNotification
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
 * Group summaries are archived like any other notification, never queued for upload, and hidden
 * from the listed page only when a child from the same group was captured.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class GroupSummaryCaptureTest {
  private val tenant = "77000000-0000-4000-8000-000000000007"
  private val packageName = "com.example.syntheticchat"
  private lateinit var context: Context

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    CaptureQueueStore(context).use {
      it.writableDatabase.execSQL("DROP TRIGGER IF EXISTS reject_archive_insert")
      it.clearTenant(tenant)
    }
    NotificationCaptureSettings(context).write(tenant, setOf(packageName), false)
    Settings.Secure.putString(
      context.contentResolver,
      "enabled_notification_listeners",
      ComponentName(context, RelayNotificationListenerService::class.java).flattenToString()
    )
  }

  private fun posted(
    title: String,
    text: String,
    now: Long,
    keyId: Int,
    group: String? = null,
    summary: Boolean = false,
  ): StatusBarNotification {
    val builder = Notification.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(title)
      .setContentText(text)
    if (group != null) builder.setGroup(group)
    if (summary) builder.setGroupSummary(true)
    val notification = builder.build()
    return StatusBarNotification(
      packageName,
      packageName,
      keyId,
      null,
      10001,
      1,
      0,
      notification,
      Process.myUserHandle(),
      now
    )
  }

  private fun pageIds(store: CaptureQueueStore): List<String> =
    (store.archivePage(tenant, null, null, 20)["items"] as List<*>).map {
      (it as Map<*, *>)["id"] as String
    }

  @Test
  fun `a summary with no captured child is archived without upload and listed`() {
    val service = Robolectric.buildService(RelayNotificationListenerService::class.java).create().get()
    val summary = posted("Group", "Summary only", 1_800_000_000_000L, 1, group = "chat", summary = true)
    val capture = NotificationEnvelopeFactory.create(summary, 1_800_000_001_000L)

    service.onNotificationPosted(summary)

    CaptureQueueStore(context).use { store ->
      assertEquals(1, store.archiveCount(tenant))
      assertEquals(0, store.count(tenant, "notification", 1_800_000_002_000L))
      assertTrue(store.archivedCopyReadable(tenant, capture.envelopeId))
      assertEquals(listOf(capture.envelopeId), pageIds(store))
      assertFalse(store.readContent(tenant, listOf(capture.envelopeId))[capture.envelopeId].isNullOrBlank())
    }
  }

  @Test
  fun `a summary is hidden from the listed page once its child is captured`() {
    val service = Robolectric.buildService(RelayNotificationListenerService::class.java).create().get()
    val now = 1_800_000_000_000L
    val summary = posted("Group", "Summary", now, 1, group = "chat", summary = true)
    val child = posted("Child", "Message", now + 10, 2, group = "chat", summary = false)
    val summaryId = NotificationEnvelopeFactory.create(summary, now).envelopeId
    val childId = NotificationEnvelopeFactory.create(child, now + 10).envelopeId

    service.onNotificationPosted(summary)
    CaptureQueueStore(context).use { store ->
      assertEquals(listOf(summaryId), pageIds(store))
    }
    service.onNotificationPosted(child)
    CaptureQueueStore(context).use { store ->
      assertEquals(2, store.archiveCount(tenant))
      assertEquals(listOf(childId), pageIds(store))
      // The summary is hidden from the list, not deleted.
      assertEquals(1, store.readContent(tenant, listOf(summaryId)).size)
    }
  }
}
