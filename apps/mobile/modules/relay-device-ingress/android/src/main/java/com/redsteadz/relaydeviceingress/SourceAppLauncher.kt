package com.redsteadz.relaydeviceingress

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import java.util.Locale

/**
 * Opens the app that sent a message, or says clearly why it cannot.
 *
 * The result is data, not an exception: an uninstalled app or a package with no launcher activity
 * is an ordinary state for an archived message, and the message screen hides the button for it.
 * Nothing is logged with message content or identifiers here; the module only returns a reason.
 */
internal object SourceAppLauncher {
  const val REASON_UNSUPPORTED_SOURCE = "unsupported-source"
  const val REASON_MISSING_APP = "missing-app"
  const val REASON_NO_LAUNCH_SCREEN = "no-launch-screen"
  const val REASON_LAUNCH_FAILED = "launch-failed"

  private data class Resolution(val packageName: String?, val reason: String?)

  private fun resolve(context: Context, sourceKind: String, applicationId: String?): Resolution {
    val packageName = when (sourceKind.trim().lowercase(Locale.ROOT)) {
      "notification" -> applicationId?.trim().orEmpty()
      "sms" -> ApplicationIcons.defaultSmsPackage(context)?.trim().orEmpty()
      else -> return Resolution(null, REASON_UNSUPPORTED_SOURCE)
    }
    if (packageName.isEmpty()) return Resolution(null, REASON_MISSING_APP)

    val packageManager = context.packageManager
    val installed = try {
      packageManager.getPackageInfo(packageName, 0)
      true
    } catch (_: PackageManager.NameNotFoundException) {
      false
    } catch (_: RuntimeException) {
      false
    }
    if (!installed) return Resolution(null, REASON_MISSING_APP)

    val launchIntent = try {
      packageManager.getLaunchIntentForPackage(packageName)
    } catch (_: RuntimeException) {
      null
    }
    if (launchIntent == null) return Resolution(null, REASON_NO_LAUNCH_SCREEN)
    return Resolution(packageName, null)
  }

  /** Checks whether the source app can be opened without starting it, so the UI can hide the button. */
  fun availability(context: Context, sourceKind: String, applicationId: String?): Map<String, Any> {
    val resolution = resolve(context, sourceKind, applicationId)
    val packageName = resolution.packageName
    if (packageName != null) {
      return mapOf("status" to "available", "packageName" to packageName)
    }
    return mapOf(
      "status" to "unavailable",
      "reason" to (resolution.reason ?: REASON_MISSING_APP)
    )
  }

  /** Starts the source app's launcher screen and reports whether Android accepted the launch. */
  fun open(context: Context, sourceKind: String, applicationId: String?): Map<String, Any> {
    val resolution = resolve(context, sourceKind, applicationId)
    val packageName = resolution.packageName
    if (packageName == null) {
      return mapOf(
        "status" to "unavailable",
        "reason" to (resolution.reason ?: REASON_MISSING_APP)
      )
    }
    val launchIntent = try {
      context.packageManager.getLaunchIntentForPackage(packageName)
    } catch (_: RuntimeException) {
      null
    }
    if (launchIntent == null) {
      return mapOf("status" to "unavailable", "reason" to REASON_NO_LAUNCH_SCREEN)
    }
    if (context !is Activity) launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return try {
      context.startActivity(launchIntent)
      mapOf("status" to "opened", "packageName" to packageName)
    } catch (_: ActivityNotFoundException) {
      mapOf("status" to "unavailable", "reason" to REASON_LAUNCH_FAILED)
    } catch (_: RuntimeException) {
      mapOf("status" to "unavailable", "reason" to REASON_LAUNCH_FAILED)
    }
  }
}
