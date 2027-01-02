package com.redsteadz.relaydeviceingress

import android.content.Context
import android.os.Bundle
import android.util.Log
import androidx.work.Configuration
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.Executors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ImmediateDeliveryTest {
  private val context: Context
    get() = RuntimeEnvironment.getApplication()

  private fun setLocalOnly(value: Boolean?) {
    val metaData = Bundle()
    if (value != null) metaData.putBoolean(ImmediateDelivery.LOCAL_ONLY_META_DATA, value)
    context.applicationInfo.metaData = metaData
  }

  private fun setLocalOnlyString(value: String) {
    val metaData = Bundle()
    metaData.putString(ImmediateDelivery.LOCAL_ONLY_META_DATA, value)
    context.applicationInfo.metaData = metaData
  }

  @Test
  fun `local only mark is read from manifest meta-data and absent means hosted`() {
    context.applicationInfo.metaData = null
    assertFalse(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnly(false)
    assertFalse(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnly(true)
    assertTrue(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnlyString("true")
    assertTrue(ImmediateDelivery.isLocalOnlyBuild(context))

    setLocalOnlyString("false")
    assertFalse(ImmediateDelivery.isLocalOnlyBuild(context))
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

  private fun initializeWorkManager(context: Context): WorkManager {
    if (!WorkManager.isInitialized()) {
      val configuration =
        Configuration.Builder()
          .setMinimumLoggingLevel(Log.VERBOSE)
          .setExecutor(Executors.newSingleThreadExecutor())
          .setTaskExecutor(Executors.newSingleThreadExecutor())
          .build()
      WorkManager.initialize(context, configuration)
    }
    return WorkManager.getInstance(context)
  }

  private fun activeWork(workManager: WorkManager): List<WorkInfo> =
    workManager
      .getWorkInfosForUniqueWork(ImmediateDelivery.WORK_NAME)
      .get()
      .filter { it.state != WorkInfo.State.CANCELLED }

  class NoopWorker(appContext: Context, params: WorkerParameters) : Worker(appContext, params) {
    override fun doWork(): Result = Result.success()
  }

  @Test
  fun `local request drops the network constraint and skips while one is waiting and hosted keeps connected`() {
    val app = context
    val workManager = initializeWorkManager(app)
    workManager.cancelAllWork().result.get()

    setLocalOnly(true)
    ImmediateDelivery.request(app, NoopWorker::class.java)
    val local = activeWork(workManager)
    assertEquals(1, local.size)
    assertEquals(NetworkType.NOT_REQUIRED, local.single().constraints.requiredNetworkType)

    // A second local arrival while the first request is waiting is skipped.
    ImmediateDelivery.request(app, NoopWorker::class.java)
    assertEquals(1, activeWork(workManager).size)

    workManager.cancelAllWork().result.get()
    setLocalOnly(false)
    ImmediateDelivery.request(app, NoopWorker::class.java)
    val hosted = activeWork(workManager)
    assertEquals(1, hosted.size)
    assertEquals(NetworkType.CONNECTED, hosted.single().constraints.requiredNetworkType)

    // Hosted keeps its existing KEEP coalescing too.
    ImmediateDelivery.request(app, NoopWorker::class.java)
    assertEquals(1, activeWork(workManager).size)
  }
}
