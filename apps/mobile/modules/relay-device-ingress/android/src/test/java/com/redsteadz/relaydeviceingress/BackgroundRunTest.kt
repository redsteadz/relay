package com.redsteadz.relaydeviceingress

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackgroundRunTest {
  private val context = RuntimeEnvironment.getApplication()

  @Test
  fun `reads Relay's real battery-optimization exemption state`() {
    val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    assertFalse(BackgroundRun.isIgnoringBatteryOptimizations(context))

    shadowOf(powerManager).setIgnoringBatteryOptimizations(context.packageName, true)

    assertTrue(BackgroundRun.isIgnoringBatteryOptimizations(context))
  }

  @Test
  fun `another package's exemption does not count as Relay's`() {
    val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    shadowOf(powerManager).setIgnoringBatteryOptimizations("com.example.syntheticother", true)

    assertFalse(BackgroundRun.isIgnoringBatteryOptimizations(context))
  }

  @Test
  fun `asks Android for the per-app prompt first, then the battery list`() {
    val intents = BackgroundRun.promptIntents("com.redsteadz.relay")

    assertEquals(2, intents.size)
    assertEquals(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, intents[0].action)
    assertEquals(Uri.parse("package:com.redsteadz.relay"), intents[0].data)
    assertEquals(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS, intents[1].action)
  }

  @Test
  fun `opens Android's allow prompt from an activity`() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()

    assertTrue(BackgroundRun.openPrompt(activity))
    assertEquals(
      Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
      shadowOf(activity).nextStartedActivity?.action
    )
  }

  @Test
  fun `falls back to the battery list when the prompt is unavailable`() {
    val started = mutableListOf<Intent>()
    val opened = BackgroundRun.openPrompt("com.redsteadz.relay") { intent ->
      if (intent.action == Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS) {
        throw ActivityNotFoundException("no prompt on this device")
      }
      started += intent
    }

    assertTrue(opened)
    assertEquals(
      listOf(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
      started.map { it.action }
    )
  }

  @Test
  fun `reports unavailable instead of throwing when no settings screen opens`() {
    val opened = BackgroundRun.openPrompt("com.redsteadz.relay") {
      throw ActivityNotFoundException("no battery settings")
    }

    assertFalse(opened)
  }
}
