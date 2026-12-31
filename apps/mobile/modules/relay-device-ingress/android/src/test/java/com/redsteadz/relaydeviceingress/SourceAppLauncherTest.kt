package com.redsteadz.relaydeviceingress

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.provider.Settings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SourceAppLauncherTest {
  private val context = RuntimeEnvironment.getApplication()

  private fun installLauncher(packageName: String) {
    val shadow = shadowOf(context.packageManager)
    shadow.addPackage(PackageInfo().apply { this.packageName = packageName })
    val component = ComponentName(packageName, "$packageName.MainActivity")
    shadow.addActivityIfNotPresent(component)
    val filter = IntentFilter(Intent.ACTION_MAIN)
    filter.addCategory(Intent.CATEGORY_LAUNCHER)
    shadow.addIntentFilterForActivity(component, filter)
  }

  @Test
  fun `opens the notification app that sent the message`() {
    installLauncher("com.example.syntheticchat")

    assertEquals(
      mapOf("status" to "available", "packageName" to "com.example.syntheticchat"),
      SourceAppLauncher.availability(context, "notification", "com.example.syntheticchat")
    )
    assertEquals(
      mapOf("status" to "opened", "packageName" to "com.example.syntheticchat"),
      SourceAppLauncher.open(context, "notification", "com.example.syntheticchat")
    )
    val started = shadowOf(context).nextStartedActivity
    assertEquals("com.example.syntheticchat", started?.component?.packageName)
  }

  @Test
  fun `reports a missing app as unavailable and starts nothing`() {
    assertEquals(
      mapOf("status" to "unavailable", "reason" to "missing-app"),
      SourceAppLauncher.availability(context, "notification", "com.example.missing")
    )
    assertEquals(
      mapOf("status" to "unavailable", "reason" to "missing-app"),
      SourceAppLauncher.open(context, "notification", "com.example.missing")
    )
    assertNull(shadowOf(context).nextStartedActivity)
  }

  @Test
  fun `reports an installed app with no launch screen as unavailable`() {
    shadowOf(context.packageManager).addPackage(
      PackageInfo().apply { packageName = "com.example.nolauncher" }
    )

    assertEquals(
      mapOf("status" to "unavailable", "reason" to "no-launch-screen"),
      SourceAppLauncher.availability(context, "notification", "com.example.nolauncher")
    )
    assertEquals(
      mapOf("status" to "unavailable", "reason" to "no-launch-screen"),
      SourceAppLauncher.open(context, "notification", "com.example.nolauncher")
    )
    assertNull(shadowOf(context).nextStartedActivity)
  }

  @Test
  fun `opens the default SMS app for texts`() {
    Settings.Secure.putString(
      context.contentResolver,
      "sms_default_application",
      "com.example.syntheticsms"
    )
    installLauncher("com.example.syntheticsms")

    assertEquals(
      mapOf("status" to "available", "packageName" to "com.example.syntheticsms"),
      SourceAppLauncher.availability(context, "sms", null)
    )
    assertEquals(
      mapOf("status" to "opened", "packageName" to "com.example.syntheticsms"),
      SourceAppLauncher.open(context, "sms", null)
    )
    assertEquals("com.example.syntheticsms", shadowOf(context).nextStartedActivity?.component?.packageName)
  }

  @Test
  fun `reports a missing default SMS app as unavailable`() {
    assertEquals(
      mapOf("status" to "unavailable", "reason" to "missing-app"),
      SourceAppLauncher.availability(context, "sms", null)
    )
    assertEquals(
      mapOf("status" to "unavailable", "reason" to "missing-app"),
      SourceAppLauncher.open(context, "sms", null)
    )
  }

  @Test
  fun `reports other source kinds as unsupported`() {
    assertEquals(
      mapOf("status" to "unavailable", "reason" to "unsupported-source"),
      SourceAppLauncher.availability(context, "gmail", "com.example.syntheticchat")
    )
    assertEquals(
      mapOf("status" to "unavailable", "reason" to "unsupported-source"),
      SourceAppLauncher.open(context, "unknown", null)
    )
  }

  @Test
  fun `reports a refused launch as launch failed`() {
    installLauncher("com.example.brokenlauncher")
    val refusing = object : ContextWrapper(context) {
      override fun startActivity(intent: Intent?) {
        throw ActivityNotFoundException("synthetic missing activity")
      }
    }

    assertEquals(
      mapOf("status" to "unavailable", "reason" to "launch-failed"),
      SourceAppLauncher.open(refusing, "notification", "com.example.brokenlauncher")
    )
  }

  @Test
  fun `lets a SecurityException from a refused launch reach the JS wrapper`() {
    installLauncher("com.example.blockedlauncher")
    val refusing = object : ContextWrapper(context) {
      override fun startActivity(intent: Intent?) {
        throw SecurityException("synthetic permission denied")
      }
    }

    assertThrows(SecurityException::class.java) {
      SourceAppLauncher.open(refusing, "notification", "com.example.blockedlauncher")
    }
  }
}
