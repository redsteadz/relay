/**
 * Delivering captures without the app being opened.
 *
 * Capture already survived a closed app: `RelayNotificationListenerService` is bound by the system,
 * so the encrypted queue fills whether or not Relay is running. Delivery did not. `syncDeviceCaptures`
 * ran on mount and on `AppState` becoming `active` and nothing else, so a capture waited in the queue
 * for an unrelated event -- the person happening to open Relay -- and the queue expires items seven
 * days after capture. A reader who did not open the app for a week lost them, having done nothing
 * wrong and been told nothing.
 *
 * This runs the existing sync from a WorkManager-backed headless task, so there is one upload path
 * and the background run is the foreground run with a different trigger. See
 * [ADR-0018](../../../docs/decisions/0018-background-capture-delivery.md).
 *
 * It carries the deferred quiet pass for the same reason. A notification listener cannot reach a
 * model, so a rule with a semantic clause records a candidate and leaves the notification alone; a
 * reader who has not opened Relay would otherwise never get the answer (ADR-0019).
 *
 * Two things this deliberately does not do. It does not promise immediacy: WorkManager's floor is a
 * fifteen-minute inexact interval and Doze stretches it further, so the UI says a capture arrives
 * without the app being opened rather than that it arrives now. And it does not run unless the
 * reader turned it on -- consent to notification access covers capture, and a fair reading covers
 * delivery, but a fair reading is not the standard this asks a person to rely on.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { Platform } from "react-native";

import { resolvePendingSilencesForTenant } from "@/features/silence/api/silenceResolution";

import { demoModeEnabled } from "./demo/mode";
import { logMobileError } from "./observability";
import { createConfiguredClient } from "./auth-configuration";
import { localOnlyBuildEnabled, notificationCaptureMode } from "./development-access";
import { syncDeviceCaptures } from "./device-capture-sync";
import { deriveArchivedCaptures } from "./device-derivation";
import { runLocalFilingPass } from "./local-filing";
import { hasLocalSortingWork, openLocalStore } from "./local-store";

export const BACKGROUND_CAPTURE_SYNC_TASK = "relay.background-capture-sync";

const BACKGROUND_SYNC_FLAG_KEY = "relay.background-capture-sync.enabled";

/**
 * The shortest interval WorkManager honours.
 *
 * Asking for less does not produce less; it produces the same fifteen minutes with a request that
 * misrepresents what the platform agreed to.
 */
export const BACKGROUND_SYNC_MINIMUM_INTERVAL_MINUTES = 15;

/** Why a background run did nothing, for the one log line it is allowed to write. */
type BackgroundSyncOutcome = "delivered" | "sorted" | "no-session" | "unsupported";

function backgroundTaskRuntimeSupported(): boolean {
  return Platform.OS === "android" && !demoModeEnabled();
}

/** Whether this runtime can run background delivery at all. */
export function backgroundSyncSupported(): boolean {
  return backgroundTaskRuntimeSupported() && !localOnlyBuildEnabled();
}

/**
 * Works out whether the local-only profile has any sorting work before registration is changed.
 *
 * An unreadable store leaves the registration alone rather than unregistering on a transient
 * failure, and a missing local profile has nothing to sort.
 */
async function localSortingWorkExists(): Promise<boolean | undefined> {
  try {
    const database = await openLocalStore();
    const profileId = notificationCaptureMode(undefined, true, Platform.OS).tenantId;
    if (profileId === undefined) return false;
    return await hasLocalSortingWork(database, profileId);
  } catch (error: unknown) {
    logMobileError("background.local_sorting_work_query_failed", error, {
      code: "LOCAL_SORTING_WORK_QUERY_FAILED",
      integration: "expo-sqlite",
      operation: "hasLocalSortingWork",
    });
    return undefined;
  }
}

/**
 * Registers local sorting while there is a rule or pending work, and unregisters it otherwise.
 *
 * This runs at launch and after a rule is saved, paused or deleted, so the wake path follows the
 * rules rather than a one-time flag. Android restricting background work is the person's setting,
 * not a fault: it is logged and swallowed here, never thrown into a rule save.
 */
export async function syncLocalSortingTaskRegistration(): Promise<void> {
  if (!backgroundTaskRuntimeSupported() || !localOnlyBuildEnabled()) return;
  try {
    const hasWork = await localSortingWorkExists();
    if (hasWork === undefined) return;
    const registered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_CAPTURE_SYNC_TASK);
    if (!hasWork) {
      if (registered) await BackgroundTask.unregisterTaskAsync(BACKGROUND_CAPTURE_SYNC_TASK);
      return;
    }
    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) {
      logMobileError(
        "background.local_sorting_restricted",
        new Error("Background work is restricted for Relay"),
        {
          code: "LOCAL_SORTING_RESTRICTED",
          integration: "relay-device-ingress",
          operation: "syncLocalSortingTaskRegistration",
        },
      );
      return;
    }
    if (registered) return;
    await BackgroundTask.registerTaskAsync(BACKGROUND_CAPTURE_SYNC_TASK, {
      minimumInterval: BACKGROUND_SYNC_MINIMUM_INTERVAL_MINUTES,
    });
  } catch (error: unknown) {
    logMobileError("background.local_sorting_registration_failed", error, {
      code: "LOCAL_SORTING_REGISTRATION_FAILED",
      integration: "relay-device-ingress",
      operation: "syncLocalSortingTaskRegistration",
    });
  }
}

export async function backgroundSyncEnabled(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(BACKGROUND_SYNC_FLAG_KEY)) === "enabled";
  } catch {
    // An unreadable preference is not consent. Nothing is scheduled and the screen shows the
    // control as off, which the reader can correct in one tap.
    return false;
  }
}

/**
 * Runs one delivery pass.
 *
 * Reads the session from storage rather than from React state, because there is no React here. A
 * signed-out phone having nothing to upload is the expected state rather than an incident, so it is
 * recorded and the run stops; it does not retry, and it does not report a failure that would put a
 * reader's attention on something that is working correctly.
 */
export async function runBackgroundCaptureSync(): Promise<BackgroundSyncOutcome> {
  if (!backgroundTaskRuntimeSupported()) return "unsupported";

  if (localOnlyBuildEnabled()) {
    // The local-only sort runs the same two passes the foreground runs. Derivation opens the
    // archive through the native migration path and the local store through its own, so a wake
    // after an app update migrates before it reads. A wake stops derivation at the first metadata
    // page with nothing new; the full walk stays on app open. Both calls await any follow-up pass
    // requested by an arrival that raced them, so the task does not report done with work left.
    await deriveArchivedCaptures({ stopAtFirstUnchangedPage: true });
    await runLocalFilingPass();
    return "sorted";
  }

  if (!backgroundSyncSupported()) return "unsupported";

  // Its own client, because there is no provider tree here to take one from. Safe in this context:
  // the app is not in the foreground, so its auto-refresh controller is not also rotating the
  // refresh token, and a refresh that fails anyway leaves no session -- which this records and
  // treats as the ordinary signed-out case rather than an incident.
  const client = createConfiguredClient();
  if (client === undefined) return "unsupported";
  const { data, error } = await client.auth.getSession();
  if (error !== null) throw error;
  const session = data.session;
  if (session === null) return "no-session";

  await syncDeviceCaptures(session);

  // The other thing that cannot happen without a running app. A notification listener cannot reach a
  // model, so a rule carrying a semantic clause records a candidate and leaves the notification
  // alone; this is the only pass a reader who has not opened Relay will get. It comes after delivery
  // because delivery is what this task exists for and must not be held behind a model that answers
  // in seconds -- or not at all. Its own failure is reported on its own terms rather than failing
  // the run, since the captures are already uploaded by here.
  try {
    await resolvePendingSilencesForTenant(client, session.user.id);
  } catch (error: unknown) {
    logMobileError("background.silence_resolution_failed", error, {
      code: "BACKGROUND_SILENCE_RESOLUTION_FAILED",
      integration: "relay-device-ingress",
      operation: "resolvePendingSilencesForTenant",
    });
  }
  return "delivered";
}

/**
 * Registers the task body once, at module load.
 *
 * `defineTask` has to run during the headless launch too, which is why it is at module scope rather
 * than inside a hook: the background executor imports this module and starts the task immediately,
 * with no component tree to mount first.
 *
 * Every exit is logged. A foreground failure has a person present to notice nothing happened; a
 * background one does not, which makes silence here strictly worse than silence there.
 */
TaskManager.defineTask(BACKGROUND_CAPTURE_SYNC_TASK, async () => {
  const startedAt = Date.now();
  try {
    const outcome = await runBackgroundCaptureSync();
    // A run that found no session is not a failure, but it is the explanation for an inbox that
    // stopped filling, so it is still recorded. A local sort that ran is the expected path.
    if (outcome === "no-session" || outcome === "unsupported") {
      logMobileError(
        "background.capture_sync_skipped",
        new Error(`Background capture sync skipped: ${outcome}`),
        {
          code: "BACKGROUND_CAPTURE_SYNC_SKIPPED",
          integration: "relay-device-ingress",
          metadata: { outcome },
          operation: "runBackgroundCaptureSync",
          startedAt,
        },
      );
    }
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (error: unknown) {
    logMobileError("background.capture_sync_failed", error, {
      code: "BACKGROUND_CAPTURE_SYNC_FAILED",
      integration: "relay-device-ingress",
      operation: "runBackgroundCaptureSync",
      startedAt,
    });
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

/**
 * Brings the scheduled work in line with the reader's choice.
 *
 * Turning it off unregisters rather than leaving the task registered and short-circuiting, so a
 * reader who declines has no background work scheduled at all rather than work that wakes up to
 * decide it should not have.
 */
export async function syncBackgroundTaskRegistration(enabled: boolean): Promise<void> {
  if (!backgroundTaskRuntimeSupported()) return;
  if (localOnlyBuildEnabled()) {
    await syncLocalSortingTaskRegistration();
    return;
  }

  const registered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_CAPTURE_SYNC_TASK);
  if (!enabled) {
    if (registered) await BackgroundTask.unregisterTaskAsync(BACKGROUND_CAPTURE_SYNC_TASK);
    return;
  }

  const status = await BackgroundTask.getStatusAsync();
  if (status !== BackgroundTask.BackgroundTaskStatus.Available) {
    // The person has restricted background work for Relay in system settings. That is their answer,
    // and re-registering would not change it.
    throw new Error("background_task_restricted");
  }
  if (registered) return;
  await BackgroundTask.registerTaskAsync(BACKGROUND_CAPTURE_SYNC_TASK, {
    minimumInterval: BACKGROUND_SYNC_MINIMUM_INTERVAL_MINUTES,
  });
}

/** Records the choice and applies it in one step, so the two cannot disagree. */
export async function setBackgroundSyncEnabled(enabled: boolean): Promise<void> {
  await syncBackgroundTaskRegistration(enabled);
  await AsyncStorage.setItem(BACKGROUND_SYNC_FLAG_KEY, enabled ? "enabled" : "disabled");
}

/**
 * Re-applies the stored choice at startup.
 *
 * Registration is persistent, but a reinstall, a restore to a new device, or a system that dropped
 * the work leaves the flag saying one thing and the scheduler another. Reconciling on launch means
 * the control a person last used is the one in force.
 */
export async function restoreBackgroundSyncRegistration(): Promise<void> {
  if (!backgroundTaskRuntimeSupported()) return;
  if (localOnlyBuildEnabled()) {
    await syncLocalSortingTaskRegistration();
    return;
  }
  await syncBackgroundTaskRegistration(await backgroundSyncEnabled());
}
