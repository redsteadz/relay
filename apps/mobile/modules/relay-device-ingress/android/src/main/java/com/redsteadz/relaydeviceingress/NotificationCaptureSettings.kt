package com.redsteadz.relaydeviceingress

import android.content.Context
import android.content.ComponentName
import android.provider.Settings

internal data class NotificationCaptureConfiguration(
  val tenantId: String,
  val allowedPackages: Set<String>,
  val paused: Boolean
) {
  /**
   * Whether Relay is still capturing [packageName] for [tenantId].
   *
   * The capture list is also the per-application control for quieting: a notification Relay does
   * not capture is never quieted. Compared exactly as `NotificationCapturePolicy` compares a posted
   * notification, so the two paths cannot disagree about one application.
   */
  fun captures(tenantId: String, packageName: String): Boolean =
    this.tenantId == tenantId && !paused && packageName in allowedPackages
}

internal object NotificationCaptureStateLock {
  var latestPreparationGeneration = 0L
  var preparedTenantId: String? = null
}

internal class NotificationCaptureSettings(context: Context) {
  private val applicationContext = context.applicationContext
  private val preferences = applicationContext.getSharedPreferences("relay-notification-capture", Context.MODE_PRIVATE)

  fun listenerAccessGranted(): Boolean = Settings.Secure.getString(
    applicationContext.contentResolver,
    "enabled_notification_listeners"
  ).orEmpty().split(":").mapNotNull(ComponentName::unflattenFromString)
    .any { it.packageName == applicationContext.packageName }

  fun read(): NotificationCaptureConfiguration? {
    val tenantId = preferences.getString("tenant_id", null) ?: return null
    return NotificationCaptureConfiguration(
      tenantId,
      preferences.getStringSet("allowed_packages", emptySet()).orEmpty(),
      preferences.getBoolean("paused", true)
    )
  }

  fun write(tenantId: String, allowedPackages: Set<String>, paused: Boolean) {
    require(tenantId.isNotBlank()) { "tenant_required" }
    preferences.edit()
      .putString("tenant_id", tenantId)
      .putStringSet("allowed_packages", allowedPackages)
      .putBoolean("paused", paused)
      .commit()
  }

  fun clear(tenantId: String) {
    if (preferences.getString("tenant_id", null) == tenantId) {
      check(preferences.edit().clear().commit()) { "capture_settings_clear_failed" }
    }
  }

  /** Forgets capture preferences regardless of which profile wrote them last. */
  fun clearAll() {
    check(preferences.edit().clear().commit()) { "capture_settings_clear_failed" }
  }
}
