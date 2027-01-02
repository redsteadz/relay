package com.redsteadz.relaydeviceingress

import android.content.Context
import android.os.Looper
import android.util.Log
import androidx.work.Configuration
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.testing.WorkManagerTestInitHelper
import expo.modules.backgroundtask.BackgroundTaskScheduler
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/**
 * The patch in `patches/expo-background-task@57.0.21.patch` stops an immediate run from appending a
 * new delayed periodic worker when one is already waiting, and makes the startup checks look at the
 * whole chain rather than only its first entry.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackgroundTaskChainTest {
  private val workerName = "EXPO_BACKGROUND_WORKER"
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

  private suspend fun scheduleNext(context: Context): Boolean {
    val method =
      BackgroundTaskScheduler::class.java.getDeclaredMethod(
        "scheduleWorkerLocked",
        Context::class.java,
        String::class.java,
        java.lang.Boolean.TYPE,
        java.lang.Long.TYPE,
        Continuation::class.java,
      )
    method.isAccessible = true
    return suspendCoroutineUninterceptedOrReturn { continuation ->
      val result =
        method.invoke(
          BackgroundTaskScheduler,
          context,
          context.packageName,
          false,
          15L,
          continuation,
        )
      if (result === COROUTINE_SUSPENDED) COROUTINE_SUSPENDED else result as Boolean
    }
  }

  @Test
  fun `fifty wakes leave at most one waiting periodic worker`() = runBlocking {
    BackgroundTaskScheduler.registerTask(context, 15L)
    try {
      val initial = workManager.getWorkInfosForUniqueWork(workerName).get()
      assertEquals(1, initial.size)
      val initialId = initial.single().id
      repeat(50) {
        assertEquals(true, scheduleNext(context))
      }
      val after = workManager.getWorkInfosForUniqueWork(workerName).get()
      assertEquals(1, after.size)
      assertEquals(initialId, after.single().id)
      assertEquals(WorkInfo.State.ENQUEUED, after.single().state)
    } finally {
      BackgroundTaskScheduler.unregisterTask(context)
    }
  }

  class InstantWorker(appContext: Context, params: WorkerParameters) : Worker(appContext, params) {
    override fun doWork(): Result = Result.success()
  }

  class LatchWorker(appContext: Context, params: WorkerParameters) : Worker(appContext, params) {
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
      @Volatile var started = CountDownLatch(1)
      @Volatile var release = CountDownLatch(1)
      @Volatile var stopped = CountDownLatch(1)

      fun reset() {
        started = CountDownLatch(1)
        release = CountDownLatch(1)
        stopped = CountDownLatch(1)
      }
    }
  }

  @Test
  fun `cold start registerTask leaves a finished plus running chain alone`() = runBlocking {
    LatchWorker.reset()
    var registered = false
    try {
      val first = OneTimeWorkRequestBuilder<InstantWorker>().build()
      val second = OneTimeWorkRequestBuilder<LatchWorker>().build()
      workManager
        .beginUniqueWork(workerName, ExistingWorkPolicy.REPLACE, first)
        .then(second)
        .enqueue()
        .result
        .get()
      pumpUntil { LatchWorker.started.count == 0L }
      val before = workManager.getWorkInfosForUniqueWork(workerName).get()
      assertEquals(2, before.size)
      assertEquals(1, before.count { it.state == WorkInfo.State.SUCCEEDED })
      assertEquals(1, before.count { it.state == WorkInfo.State.RUNNING })
      val runningId = before.single { it.state == WorkInfo.State.RUNNING }.id

      // The 15-minute worker starting cold calls registerTask while its own work is RUNNING and a
      // previous run is already SUCCEEDED in the same chain.
      BackgroundTaskScheduler.registerTask(context, 15L)
      registered = true

      val after = workManager.getWorkInfosForUniqueWork(workerName).get()
      assertEquals(2, after.size)
      assertEquals(1, after.count { it.state == WorkInfo.State.SUCCEEDED })
      assertEquals(1, after.count { it.id == runningId && it.state == WorkInfo.State.RUNNING })
      pumpFor(200)
      assertFalse(
        "registerTask must not cancel the running worker",
        LatchWorker.stopped.count == 0L,
      )
    } finally {
      LatchWorker.release.countDown()
      pumpFor(200)
      if (registered) BackgroundTaskScheduler.unregisterTask(context)
    }
  }
}
