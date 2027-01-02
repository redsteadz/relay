package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Looper
import android.os.Process
import android.provider.Settings
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import java.time.Duration
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog

/**
 * Delete all data must keep deleted notifications deleted: the next connect sweep must not save
 * what is still sitting in the shade, while a new or edited notification is still captured.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DeleteKeepsDeletedTest {
  private val tenant = "7a000000-0000-4000-8000-000000000001"
  private val appPackage = "com.example.syntheticchat"
  private val postedAt = 1_800_000_000_000L
  private lateinit var context: Context
  private lateinit var store: CaptureQueueStore

  private class UnreadableShadeService : RelayNotificationListenerService() {
    override fun getActiveNotifications(): Array<StatusBarNotification> {
      throw SecurityException("synthetic unreadable shade")
    }
  }

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    context.getSharedPreferences("relay-notification-capture", Context.MODE_PRIVATE)
      .edit().clear().commit()
    store = CaptureQueueStore(context)
    store.writableDatabase.execSQL("DROP TRIGGER IF EXISTS reject_archive_insert")
    store.clearTenant(tenant)
    Settings.Secure.putString(
      context.contentResolver,
      "enabled_notification_listeners",
      ComponentName(context, RelayNotificationListenerService::class.java).flattenToString()
    )
    NotificationCaptureSettings(context).write(tenant, emptySet(), false)
    ShadowLog.clear()
  }

  @After
  fun tearDown() {
    store.close()
  }

  private fun posted(
    keyId: Int = 1,
    time: Long = postedAt,
    title: String = "Synthetic title",
    body: String = "Synthetic body"
  ): StatusBarNotification {
    val notification = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(title)
      .setContentText(body)
      .build()
    return StatusBarNotification(
      appPackage,
      appPackage,
      keyId,
      null,
      10001,
      1,
      0,
      notification,
      Process.myUserHandle(),
      time
    )
  }

  private fun listener(): RelayNotificationListenerService = Robolectric
    .buildService(RelayNotificationListenerService::class.java)
    .create()
    .get()

  private fun deleteAll() {
    synchronized(NotificationCaptureStateLock) {
      clearAllCaptureData(store, context)
    }
    // The app remembers the active profile again before the listener reconnects.
    NotificationCaptureSettings(context).rememberTenant(tenant)
  }

  private fun deletedMarkers(): Set<String> =
    NotificationCaptureSettings(context).readDeletedPostMarkers()

  private fun setOverrideGroupKey(notification: StatusBarNotification, groupKey: String) {
    StatusBarNotification::class.java
      .getMethod("setOverrideGroupKey", String::class.java)
      .invoke(notification, groupKey)
  }

  private fun unreadablePostTimeNotification(keyId: Int): StatusBarNotification {
    val notification = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic title")
      .setContentText("Synthetic body")
      .build()
    return object : StatusBarNotification(
      appPackage,
      appPackage,
      keyId,
      null,
      10001,
      1,
      0,
      notification,
      Process.myUserHandle(),
      postedAt
    ) {
      override fun getPostTime(): Long =
        throw IllegalStateException("synthetic unreadable post time")
    }
  }

  @Test
  fun `delete then reconnect saves nothing old`() {
    val old = posted()
    val service = listener()
    Shadows.shadowOf(service).addActiveNotification(old)
    service.onListenerConnected()
    assertEquals(1, store.archiveCount(tenant))

    deleteAll()
    val oldMarker = postingMarker(old)
    assertEquals(setOf(oldMarker), deletedMarkers())

    service.onListenerConnected()
    assertEquals(
      "A deleted notification still in the shade came back on reconnect",
      0,
      store.archiveCount(tenant)
    )
  }

  @Test
  fun `a new and an edited notification posted after delete are saved`() {
    val old = posted(keyId = 1, title = "Old title", body = "Old body")
    val oldId = NotificationEnvelopeFactory.envelopeId(old)
    val service = listener()
    Shadows.shadowOf(service).addActiveNotification(old)
    service.onListenerConnected()
    deleteAll()

    val fresh = posted(keyId = 2, time = postedAt + 10_000, title = "Fresh title")
    service.onNotificationPosted(fresh)
    val edited = posted(keyId = 1, time = postedAt + 11_000, title = "Edited title", body = "Old body")
    val editedId = NotificationEnvelopeFactory.envelopeId(edited)
    assertNotEquals("An edited notification should have a new identity", oldId, editedId)
    service.onNotificationPosted(edited)

    assertEquals(2, store.archiveCount(tenant))
    assertTrue(store.archivedCopyReadable(tenant, NotificationEnvelopeFactory.envelopeId(fresh)))
    assertTrue(store.archivedCopyReadable(tenant, editedId))
  }

  @Test
  fun `a new and an edited notification posted while unbound are saved`() {
    val old = posted(keyId = 1, title = "Old title", body = "Old body")
    val oldId = NotificationEnvelopeFactory.envelopeId(old)
    val service = listener()
    val shadow = Shadows.shadowOf(service)
    shadow.addActiveNotification(old)
    service.onListenerConnected()
    deleteAll()

    service.onListenerDisconnected()
    service.cancelNotification(old.key)
    val edited = posted(keyId = 1, time = postedAt + 21_000, title = "Edited title", body = "Old body")
    val fresh = posted(keyId = 3, time = postedAt + 20_000, title = "Fresh title")
    shadow.addActiveNotification(edited)
    shadow.addActiveNotification(fresh)

    service.onListenerConnected()

    val editedId = NotificationEnvelopeFactory.envelopeId(edited)
    assertNotEquals("The edited notification keeps a new identity", oldId, editedId)
    assertEquals(2, store.archiveCount(tenant))
    assertTrue(store.archivedCopyReadable(tenant, editedId))
    assertTrue(store.archivedCopyReadable(tenant, NotificationEnvelopeFactory.envelopeId(fresh)))
    assertEquals(emptySet<String>(), deletedMarkers())
  }

  @Test
  fun `deleted markers are pruned once their notifications are dismissed`() {
    val first = posted(keyId = 1)
    val second = posted(keyId = 2)
    val firstMarker = postingMarker(first)
    val secondMarker = postingMarker(second)
    val service = listener()
    val shadow = Shadows.shadowOf(service)
    shadow.addActiveNotification(first)
    shadow.addActiveNotification(second)
    service.onListenerConnected()
    assertEquals(2, store.archiveCount(tenant))

    deleteAll()
    assertEquals(setOf(firstMarker, secondMarker), deletedMarkers())

    service.cancelNotification(first.key)
    service.onListenerConnected()
    assertEquals(setOf(secondMarker), deletedMarkers())
    assertEquals(0, store.archiveCount(tenant))

    service.cancelNotification(second.key)
    service.onListenerConnected()
    assertEquals(emptySet<String>(), deletedMarkers())
    assertEquals(0, store.archiveCount(tenant))
  }

  @Test
  fun `unchanged re-send through live path after delete saves nothing`() {
    val old = posted()
    val service = listener()
    Shadows.shadowOf(service).addActiveNotification(old)
    service.onListenerConnected()
    assertEquals(1, store.archiveCount(tenant))

    deleteAll()
    service.onNotificationPosted(old)

    assertEquals(
      "An unchanged re-send after delete was saved through the live path",
      0,
      store.archiveCount(tenant)
    )
  }

  @Test
  fun `same posting with an override group key stays deleted in live and sweep`() {
    val old = posted()
    val oldMarker = postingMarker(old)
    val oldEnvelopeId = NotificationEnvelopeFactory.envelopeId(old)
    val service = listener()
    Shadows.shadowOf(service).addActiveNotification(old)
    service.onListenerConnected()
    deleteAll()

    setOverrideGroupKey(old, "synthetic-override-group")
    assertNotEquals(oldEnvelopeId, NotificationEnvelopeFactory.envelopeId(old))
    assertEquals(oldMarker, postingMarker(old))

    service.onNotificationPosted(old)
    assertEquals(0, store.archiveCount(tenant))
    service.onListenerConnected()
    assertEquals(0, store.archiveCount(tenant))
    assertEquals(setOf(oldMarker), deletedMarkers())
  }

  @Test
  fun `one unreadable notification does not lose other markers on delete`() {
    val good = posted(keyId = 1)
    val bad = unreadablePostTimeNotification(keyId = 2)
    val service = listener()
    val shadow = Shadows.shadowOf(service)
    shadow.addActiveNotification(good)
    shadow.addActiveNotification(bad)
    service.onListenerConnected()
    assertEquals(1, store.archiveCount(tenant))

    deleteAll()

    assertEquals(setOf(postingMarker(good)), deletedMarkers())
    service.onListenerConnected()
    assertEquals(0, store.archiveCount(tenant))
  }

  @Test
  fun `delete clears failed captures and their retry`() {
    store.writableDatabase.execSQL(
      """
      CREATE TRIGGER reject_archive_insert BEFORE INSERT ON capture_archive
      BEGIN SELECT RAISE(ABORT, 'synthetic archive write failure'); END
      """.trimIndent()
    )
    val service = listener()
    service.onNotificationPosted(posted(keyId = 4))
    assertEquals(0, store.archiveCount(tenant))

    deleteAll()
    store.writableDatabase.execSQL("DROP TRIGGER IF EXISTS reject_archive_insert")

    Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
    RelayNotificationListenerService.retryPendingCaptures()
    assertEquals(
      "A pending failed capture retried after delete and restored a deleted notification",
      0,
      store.archiveCount(tenant)
    )
  }

  @Test
  fun `unreadable shade still deletes and logs the missed markers`() {
    NotificationCaptureSettings(context).writeDeletedPostMarkers(setOf("previous-deleted"))
    val service = Robolectric
      .buildService(UnreadableShadeService::class.java)
      .create()
      .get()
    service.onListenerConnected()
    ShadowLog.clear()

    deleteAll()

    assertEquals(0, store.archiveCount(tenant))
    assertEquals(setOf("previous-deleted"), deletedMarkers())
    val logged = ShadowLog.getLogsForTag("RelayNotificationCapture")
    assertTrue(
      "Unreadable shade during delete was not logged: $logged",
      logged.any { it.msg.contains("delete all could not read active notifications") }
    )
  }
}
