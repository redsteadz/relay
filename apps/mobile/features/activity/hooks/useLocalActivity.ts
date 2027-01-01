import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";

import { subscribeArchiveChanges } from "@/lib/archive-change-signal";
import { demoLocalActivity } from "@/lib/demo/activity";
import { demoModeEnabled } from "@/lib/demo/mode";
import {
  deviceDisclosures,
  listLocalFilterRevisions,
  localStoreSupported,
  openLocalStore,
} from "@/lib/local-store";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress, { SILENCE_OUTCOME_LIMIT } from "@/modules/relay-device-ingress";

import {
  mergeActivityEntries,
  modelActivityEntries,
  quietActivityEntries,
  ruleActivityEntries,
  type BentoActivityEntry,
} from "../models/localActivityPresentation";

type LocalActivityState = {
  entries: BentoActivityEntry[];
  error: boolean;
  loading: boolean;
  refreshing: boolean;
};

/**
 * Everything this phone recorded without an account: rule saves, model calls and quiet verdicts.
 *
 * Reads while the screen is focused, and again when a capture changes the archive so a rule that
 * just decided something appears without leaving the screen. A refresh keeps the loaded timeline
 * visible; only a failed first read shows the full error state.
 */
export function useLocalActivity(tenantId: string | undefined) {
  const [state, setState] = useState<LocalActivityState>({
    entries: [],
    error: false,
    loading: tenantId !== undefined,
    refreshing: false,
  });
  const requestRef = useRef(0);

  const load = useCallback(
    async (mode: "focus" | "refresh") => {
      const request = ++requestRef.current;
      if (tenantId === undefined || (!demoModeEnabled() && !localStoreSupported())) {
        setState({ entries: [], error: false, loading: false, refreshing: false });
        return;
      }
      if (demoModeEnabled()) {
        const { disclosures, revisions, outcomes } = demoLocalActivity();
        const ruleNames = new Map(revisions.map((revision) => [revision.id, revision.name]));
        setState({
          entries: mergeActivityEntries(
            modelActivityEntries(disclosures, ruleNames),
            ruleActivityEntries(revisions),
            quietActivityEntries(outcomes),
          ),
          error: false,
          loading: false,
          refreshing: false,
        });
        return;
      }
      if (mode === "refresh") {
        setState((previous) => ({ ...previous, refreshing: true }));
      } else {
        setState((previous) => ({
          ...previous,
          error: false,
          loading: previous.entries.length === 0,
        }));
      }
      try {
        const database = await openLocalStore();
        const [revisions, disclosures, outcomes] = await Promise.all([
          listLocalFilterRevisions(database, tenantId),
          deviceDisclosures(database, tenantId, 200),
          RelayDeviceIngress.getNotificationSilenceOutcomes(tenantId, SILENCE_OUTCOME_LIMIT),
        ]);
        if (request !== requestRef.current) return;
        const ruleNames = new Map(revisions.map((revision) => [revision.id, revision.name]));
        setState({
          entries: mergeActivityEntries(
            modelActivityEntries(disclosures, ruleNames),
            ruleActivityEntries(revisions),
            quietActivityEntries(outcomes),
          ),
          error: false,
          loading: false,
          refreshing: false,
        });
      } catch (error: unknown) {
        logMobileError("ui.local_activity_read_failed", error, {
          code: "LOCAL_ACTIVITY_READ_FAILED",
          integration: "expo-sqlite",
          operation: "useLocalActivity",
        });
        if (request !== requestRef.current) return;
        setState((previous) => ({ ...previous, error: true, loading: false, refreshing: false }));
      }
    },
    [tenantId],
  );

  useFocusEffect(
    useCallback(() => {
      void load("focus");
      const unsubscribe = subscribeArchiveChanges(() => {
        void load("focus");
      });
      return () => {
        requestRef.current += 1;
        unsubscribe();
      };
    }, [load]),
  );

  const refresh = useCallback(() => load("refresh"), [load]);

  return { ...state, refresh };
}
