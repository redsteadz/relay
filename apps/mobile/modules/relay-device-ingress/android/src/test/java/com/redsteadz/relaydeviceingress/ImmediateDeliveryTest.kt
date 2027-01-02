package com.redsteadz.relaydeviceingress

import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Looper
import android.util.Log
import androidx.work.Configuration
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ImmediateDeliveryTest {
  private lateinit var context: Context
  private lateinit var workManager: WorkManager

  @Before
  fun setUp() {
    context = RuntimeEnvironment.getApplication()
    val configuration =
      Configuration.Builder()
        .setMinimumLoggingLevel(Log.VERBOSE)
        .setExecutor(Executors.newSingleThreadExecutor())
        .setTaskExecutor(Executors.newSingleThreadExecutor())
        .build()
    WorkManagerTestInitHelper.initializeTestWorkManager(
      context,
      configuration,
      WorkManagerTestInitHelper.ExecutorsMode.PRESERVE_EXECUTORS,
    )
    workManager = WorkManager.getInstance(context)
  }

  /**
   * Writes the manifest meta-data on the package manager, not on `context.applicationInfo`. Android
   * starts the listener process with a null metaData on that object and only exposes it through
   * `getApplicationInfo(packageName, GET_META_DATA)`.
   */
  private fun setLocalOnlyViaPackageManager(value: Any?) {
    val shadow = Shadows.shadowOf(context.packageManager)
    val packageInfo = shadow.getInternalMutablePackageInfo(context.packageName)
    val appInfo = ApplicationInfo(packageInfo.applicationInfo)
    appInfo.packageName = context.packageName
    appInfo.metaData =
      when (value) {
        null -> null
        is Boolean -> Bundle().apply { putBoolean(ImmediateDelivery.LOCAL_ONLY_META_DATA, value) }
        is String -> Bundle().apply { putString(ImmediateDelivery.LOCAL_ONLY_META_DATA, value) }
        else -> error("unsupported meta-data value")
      }
    packageInfo.applicationInfo = appInfo
  }

  private fun pumpUntil(timeoutMs: Long = 5_000, condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (!condition()) {
      Shadows.shadowOf(Looper.getMainLooper()).idle()
      if (System.currentTimeMillis() > deadline) throw AssertionError("Timed out pumping main looper")
      Thread.sleep(10)
    }
  }

  private fun pumpFor(durationMs: Long) {
    val deadline = System.currentTimeMillis() + durationMs
    while (System.currentTimeMillis() < deadline) {
      Shadows.shadowOf(Looper.getMainLooper()).idle()
      Thread.sleep(10)
    }
  }

  private fun allWork(): List<WorkInfo> =
    workManager.getWorkInfosForUniqueWork(ImmediateDelivery.WORK_NAME).get()

  private fun activeWork(): List<WorkInfo> = allWork().filter { !it.state.isFinished }

  class NoopWorker(appContext: Context, params: WorkerParameters) : Worker(appContext, params) {
    override fun doWork(): Result = Result.success()
  }

  class BlockingWorker(appContext: Context, params: WorkerParameters) :
    Worker(appContext, params) {
    override fun doWork(): Result {
      started.countDown()
      release.await(5, TimeUnit.SECONDS)
      return Result.success()
    }

    override fun onStopped() {
      stopped.countDown()
      super.onStopped()
    }

    companion object {
      @Volatile var started = java.util.concurrent.CountDownLatch(1)
      @Volatile var release = java.util.concurrent.CountDownLatch(1)
      @Volatile var stopped = java.util.concurrent.CountDownLatch(1)

      fun reset() {
        started = java.util.concurrent.CountDownLatch(1)
        release = java.util.concurrent.CountDownLatch(1)
        stopped = java.util.concurrent.CountDownLatch(1)
      }
    }
  }

  @Test
  fun `local only mark is read through package manager with context applicationInfo metaData null`() {
    context.applicationInfo.metaData = null
    setLocalOnlyViaPackageManager(null)
    assertNull(context.applicationInfo.metaData)
    assertFalse(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnlyViaPackageManager(true)
    assertNull(context.applicationInfo.metaData)
    assertTrue(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnlyViaPackageManager("true")
    assertNull(context.applicationInfo.metaData)
    assertTrue(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnlyViaPackageManager(false)
    assertNull(context.applicationInfo.metaData)
    assertFalse(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnlyViaPackageManager("false")
    assertNull(context.applicationInfo.metaData)
    assertFalse(ImmediateDelivery.isLocalOnlyBuild(context))
  }

  @Test
  fun `package manager lookup failure is hosted and still enqueues`() {
    val missingPackage =
      object : ContextWrapper(context) {
        override fun getPackageName(): String = "com.example.missing"
      }
    assertFalse(ImmediateDelivery.isLocalOnlyBuild(missingPackage))

    ImmediateDelivery.request(missingPackage, NoopWorker::class.java)
    val enqueued = activeWork()
    assertEquals(1, enqueued.size)
    assertEquals(WorkInfo.State.ENQUEUED, enqueued.single().state)
    assertEquals(NetworkType.CONNECTED, enqueued.single().constraints.requiredNetworkType)
  }

  @Test
  fun `waiting states skip a local request while running alone still appends`() {
    assertTrue(ImmediateDelivery.hasWaitingRequest(listOf(WorkInfo.State.ENQUEUED)))
    assertTrue(ImmediateDelivery.hasWaitingRequest(listOf(WorkInfo.State.BLOCKED)))
    assertTrue(
      ImmediateDelivery.hasWaitingRequest(listOf(WorkInfo.State.RUNNING, WorkInfo.State.ENQUEUED))
    )
    assertFalse(ImmediateDelivery.hasWaitingRequest(listOf(WorkInfo.State.RUNNING)))
    assertFalse(ImmediateDelivery.hasWaitingRequest(listOf(WorkInfo.State.SUCCEEDED)))
    assertFalse(ImmediateDelivery.hasWaitingRequest(listOf(WorkInfo.State.FAILED)))
    assertFalse(ImmediateDelivery.hasWaitingRequest(listOf(WorkInfo.State.CANCELLED)))
  }

  @Test
  fun `local request runs one worker blocks a second and skips a third`() {
    BlockingWorker.reset()
    setLocalOnlyViaPackageManager(true)
    try {
      ImmediateDelivery.request(context, BlockingWorker::class.java)
      pumpUntil { BlockingWorker.started.count == 0L }
      val first = activeWork()
      assertEquals(1, first.size)
      assertEquals(WorkInfo.State.RUNNING, first.single().state)
      assertEquals(NetworkType.NOT_REQUIRED, first.single().constraints.requiredNetworkType)

      ImmediateDelivery.request(context, BlockingWorker::class.java)
      pumpUntil { activeWork().any { it.state == WorkInfo.State.BLOCKED } }
      val two = activeWork()
      assertEquals(2, two.size)
      assertEquals(1, two.count { it.state == WorkInfo.State.RUNNING })
      assertEquals(1, two.count { it.state == WorkInfo.State.BLOCKED })

      // A third arrival while one is already waiting is skipped.
      ImmediateDelivery.request(context, BlockingWorker::class.java)
      pumpFor(150)
      assertEquals(2, activeWork().size)
      assertFalse("third request must not cancel the running worker", BlockingWorker.stopped.count == 0L)
    } finally {
      BlockingWorker.release.countDown()
      pumpUntil { allWork().all { it.state.isFinished } }
    }
  }

  @Test
  fun `hosted request keeps the network constraint and drops a request while running`() {
    BlockingWorker.reset()
    setLocalOnlyViaPackageManager(null)
    try {
      ImmediateDelivery.request(context, BlockingWorker::class.java)
      val enqueued = activeWork()
      assertEquals(1, enqueued.size)
      assertEquals(WorkInfo.State.ENQUEUED, enqueued.single().state)
      assertEquals(NetworkType.CONNECTED, enqueued.single().constraints.requiredNetworkType)

      WorkManagerTestInitHelper.getTestDriver(context)!!.setAllConstraintsMet(enqueued.single().id)
      pumpUntil { BlockingWorker.started.count == 0L }
      assertEquals(WorkInfo.State.RUNNING, activeWork().single().state)

      ImmediateDelivery.request(context, BlockingWorker::class.java)
      pumpFor(150)
      assertEquals(1, activeWork().size)
    } finally {
      BlockingWorker.release.countDown()
      pumpUntil { allWork().all { it.state.isFinished } }
    }
  }
}
