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

  /*
   * Every app is on except the ones turned off (ADR-0027). The previous version stored the apps to
   * capture instead under `allowed_packages`. That key is left untouched and ignored: deleting it
   * would make going back to the previous version capture nothing, and a failed delete could throw
   * inside the listener. A pause stored beside it stays paused, because a pause was a choice the
   * person made; never having configured capture is not a pause and is represented by the absent
   * `paused` key defaulting to off.
   */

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

  /** Forgets which profile the capture settings belonged to, keeping turned-off apps and pause. */
  fun clear(tenantId: String) {
    if (preferences.getString(KEY_TENANT_ID, null) == tenantId) {
      forgetTenant()
    }
  }

  /**
   * Forgets the active profile regardless of which profile wrote it last, while keeping the apps a
   * person turned off, any pause, and the ids of notifications still on screen when they deleted
   * everything. Delete all data clears saved messages, not those choices.
   */
  fun clearAll() {
    forgetTenant()
  }

  /**
   * Envelope ids on screen when Delete all data ran.
   *
   * A later connect sweep skips them so notifications the person deleted do not come back. The ids
   * are only identifiers, never notification text, and each sweep drops the ones no longer posted.
   */
  fun readDeletedEnvelopeIds(): Set<String> =
    preferences.getStringSet(KEY_DELETED_ENVELOPE_IDS, emptySet()).orEmpty().toSet()

  fun writeDeletedEnvelopeIds(envelopeIds: Set<String>) {
    if (readDeletedEnvelopeIds() == envelopeIds) return
    val editor = preferences.edit()
    if (envelopeIds.isEmpty()) {
      editor.remove(KEY_DELETED_ENVELOPE_IDS)
    } else {
      editor.putStringSet(KEY_DELETED_ENVELOPE_IDS, envelopeIds)
    }
    check(editor.commit()) { "capture_settings_write_failed" }
  }

  private fun forgetTenant() {
    if (!preferences.contains(KEY_TENANT_ID)) return
    check(preferences.edit().remove(KEY_TENANT_ID).commit()) {
      "capture_settings_clear_failed"
    }
  }

  private companion object {
    const val PREFS_NAME = "relay-notification-capture"
    const val KEY_TENANT_ID = "tenant_id"
    const val KEY_DISABLED_PACKAGES = "disabled_packages"
    const val KEY_PAUSED = "paused"
    const val KEY_DELETED_ENVELOPE_IDS = "deleted_envelope_ids"
  }
}
