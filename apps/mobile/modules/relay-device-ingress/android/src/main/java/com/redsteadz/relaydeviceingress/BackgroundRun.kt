package com.redsteadz.relaydeviceingress

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings

/**
 * Whether Android lets Relay run background work without battery limits, and the prompt that asks
 * the person to allow it.
 *
 * The answer is advisory (ADR-0029): capture and rule saving never read it, and refusing the prompt
 * leaves both working. A missing PowerManager or an unavailable settings screen comes back as data,
 * never an exception.
 */
internal object BackgroundRun {
  fun isIgnoringBatteryOptimizations(context: Context): Boolean {
    val powerManager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
    return powerManager.isIgnoringBatteryOptimizations(context.packageName)
  }

  /**
   * The per-app prompt first, because it names Relay and asks one question. The battery-optimization
   * list is the fallback for devices that do not expose the direct prompt.
   */
  fun promptIntents(packageName: String): List<Intent> =
    listOf(
      Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:$packageName")
      ),
      Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
    )

  /** Starts the first settings screen Android accepts; false when neither can open. */
  fun openPrompt(activity: Activity): Boolean =
    openPrompt(activity.packageName) { intent -> activity.startActivity(intent) }

  internal fun openPrompt(packageName: String, start: (Intent) -> Unit): Boolean {
    for (intent in promptIntents(packageName)) {
      try {
        start(intent)
        return true
      } catch (_: ActivityNotFoundException) {
        // Try the battery-optimization list next.
      } catch (_: SecurityException) {
        // An OEM that refuses the prompt must fall back rather than crash the settings screen.
      }
    }
    return false
  }
}
