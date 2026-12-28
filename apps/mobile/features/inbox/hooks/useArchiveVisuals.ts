import { useEffect, useState } from "react";

import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

import { listArchiveCategories } from "../api/archiveCategories";
import type { BentoCategoryOption } from "../models/archiveInboxPresentation";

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

/** Reads the local category list once for the filter sheet and the Categories list. */
export function useArchiveCategories(): readonly BentoCategoryOption[] {
  const [categories, setCategories] = useState<readonly BentoCategoryOption[]>([]);
  useEffect(() => {
    let active = true;
    void listArchiveCategories().then((result) => {
      if (active) setCategories(result);
    });
    return () => {
      active = false;
    };
  }, []);
  return categories;
}
