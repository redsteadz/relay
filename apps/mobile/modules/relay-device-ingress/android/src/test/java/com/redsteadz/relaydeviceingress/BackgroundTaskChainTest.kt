package com.redsteadz.relaydeviceingress

import android.content.Context
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import expo.modules.backgroundtask.BackgroundTaskScheduler
import java.util.concurrent.Executors
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * The patch in `patches/expo-background-task@57.0.21.patch` stops an immediate run from appending a
 * new delayed periodic worker when one is already waiting. Without it every finished run appends
 * one more worker to the chain, so a burst leaves a backlog of delayed runs.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackgroundTaskChainTest {
  private val workerName = "EXPO_BACKGROUND_WORKER"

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
        method.invoke(BackgroundTaskScheduler, context, context.packageName, false, 15L, continuation)
      if (result === COROUTINE_SUSPENDED) COROUTINE_SUSPENDED else result as Boolean
    }
  }

  @Test
  fun `fifty wakes leave at most one waiting periodic worker`() = runBlocking {
    val context = RuntimeEnvironment.getApplication()
    if (!WorkManager.isInitialized()) {
      val configuration =
        Configuration.Builder()
          .setExecutor(Executors.newSingleThreadExecutor())
          .setTaskExecutor(Executors.newSingleThreadExecutor())
          .build()
      WorkManager.initialize(context, configuration)
    }
    val workManager = WorkManager.getInstance(context)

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
}
