package com.redsteadz.relaydeviceingress

import android.content.Context
import android.content.pm.PackageManager
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkInfo
import androidx.work.WorkManager

/**
 * Asks for a delivery or sorting pass now, rather than when the periodic one comes round.
 *
 * Capture was always immediate; delivery waited. With the app open an event tells the running
 * runtime to sync, and with the app closed there was nothing to tell -- so a capture sat in the
 * queue for up to fifteen minutes with the listener that took it still running beside it.
 *
 * This runs the **same worker** `expo-background-task` already registers, with no delay and
 * expedited priority. That matters: it is not a second headless path to keep in step with the first,
 * it is the existing one asked to run sooner. `BackgroundTaskWork` reads `appScopeKey` and hands off
 * to the task registry, which is where `runBackgroundCaptureSync` already lives.
 *
 * **A foreground service was considered and is not this.** A service keeps a process alive; it does
 * not start a JavaScript runtime, and delivery needs one. The permanent notification would have
 * bought nothing that this does not, and on Android 15 a `dataSync` service is capped at six hours
 * in twenty-four besides.
 *
 * What this does not beat is deep Doze. Expedited work is not exempt from it, so a phone that has
 * been stationary and dark for hours still batches to a maintenance window. Screen on or recently
 * used -- which is when a reader could notice -- it runs in seconds.
 *
 * **Local-only builds sort with this same request** (ADR-0028). The listener runs with no JavaScript
 * runtime, so it reads the build flag from manifest meta-data written by `app.config.ts`; a missing
 * entry is the hosted build. A local-only request drops the network constraint (deterministic rules
 * must sort in airplane mode and a model failure is handled in JS) and allows one running plus one
 * waiting request instead of dropping an arrival that lands during a pass.
 */
internal object ImmediateDelivery {
  /**
   * Its own unique name, kept away from `EXPO_BACKGROUND_WORKER`.
   *
   * Enqueuing under that name would either cancel the periodic chain or append behind its delay,
   * and both would make this slower than doing nothing.
   */
  internal const val WORK_NAME = "relay-immediate-capture-delivery"

  /** Manifest meta-data written by app.config.ts for local-only builds only. */
  internal const val LOCAL_ONLY_META_DATA = "com.redsteadz.relay.localOnly"

  /**
   * `expo-background-task`'s worker, resolved by name.
   *
   * It has no Gradle project of its own -- autolinking folds it into `:expo`, and depending on that
   * from here risks a cycle, since the app links this module into the same graph. So the class is
   * looked up rather than imported.
   *
   * That turns a coupling that would have been a build failure into one that degrades: if a future
   * version renames or moves the worker, this resolves to null, nothing is enqueued, and delivery
   * falls back to the periodic task that is scheduled anyway. Fifteen minutes instead of seconds,
   * rather than a crash or a build that will not produce an APK.
   */
  private val worker: Class<out ListenableWorker>? by lazy {
    try {
      @Suppress("UNCHECKED_CAST")
      Class.forName("expo.modules.backgroundtask.BackgroundTaskWork") as Class<out ListenableWorker>
    } catch (_: ClassNotFoundException) {
      null
    } catch (_: ClassCastException) {
      null
    }
  }

  /**
   * True only when the manifest carries the local-only build mark. Missing means hosted.
   *
   * Android 15 clears `context.applicationInfo.metaData` for processes started without
   * `GET_META_DATA` (services start with `STOCK_PM_FLAGS`), so the flag has to be read through an
   * explicit package-manager lookup. If that lookup fails, behave as hosted and let the request
   * proceed.
   */
  internal fun isLocalOnlyBuild(context: Context): Boolean {
    val applicationInfo =
      try {
        context.packageManager.getApplicationInfo(
          context.packageName,
          PackageManager.GET_META_DATA,
        )
      } catch (_: PackageManager.NameNotFoundException) {
        return false
      } catch (_: RuntimeException) {
        return false
      }
    val value = applicationInfo.metaData?.get(LOCAL_ONLY_META_DATA) ?: return false
    return value == true || (value is String && value.equals("true", ignoreCase = true))
  }

  /**
   * Requests a pass, coalescing by construction.
   *
   * Hosted delivery keeps `KEEP`: a request made while another is queued or running is dropped,
   * because that one has not read the queue yet and will take everything in it.
   *
   * Local sorting cannot drop a request arriving during a pass: the capture that triggered it is
   * already archived and would wait for the next periodic run. It allows at most one running and one
   * waiting request. If work is already waiting (`ENQUEUED` or `BLOCKED`), there is nothing more to
   * ask for and the request is skipped; otherwise `APPEND_OR_REPLACE` either appends behind a running
   * pass or replaces a finished/failed chain. Plain `APPEND` would inherit a failed predecessor.
   *
   * Never throws. The periodic task is still scheduled underneath, so a failure here costs the
   * immediacy and not the delivery -- which is also what happens if a future `expo-background-task`
   * moves the worker this reaches for.
   */
  fun request(context: Context) {
    request(context, worker)
  }

  // Synchronized so a listener arrival and an SMS-job arrival cannot both see "no waiting request"
  // and each append one. Both call into the same process object.
  @Synchronized
  internal fun request(context: Context, workerClass: Class<out ListenableWorker>?) {
    if (workerClass == null) {
      NotificationDebugDiagnostics.event("immediate delivery unavailable: worker not found")
      return
    }
    try {
      val localOnly = isLocalOnlyBuild(context)
      val workManager = WorkManager.getInstance(context)
      if (localOnly && hasWaitingRequest(workManager)) {
        NotificationDebugDiagnostics.event("immediate delivery skipped: request already waiting")
        return
      }
      val builder = OneTimeWorkRequest.Builder(workerClass)
        .setInputData(Data.Builder().putString("appScopeKey", context.packageName).build())
        // Falls back to ordinary work rather than failing when the expedited quota is spent, which
        // is the difference between a late delivery and none.
        .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
      if (!localOnly) {
        builder.setConstraints(
          Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
        )
      }
      WorkManager.getInstance(context)
        .enqueueUniqueWork(
          WORK_NAME,
          if (localOnly) ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.KEEP,
          builder.build()
        )
    } catch (error: Exception) {
      if (error is InterruptedException) Thread.currentThread().interrupt()
      NotificationDebugDiagnostics.failure("immediate delivery request failed", error)
    }
  }

  /**
   * True when a request is already waiting behind a running pass.
   *
   * `ENQUEUED` is not yet started and `BLOCKED` is waiting for its predecessor in the chain; either
   * one will read the archive after this capture was committed.
   */
  private fun hasWaitingRequest(workManager: WorkManager): Boolean {
    return hasWaitingRequest(
      workManager.getWorkInfosForUniqueWork(WORK_NAME).get().map { it.state }
    )
  }

  internal fun hasWaitingRequest(states: List<WorkInfo.State>): Boolean {
    return states.any { it == WorkInfo.State.ENQUEUED || it == WorkInfo.State.BLOCKED }
  }
}
