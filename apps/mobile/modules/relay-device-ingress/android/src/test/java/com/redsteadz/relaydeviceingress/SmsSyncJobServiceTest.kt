package com.redsteadz.relaydeviceingress

import android.Manifest
import android.app.job.JobParameters
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.ContextWrapper
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SmsSyncJobServiceTest {
  private val tenant = "78000000-0000-4000-8000-000000000008"
  private val sender = "+15551234567"
  private lateinit var context: Context
  private val events = LinkedBlockingQueue<String>()

  @Before
  fun setUp() {
    installFakeAndroidKeyStore()
    context = RuntimeEnvironment.getApplication()
    CaptureQueueStore(context).use {
      it.writableDatabase.execSQL("DROP TRIGGER IF EXISTS reject_archive_insert")
      it.clearTenant(tenant)
    }

    val packageManager = Shadows.shadowOf(context.packageManager)
    packageManager.getInternalMutablePackageInfo(context.packageName).requestedPermissions =
      arrayOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS)
    Shadows.shadowOf(context as ContextWrapper).grantPermissions(
      Manifest.permission.READ_SMS,
      Manifest.permission.RECEIVE_SMS
    )
    SmsCaptureSettings(context).write(tenant, setOf(sender), false)
    CaptureEventBridge.emit = { events.offer(it) }
    CaptureEventBridge.listening = true
  }

  @After
  fun tearDown() {
    CaptureEventBridge.emit = null
    CaptureEventBridge.listening = false
    SmsCaptureSettings(context).clear(tenant)
  }

  private fun installSmsInbox(vararg rows: Array<Any>) {
    val provider = object : ContentProvider() {
      override fun onCreate(): Boolean = true

      override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?
      ): Cursor {
        val columns = projection ?: arrayOf("_id", "address", "body", "date")
        val cursor = MatrixCursor(columns)
        val after = selectionArgs?.firstOrNull()?.toLongOrNull() ?: 0L
        rows.filter { (it[0] as Long) > after }.forEach { cursor.addRow(it) }
        return cursor
      }

      override fun getType(uri: Uri): String? = null

      override fun insert(uri: Uri, values: ContentValues?): Uri? = null

      override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

      override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?
      ): Int = 0
    }
    ShadowContentResolver.registerProviderInternal("sms", provider)
  }

  private fun jobParameters(): JobParameters =
    JobParameters::class.java.getDeclaredConstructor().apply { isAccessible = true }.newInstance()

  @Test
  fun `notifies a running app when the sync job captures a text`() {
    installSmsInbox(arrayOf(1L, sender, "Synthetic body", 1_800_000_000_000L))
    val service = Robolectric.buildService(RelaySmsSyncJobService::class.java).create().get()
    try {
      assertTrue(service.onStartJob(jobParameters()))

      assertEquals("sms", events.poll(5, TimeUnit.SECONDS))
      CaptureQueueStore(context).use { assertEquals(1, it.archiveCount(tenant)) }
    } finally {
      service.onDestroy()
    }
  }

  @Test
  fun `stays quiet when the sync job finds no new text`() {
    installSmsInbox()
    val service = Robolectric.buildService(RelaySmsSyncJobService::class.java).create().get()
    try {
      assertTrue(service.onStartJob(jobParameters()))
      val shadow = Shadows.shadowOf(service)
      val deadline = System.currentTimeMillis() + 5_000
      while (!shadow.isJobFinished && System.currentTimeMillis() < deadline) Thread.sleep(10)

      assertTrue(shadow.isJobFinished)
      assertNull(events.poll(100, TimeUnit.MILLISECONDS))
    } finally {
      service.onDestroy()
    }
  }
}
