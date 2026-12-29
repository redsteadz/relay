import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { subscribeArchiveChanges } from "@/lib/archive-change-signal";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

import {
  listArchiveTotals,
  type ArchiveInboxTotals,
  type ArchiveTotalsFilter,
} from "../api/archiveInbox";

type VisualState = {
  icons: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
  smsPackage: string | undefined;
};

const iconCache = new Map<string, string>();
const iconMisses = new Set<string>();
let labelsCache: ReadonlyMap<string, string> = new Map();
let labelsLoaded = false;
let smsPackageCache: string | undefined;
let smsPackageLoaded = false;

/**
 * Real app icons and names read from the phone, for the packages the loaded archive mentions.
 *
 * Icons stay on the phone: the native call returns small PNG data URIs into this app's memory, and
 * nothing is logged or sent anywhere. Results are cached for the session so switching lists or
 * paging does not ask Android for the same icon again.
 */
export function useArchiveVisuals(applicationIds: readonly string[]): VisualState {
  const [icons, setIcons] = useState<ReadonlyMap<string, string>>(() => new Map(iconCache));
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(() => labelsCache);
  const [smsPackage, setSmsPackage] = useState<string | undefined>(() => smsPackageCache);
  const wantedKey = [...new Set(applicationIds)].sort().join("\u001f");

  useEffect(() => {
    let active = true;
    void (async () => {
      if (!smsPackageLoaded) {
        try {
          const resolved = await RelayDeviceIngress.getDefaultSmsPackageName();
          smsPackageLoaded = true;
          smsPackageCache = resolved;
          if (active) setSmsPackage(resolved);
        } catch (error: unknown) {
          logMobileError("ui.sms_package_unavailable", error, {
            code: "SMS_PACKAGE_UNAVAILABLE",
            integration: "relay-device-ingress",
            operation: "getDefaultSmsPackageName",
          });
        }
      }
      if (!labelsLoaded) {
        try {
          const installed = await RelayDeviceIngress.getSelectableNotificationApps();
          const next = new Map<string, string>();
          for (const app of installed) next.set(app.packageName, app.label);
          labelsLoaded = true;
          labelsCache = next;
          if (active) setLabels(next);
        } catch (error: unknown) {
          logMobileError("ui.application_labels_unavailable", error, {
            code: "APPLICATION_LABELS_UNAVAILABLE",
            integration: "relay-device-ingress",
            operation: "getSelectableNotificationApps",
          });
        }
      }

      const requested = new Set(wantedKey.length === 0 ? [] : wantedKey.split("\u001f"));
      if (smsPackageCache !== undefined) requested.add(smsPackageCache);
      const missing = [...requested].filter(
        (packageName) => !iconCache.has(packageName) && !iconMisses.has(packageName),
      );
      if (missing.length > 0) {
        try {
          const fetched = await RelayDeviceIngress.getApplicationIcons(missing);
          for (const packageName of missing) {
            const icon = fetched[packageName];
            if (typeof icon === "string" && icon.length > 0) iconCache.set(packageName, icon);
            else iconMisses.add(packageName);
          }
          if (active) setIcons(new Map(iconCache));
        } catch (error: unknown) {
          logMobileError("ui.application_icons_unavailable", error, {
            code: "APPLICATION_ICONS_UNAVAILABLE",
            integration: "relay-device-ingress",
            operation: "getApplicationIcons",
          });
        }
      } else if (iconCache.size > 0) {
        if (active) setIcons(new Map(iconCache));
      }
    })();
    return () => {
      active = false;
    };
  }, [wantedKey]);

  return { icons, labels, smsPackage };
}

export type ArchiveTotalsState = {
  totals: ArchiveInboxTotals | undefined;
  loading: boolean;
  error: boolean;
  reload: () => void;
};

/**
 * Whole-archive category counts and the full app list for the filter sheet and Categories list.
 *
 * Optional app, source and date limits narrow the counts through listArchiveTotals, and `enabled`
 * lets the inbox run a filtered totals read only while Categories needs it. A background refresh for
 * the same filter keeps the loaded totals visible so the list does not flash; a filter change clears
 * them immediately and exposes loading or error instead of leaving old numbers under a new filter.
 * Foreground and archive signals refresh; capture signals use the same filter and update in place.
 */
export function useArchiveTotals(
  filter: ArchiveTotalsFilter = {},
  enabled = true,
): ArchiveTotalsState {
  const [result, setResult] = useState<{
    error: boolean;
    key: string;
    loading: boolean;
    totals: ArchiveInboxTotals | undefined;
  } | null>(null);
  const resultRef = useRef(result);
  resultRef.current = result;
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);
  const filterKey = [
    filter.applicationId ?? "",
    filter.sourceKind ?? "",
    filter.fromCapturedAt ?? "",
    filter.toCapturedAt ?? "",
  ].join("\u001f");

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const previous = resultRef.current;
    const sameLoaded =
      previous !== null &&
      previous.key === filterKey &&
      previous.totals !== undefined &&
      !previous.loading;
    if (!sameLoaded) {
      setResult({ error: false, key: filterKey, loading: true, totals: undefined });
    }
    void listArchiveTotals(filter)
      .then((totals) => {
        if (!active) return;
        setResult({ error: false, key: filterKey, loading: false, totals });
      })
      .catch(() => {
        if (!active) return;
        if (!sameLoaded) {
          setResult({ error: true, key: filterKey, loading: false, totals: undefined });
        }
      });
    return () => {
      active = false;
    };
    // filterKey captures every filter field; fresh filter objects would refetch on every render.
  }, [enabled, filterKey, reloadToken]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") reload();
    });
    const unsubscribe = subscribeArchiveChanges(reload);
    return () => {
      subscription.remove();
      unsubscribe();
    };
  }, [reload]);

  if (!enabled) {
    return { error: false, loading: false, reload, totals: undefined };
  }
  const current = result !== null && result.key === filterKey ? result : undefined;
  return {
    error: current?.error === true,
    loading: current === undefined || current.loading,
    reload,
    totals: current?.totals,
  };
}
