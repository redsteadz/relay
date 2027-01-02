package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Process
import android.provider.Settings
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import org.json.JSONObject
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

/**
 * Capture identity uses the app's own group key, not Android's system override group key, so a
 * notification regrouped after capture keeps its identity and is not saved as a second row.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StableCaptureIdentityTest {
  private val tenant = "7a000000-0000-4000-8000-000000000002"
  private val appPackage = "com.example.syntheticchat"
  private val postedAt = 1_800_000_000_000L
  private lateinit var context: Context
  private lateinit var store: CaptureQueueStore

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
  }

  @After
  fun tearDown() {
    store.close()
  }

  private fun posted(
    keyId: Int = 1,
    time: Long = postedAt,
    title: String = "Synthetic title",
    body: String = "Synthetic body",
    group: String? = null,
    sortKey: String? = null,
    summary: Boolean = false,
    priority: Int? = null
  ): StatusBarNotification {
    val builder = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle(title)
      .setContentText(body)
    if (group != null) builder.setGroup(group)
    if (sortKey != null) builder.setSortKey(sortKey)
    if (summary) builder.setGroupSummary(true)
    if (priority != null) builder.setPriority(priority)
    val notification = builder.build()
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

  private fun setOverrideGroupKey(notification: StatusBarNotification, groupKey: String) {
    StatusBarNotification::class.java
      .getMethod("setOverrideGroupKey", String::class.java)
      .invoke(notification, groupKey)
  }

  @Test
  fun `override group key after capture does not duplicate on reconnect sweep`() {
    val old = posted(group = "chat")
    val service = listener()
    val shadow = Shadows.shadowOf(service)
    shadow.addActiveNotification(old)
    service.onListenerConnected()
    assertEquals(1, store.archiveCount(tenant))
    val envelopeId = NotificationEnvelopeFactory.envelopeId(old)

    setOverrideGroupKey(old, "synthetic-override-group")
    assertEquals(
      old.userId.toString() + "|" + appPackage + "|g:synthetic-override-group",
      old.groupKey
    )

    service.onListenerConnected()

    assertEquals(1, store.archiveCount(tenant))
    assertEquals(envelopeId, NotificationEnvelopeFactory.envelopeId(old))
  }

  @Test
  fun `override group key does not duplicate on unchanged live re-send`() {
    val old = posted(group = "chat")
    val service = listener()
    Shadows.shadowOf(service).addActiveNotification(old)
    service.onListenerConnected()
    assertEquals(1, store.archiveCount(tenant))

    setOverrideGroupKey(old, "synthetic-override-group")
    service.onNotificationPosted(old)

    assertEquals(1, store.archiveCount(tenant))
  }

  @Test
  fun `postedKey and postedEnvelopeIds still find a regrouped notification`() {
    val old = posted(group = "chat")
    val envelopeId = NotificationEnvelopeFactory.envelopeId(old)
    val service = listener()
    Shadows.shadowOf(service).addActiveNotification(old)
    service.onListenerConnected()
    setOverrideGroupKey(old, "synthetic-override-group")

    assertEquals(old.key, RelayNotificationListenerService.postedKey(envelopeId))
    assertEquals(setOf(envelopeId), RelayNotificationListenerService.postedEnvelopeIds())
  }

  @Test
  fun `a real edit with a later postTime after override is a new row`() {
    val old = posted(group = "chat")
    val service = listener()
    val shadow = Shadows.shadowOf(service)
    shadow.addActiveNotification(old)
    service.onListenerConnected()
    val oldId = NotificationEnvelopeFactory.envelopeId(old)
    setOverrideGroupKey(old, "synthetic-override-group")

    val edited = posted(
      keyId = 1,
      time = postedAt + 10_000,
      title = "Edited title",
      group = "chat"
    )
    val editedId = NotificationEnvelopeFactory.envelopeId(edited)
    shadow.addActiveNotification(edited)
    service.onNotificationPosted(edited)

    assertNotEquals(oldId, editedId)
    assertEquals(2, store.archiveCount(tenant))
    assertTrue(store.archivedCopyReadable(tenant, oldId))
    assertTrue(store.archivedCopyReadable(tenant, editedId))
  }

  @Test
  fun `create under override keeps the stable id and stores the app group key`() {
    val old = posted(group = "chat")
    val before = NotificationEnvelopeFactory.create(old, postedAt + 1_000)
    setOverrideGroupKey(old, "synthetic-override-group")

    val underOverride = NotificationEnvelopeFactory.create(old, postedAt + 2_000)

    assertEquals(before.envelopeId, underOverride.envelopeId)
    val appGroupKey = old.userId.toString() + "|" + appPackage + "|g:chat"
    assertEquals(appGroupKey, underOverride.groupKey)
    assertEquals(appGroupKey, JSONObject(underOverride.content).getString("groupKey"))
  }

  @Test
  fun `without override app group key matches Android group key for every grouping`() {
    val cases = listOf(
      "no group" to posted(keyId = 1, time = postedAt),
      "group" to posted(keyId = 2, time = postedAt + 1, group = "chat"),
      "sortKey only" to posted(keyId = 3, time = postedAt + 2, sortKey = "unread"),
      "group and sortKey" to posted(keyId = 4, time = postedAt + 3, group = "team", sortKey = "unread"),
      "group summary" to posted(keyId = 5, time = postedAt + 4, group = "summary", summary = true)
    )
    for ((label, notification) in cases) {
      assertEquals(label, notification.groupKey, NotificationEnvelopeFactory.appGroupKey(notification))
    }

    val service = listener()
    val shadow = Shadows.shadowOf(service)
    cases.forEach { (_, notification) -> shadow.addActiveNotification(notification) }
    service.onListenerConnected()
    assertEquals(cases.size, store.archiveCount(tenant))
    service.onListenerConnected()
    assertEquals(cases.size, store.archiveCount(tenant))
  }

  @Test
  fun `before API 26 a sort key only group key uses priority like Android`() {
    val notification = posted(sortKey = "unread", priority = Notification.PRIORITY_LOW)

    assertEquals(
      notification.userId.toString() + "|" + appPackage + "|p:" + Notification.PRIORITY_LOW,
      NotificationEnvelopeFactory.appGroupKey(notification, apiLevel = 24)
    )
    assertEquals(
      notification.userId.toString() + "|" + appPackage + "|p:" + Notification.PRIORITY_LOW,
      NotificationEnvelopeFactory.appGroupKey(notification, apiLevel = 25)
    )
    assertEquals(
      notification.groupKey,
      NotificationEnvelopeFactory.appGroupKey(notification, apiLevel = 26)
    )
  }
}
