package com.redsteadz.relaydeviceingress

import android.content.pm.PackageInfo
import android.content.pm.ResolveInfo
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.provider.Settings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ApplicationIconsTest {
  @Test
  fun `returns a small png data uri and omits an uninstalled package`() {
    val context = RuntimeEnvironment.getApplication()
    val packageName = "com.example.syntheticicon"
    val shadowPackageManager = shadowOf(context.packageManager)
    shadowPackageManager.addPackage(PackageInfo().apply { this.packageName = packageName })
    shadowPackageManager.setApplicationIcon(packageName, ColorDrawable(Color.rgb(10, 20, 30)))

    val icons = ApplicationIcons.iconDataUris(
      context,
      listOf(packageName, "com.example.syntheticmissing", packageName)
    )

    assertEquals(setOf(packageName), icons.keys)
    assertTrue(icons.getValue(packageName).startsWith("data:image/png;base64,"))
    assertFalse(icons.containsKey("com.example.syntheticmissing"))
  }

  @Test
  fun `reads the phone's default sms package`() {
    val context = RuntimeEnvironment.getApplication()
    Settings.Secure.putString(
      context.contentResolver,
      "sms_default_application",
      "com.example.syntheticsms"
    )
    assertEquals("com.example.syntheticsms", ApplicationIcons.defaultSmsPackage(context))
  }
}
