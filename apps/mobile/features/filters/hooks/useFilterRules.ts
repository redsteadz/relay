import type { FilterCompileRequest, FilterCompileResponse } from "@relay/contracts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { enableNamedApplications } from "@/features/device-capture/hooks/enableNamedApplications";
import { withdrawThenSave } from "@/features/silence/api/silenceSnapshot";
import { silenceQueryKeys } from "@/features/silence/hooks/useNotificationSilence";
import { syncLocalSortingTaskRegistration } from "@/lib/background-capture-sync";
import { deleteDemoFilterRule } from "@/lib/demo/relay-api";
import { demoModeEnabled } from "@/lib/demo/mode";
import { runLocalFilingPass } from "@/lib/local-filing";
import {
  deleteLocalFilterRule,
  listLocalFilterRevisions,
  localStoreSupported,
  openLocalStore,
  saveLocalFilterRule,
} from "@/lib/local-store";
import { logMobileError, runInBackground } from "@/lib/observability";

import { listFilterRevisions, saveFilterRule } from "../api/filters";
import {
  filterRevisionHistory,
  latestFilterRevisions,
  positiveApplicationIdsInPlan,
} from "../models/filterPresentation";

function queryKey(userId: string | undefined) {
  return ["filter-rules", userId] as const;
}

/**
 * Saves a revision, taking the rule's quiet authorization off the device first.
 *
 * Every save appends a revision, and an authorization belongs to the revision it was granted on, so
 * pausing or editing a rule always withdraws whatever it was allowed to do to a notification. The
 * device has to let go before the save is sent: the listener acts on its own copy of the rules, and
 * until issue 251 a rule paused here kept snoozing or clearing until someone happened to open Quiet.
 */
export async function saveRuleRevision(
  client: SupabaseClient,
  userId: string,
  accessToken: string,
  request: FilterCompileRequest,
): Promise<FilterCompileResponse> {
  return withdrawThenSave(client, userId, request.seriesId, async () => {
    const response = await saveFilterRule(accessToken, request);
    await enableApplicationsNamedBySavedRule(userId, request, response);
    return response;
  });
}

/**
 * Turns back on apps the saved enabled rule positively names, without letting that decide the save.
 *
 * The revision is already stored when this runs, so a capture-settings failure is logged and
 * swallowed: rejecting here would make the caller retry a save that already happened. A paused rule
 * changes nothing, and an app the rule only excludes is not turned on.
 */
async function enableApplicationsNamedBySavedRule(
  tenantId: string | undefined,
  request: FilterCompileRequest,
  response: FilterCompileResponse,
): Promise<void> {
  const savedEnabled = response.rule.enabled ?? request.enabled ?? true;
  if (!savedEnabled) return;
  try {
    await enableNamedApplications(tenantId, positiveApplicationIdsInPlan(response.rule.plan));
  } catch (error: unknown) {
    logMobileError("capture.named_applications_enable_failed", error, {
      code: "NAMED_APPLICATIONS_ENABLE_FAILED",
      integration: "relay-device-ingress",
      operation: "configureNotificationCapture",
    });
  }
}

export async function saveLocalRuleRevision(
  database: Parameters<typeof saveLocalFilterRule>[0],
  tenantId: string,
  request: FilterCompileRequest,
): Promise<FilterCompileResponse> {
  const response = await saveLocalFilterRule(database, tenantId, request);
  await enableApplicationsNamedBySavedRule(tenantId, request, response);
  // Saving, pausing or resuming changes whether background sorting has anything to do.
  await syncLocalSortingTaskRegistration();
  runInBackground(runLocalFilingPass(), "filters.local_filing_failed", {
    code: "LOCAL_FILING_PASS_FAILED",
    integration: "expo-sqlite",
    operation: "runLocalFilingPass",
  });
  return response;
}

/** Deletes a local rule series and reconciles background sorting with what remains. */
export async function deleteLocalRuleRevision(
  database: Parameters<typeof deleteLocalFilterRule>[0],
  tenantId: string,
  seriesId: string,
): Promise<void> {
  await deleteLocalFilterRule(database, tenantId, seriesId);
  await syncLocalSortingTaskRegistration();
}

export function useFilterRules(
  client: SupabaseClient | undefined,
  userId: string | undefined,
  accessToken: string | undefined,
) {
  const mode = useDeviceCaptureMode();
  const localTenantId =
    client === undefined && userId === undefined && localStoreSupported()
      ? mode.tenantId
      : undefined;
  const isLocal = localTenantId !== undefined;
  const tenantKey = userId ?? localTenantId;
  const available = isLocal || (client !== undefined && userId !== undefined);

  const queryClient = useQueryClient();
  const query = useQuery({
    enabled: available,
    queryFn: () => {
      if (isLocal) {
        return openLocalStore().then((database) =>
          listLocalFilterRevisions(database, localTenantId),
        );
      }
      return listFilterRevisions(client as SupabaseClient);
    },
    queryKey: queryKey(tenantKey),
  });
  const save = useMutation({
    mutationFn: async (request: FilterCompileRequest) => {
      if (isLocal) {
        const database = await openLocalStore();
        return saveLocalRuleRevision(database, localTenantId, request);
      }
      return saveRuleRevision(
        client as SupabaseClient,
        userId as string,
        accessToken as string,
        request,
      );
    },
    // The saved revision is refetched rather than merged in, because a save appends a version and
    // the list is derived from every revision the tenant owns. Quiet's view is marked stale too, so
    // it shows the withdrawal the next time it is open.
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKey(tenantKey) });
      await queryClient.invalidateQueries({ queryKey: silenceQueryKeys.state(userId) });
    },
  });
  const canDelete = isLocal || demoModeEnabled();
  const remove = useMutation({
    mutationFn: async (seriesId: string) => {
      if (isLocal) {
        const database = await openLocalStore();
        await deleteLocalRuleRevision(database, localTenantId, seriesId);
        return;
      }
      if (demoModeEnabled()) {
        await deleteDemoFilterRule(seriesId);
        return;
      }
      throw new Error("Deleting rules is not available for this account.");
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKey(tenantKey) });
      await queryClient.invalidateQueries({ queryKey: silenceQueryKeys.state(userId) });
    },
  });

  const revisions = query.data ?? [];
  return {
    available,
    canDelete,
    clearDeleteError: remove.reset,
    clearSaveError: save.reset,
    deleteError: remove.error,
    deleteRule: remove.mutateAsync,
    deleting: remove.isPending,
    historyFor: (seriesId: string) => filterRevisionHistory(revisions, seriesId),
    isLoading: query.isFetching && query.data === undefined,
    loadError: query.error,
    refresh: query.refetch,
    rules: latestFilterRevisions(revisions),
    save: save.mutateAsync,
    saveError: save.error,
    saving: save.isPending,
  };
}
