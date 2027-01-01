import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";

import { deviceDisclosures, localStoreSupported, openLocalStore } from "@/lib/local-store";
import { logMobileError } from "@/lib/observability";

import type { DeviceDisclosureView } from "../models/deviceDisclosurePresentation";
import { deviceDisclosureView } from "../models/deviceDisclosurePresentation";

type DeviceDisclosuresState = {
  error: boolean;
  loading: boolean;
  refreshing: boolean;
  rows: DeviceDisclosureView[];
};

/**
 * The device's own disclosure history, readable without an account.
 *
 * The server history is account-scoped and cannot show a local-only phone's model calls; these rows
 * are the device store's metadata-only record of what was sent, to which host, and what came back.
 * Reads only while the screen is focused, like the rest of the lagging local screens.
 */
export function useDeviceDisclosures(tenantId: string | undefined) {
  const [state, setState] = useState<DeviceDisclosuresState>({
    error: false,
    loading: tenantId !== undefined,
    refreshing: false,
    rows: [],
  });

  const load = useCallback(
    async (mode: "focus" | "refresh") => {
      if (tenantId === undefined || !localStoreSupported()) {
        setState({ error: false, loading: false, refreshing: false, rows: [] });
        return;
      }
      if (mode === "refresh") {
        setState((previous) => ({ ...previous, refreshing: true }));
      } else {
        setState((previous) => ({
          ...previous,
          error: false,
          loading: previous.rows.length === 0,
        }));
      }
      try {
        const database = await openLocalStore();
        const rows = await deviceDisclosures(database, tenantId, 100);
        setState({
          error: false,
          loading: false,
          refreshing: false,
          rows: rows.map(deviceDisclosureView),
        });
      } catch (error: unknown) {
        logMobileError("ui.device_disclosures_read_failed", error, {
          code: "DEVICE_DISCLOSURES_READ_FAILED",
          integration: "expo-sqlite",
          operation: "deviceDisclosures",
        });
        setState((previous) => ({ ...previous, error: true, loading: false, refreshing: false }));
      }
    },
    [tenantId],
  );

  useFocusEffect(
    useCallback(() => {
      void load("focus");
    }, [load]),
  );

  const refresh = useCallback(() => load("refresh"), [load]);

  return { ...state, refresh };
}
