package com.redsteadz.relaydeviceingress

import android.content.Context
import android.content.ComponentName
import android.provider.Settings

internal data class NotificationCaptureConfiguration(
  val tenantId: String,
  val disabledPackages: Set<String>,
  val paused: Boolean
) {
  /**
   * Whether Relay is still capturing [packageName] for [tenantId].
   *
   * The capture list is also the per-application control for quieting: a notification Relay does
   * not capture is never quieted. Compared exactly as `NotificationCapturePolicy` compares a posted
   * notification, so the two paths cannot disagree about one application.
   */
  fun captures(tenantId: String, packageName: String, relayPackage: String): Boolean =
    this.tenantId == tenantId &&
      !paused &&
      packageName != relayPackage &&
      packageName !in disabledPackages
}

internal object NotificationCaptureStateLock {
  var latestPreparationGeneration = 0L
  var preparedTenantId: String? = null
}

internal class NotificationCaptureSettings(context: Context) {
  private val applicationContext = context.applicationContext
  private val preferences = applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  init {
    migrateLegacyAllowlist()
  }

  /**
   * Every app is on except the ones turned off (ADR-0027). The previous version stored the apps to
   * capture instead, so an update drops that list and turns every app on. A pause stored beside it
   * stays paused, because a pause was a choice the person made; never having configured capture is
   * not a pause and is represented by the absent `paused` key defaulting to off.
   */
  private fun migrateLegacyAllowlist() {
    if (!preferences.contains(KEY_LEGACY_ALLOWED_PACKAGES)) return
    check(preferences.edit().remove(KEY_LEGACY_ALLOWED_PACKAGES).commit()) {
      "capture_settings_migration_failed"
    }
  }

  fun listenerAccessGranted(): Boolean = Settings.Secure.getString(
    applicationContext.contentResolver,
    "enabled_notification_listeners"
  ).orEmpty().split(":").mapNotNull(ComponentName::unflattenFromString)
    .any { it.packageName == applicationContext.packageName }

  fun read(): NotificationCaptureConfiguration? {
    val tenantId = preferences.getString(KEY_TENANT_ID, null) ?: return null
    return NotificationCaptureConfiguration(
      tenantId,
      preferences.getStringSet(KEY_DISABLED_PACKAGES, emptySet()).orEmpty(),
      preferences.getBoolean(KEY_PAUSED, false)
    )
  }

  /**
   * Records the active profile so capture can start without a separate settings write.
   *
   * With every app on by default, granting listener access is the only consent capture needs. The
   * listener runs with the app dead, so the tenant has to live in preferences rather than only in
   * the module's prepared state.
   */
  fun rememberTenant(tenantId: String) {
    require(tenantId.isNotBlank()) { "tenant_required" }
    if (preferences.getString(KEY_TENANT_ID, null) == tenantId) return
    check(preferences.edit().putString(KEY_TENANT_ID, tenantId).commit()) {
      "capture_settings_write_failed"
    }
  }

  fun write(tenantId: String, disabledPackages: Set<String>, paused: Boolean) {
    require(tenantId.isNotBlank()) { "tenant_required" }
    check(
      preferences.edit()
        .putString(KEY_TENANT_ID, tenantId)
        .putStringSet(KEY_DISABLED_PACKAGES, disabledPackages)
        .putBoolean(KEY_PAUSED, paused)
        .commit()
    ) { "capture_settings_write_failed" }
  }

  fun clear(tenantId: String) {
    if (preferences.getString(KEY_TENANT_ID, null) == tenantId) {
      check(preferences.edit().clear().commit()) { "capture_settings_clear_failed" }
    }
  }

  /** Forgets capture preferences regardless of which profile wrote them last. */
  fun clearAll() {
    check(preferences.edit().clear().commit()) { "capture_settings_clear_failed" }
  }

  private companion object {
    const val PREFS_NAME = "relay-notification-capture"
    const val KEY_TENANT_ID = "tenant_id"
    const val KEY_DISABLED_PACKAGES = "disabled_packages"
    const val KEY_PAUSED = "paused"
    const val KEY_LEGACY_ALLOWED_PACKAGES = "allowed_packages"
  }
}
