package com.redsteadz.relaydeviceingress

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Drawable
import android.provider.Settings
import android.provider.Telephony
import android.util.Base64
import java.io.ByteArrayOutputStream

internal object ApplicationIcons {
  private const val ICON_SIZE_PX = 96

  /**
   * Real launcher icons by package name as small PNG data URIs.
   *
   * Read on the device and returned only to the app's own JS memory; nothing is cached, logged or
   * sent anywhere. An uninstalled or unreadable package is omitted so the UI can draw its letter
   * fallback instead of a guessed symbol.
   */
  fun iconDataUris(context: Context, packageNames: List<String>): Map<String, String> {
    val packageManager = context.packageManager
    val result = linkedMapOf<String, String>()
    for (raw in packageNames) {
      val packageName = raw.trim()
      if (packageName.isEmpty() || result.containsKey(packageName)) continue
      val drawable = try {
        packageManager.getApplicationIcon(packageName)
      } catch (_: Exception) {
        null
      } ?: continue
      val dataUri = try {
        drawableToDataUri(drawable)
      } catch (_: Exception) {
        null
      } ?: continue
      result[packageName] = dataUri
    }
    return result
  }

  private fun drawableToDataUri(drawable: Drawable): String? {
    val bitmap = Bitmap.createBitmap(ICON_SIZE_PX, ICON_SIZE_PX, Bitmap.Config.ARGB_8888)
    try {
      val canvas = Canvas(bitmap)
      drawable.setBounds(0, 0, ICON_SIZE_PX, ICON_SIZE_PX)
      drawable.draw(canvas)
      val bytes = ByteArrayOutputStream()
      if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)) return null
      return "data:image/png;base64," +
        Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
    } finally {
      bitmap.recycle()
    }
  }

  /**
   * The phone's default SMS application, so Texts can use its real icon.
   *
   * Reads Android's canonical default SMS package first; some environments leave that null, so the
   * same underlying secure setting is the fallback rather than leaving Texts without its icon.
   */
  fun defaultSmsPackage(context: Context): String? {
    val fromTelephony = try {
      Telephony.Sms.getDefaultSmsPackage(context)?.takeIf { it.isNotBlank() }
    } catch (_: Exception) {
      null
    }
    if (fromTelephony != null) return fromTelephony
    return try {
      Settings.Secure.getString(context.contentResolver, "sms_default_application")
        ?.takeIf { it.isNotBlank() }
    } catch (_: Exception) {
      null
    }
  }
}
