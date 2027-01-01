package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Process
import android.provider.Settings
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * ADR-0027: updating to all-apps-on turns every app on while a deliberate pause stays paused, and
 * a phone that never configured capture is not paused once Android grants listener access.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NotificationCaptureUpgradeTest {
  private val tenant = "75000000-0000-4000-8000-000000000005"
  private val fixturePackage = "com.example.syntheticchat"
  private val previouslyAllowed = "com.example.syntheticbank"
  private lateinit var context: Context

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    context.getSharedPreferences("relay-notification-capture", Context.MODE_PRIVATE)
      .edit().clear().commit()
    CaptureQueueStore(context).use { store ->
      store.writableDatabase.execSQL("DROP TRIGGER IF EXISTS reject_archive_insert")
      store.writableDatabase.execSQL("DROP TRIGGER IF EXISTS corrupt_archive_content")
      store.clearTenant(tenant)
    }
    Settings.Secure.putString(
      context.contentResolver,
      "enabled_notification_listeners",
      ComponentName(context, RelayNotificationListenerService::class.java).flattenToString()
    )
  }

  private fun seedLegacyPreferences(allowed: Set<String>, paused: Boolean) {
    val prefs = context.getSharedPreferences("relay-notification-capture", Context.MODE_PRIVATE)
    check(
      prefs.edit()
        .putString("tenant_id", tenant)
        .putStringSet("allowed_packages", allowed)
        .putBoolean("paused", paused)
        .commit()
    )
  }

  private fun postedNotification(
    packageName: String = fixturePackage,
    notification: Notification = ordinaryNotification()
  ): StatusBarNotification {
    val now = System.currentTimeMillis()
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

  private fun ordinaryNotification(): Notification =
    NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic title")
      .setContentText("Synthetic body")
      .build()

  @Test
  fun `updating from an allowlist turns every app on and keeps the same tenant`() {
    seedLegacyPreferences(setOf(previouslyAllowed), paused = false)

    val configuration = NotificationCaptureSettings(context).read()

    assertEquals(tenant, configuration?.tenantId)
    assertEquals(emptySet<String>(), configuration?.disabledPackages)
    assertFalse(configuration?.paused == true)
    val prefs = context.getSharedPreferences("relay-notification-capture", Context.MODE_PRIVATE)
    assertEquals(
      "The old allowlist key is left in place for a rollback and ignored",
      setOf(previouslyAllowed),
      prefs.getStringSet("allowed_packages", emptySet())
    )
    val capturing = configuration!!.captures(tenant, fixturePackage, "com.redsteadz.relay")
    assertTrue("An app outside the old allowlist should now be captured", capturing)
  }

  @Test
  fun `a deliberate pause survives the upgrade`() {
    seedLegacyPreferences(setOf(previouslyAllowed), paused = true)

    val configuration = NotificationCaptureSettings(context).read()

    assertEquals(emptySet<String>(), configuration?.disabledPackages)
    assertEquals(true, configuration?.paused)
    assertFalse(
      configuration!!.captures(tenant, fixturePackage, "com.redsteadz.relay")
    )
  }

  @Test
  fun `a never-configured phone starts capturing once access is granted`() {
    assertNull(NotificationCaptureSettings(context).read())

    NotificationCaptureSettings(context).rememberTenant(tenant)
    val configuration = NotificationCaptureSettings(context).read()

    assertEquals(tenant, configuration?.tenantId)
    assertEquals(emptySet<String>(), configuration?.disabledPackages)
    assertEquals(false, configuration?.paused)

    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()
    service.onNotificationPosted(postedNotification())

    CaptureQueueStore(context).use { store ->
      assertEquals(1, store.archiveCount(tenant))
    }
  }

  @Test
  fun `a turned-off app stays uncaptured while every other app is captured`() {
    NotificationCaptureSettings(context).write(tenant, setOf(previouslyAllowed), false)
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    service.onNotificationPosted(postedNotification(previouslyAllowed))
    service.onNotificationPosted(postedNotification(fixturePackage))

    CaptureQueueStore(context).use { store ->
      assertEquals(1, store.archiveCount(tenant))
    }
  }

  @Test
  fun `ongoing, foreground-service, media, navigation and progress notifications are skipped`() {
    NotificationCaptureSettings(context).write(tenant, emptySet(), false)
    val service = Robolectric
      .buildService(RelayNotificationListenerService::class.java)
      .create()
      .get()

    val ongoing = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic download")
      .setContentText("Downloading")
      .setOngoing(true)
      .build()
    val foreground = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic service")
      .setContentText("Running")
      .build()
      .apply { flags = flags or Notification.FLAG_FOREGROUND_SERVICE }
    val media = Notification.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic track")
      .setContentText("Playing")
      .setStyle(Notification.MediaStyle())
      .build()
    val navigation = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic route")
      .setContentText("Turn left")
      .setCategory(Notification.CATEGORY_NAVIGATION)
      .build()
    val progress = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic upload")
      .setContentText("Uploading")
      .setProgress(100, 40, false)
      .build()
    val indeterminate = NotificationCompat.Builder(context, "synthetic")
      .setSmallIcon(android.R.drawable.ic_dialog_info)
      .setContentTitle("Synthetic sync")
      .setContentText("Syncing")
      .setProgress(0, 0, true)
      .build()

    val skipped = listOf(
      ongoing to NotificationCaptureDecision.ONGOING,
      foreground to NotificationCaptureDecision.FOREGROUND_SERVICE,
      media to NotificationCaptureDecision.MEDIA,
      navigation to NotificationCaptureDecision.NAVIGATION,
      progress to NotificationCaptureDecision.PROGRESS,
      indeterminate to NotificationCaptureDecision.PROGRESS
    )
    for ((index, entry) in skipped.withIndex()) {
      val (notification, expected) = entry
      assertEquals(
        expected,
        NotificationCapturePolicy.decide(
          fixturePackage,
          context.packageName,
          NotificationCapturePolicy.facts(notification),
          emptySet()
        )
      )
      val posted = postedNotification(notification = notification).let { base ->
        StatusBarNotification(
          base.packageName,
          base.packageName,
          100 + index,
          null,
          10001,
          1,
          0,
          base.notification,
          Process.myUserHandle(),
          base.postTime
        )
      }
      service.onNotificationPosted(posted)
    }

    CaptureQueueStore(context).use { store ->
      assertEquals(
        "Ongoing, media and progress notifications must not fill the archive",
        0,
        store.archiveCount(tenant)
      )
    }

    service.onNotificationPosted(
      postedNotification(notification = ordinaryNotification()).let { base ->
        StatusBarNotification(
          base.packageName,
          base.packageName,
          200,
          null,
          10001,
          1,
          0,
          base.notification,
          Process.myUserHandle(),
          base.postTime
        )
      }
    )
    CaptureQueueStore(context).use { store ->
      assertEquals(1, store.archiveCount(tenant))
    }
  }
}
