import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";

import { readDeviceSemanticErrorWatermark } from "@/lib/device-semantic-config";
import {
  latestDeviceFailure,
  latestDeviceFailuresByRule,
  localStoreSupported,
  openLocalStore,
} from "@/lib/local-store";
import { logMobileError } from "@/lib/observability";

import { deviceSemanticFailureMessage } from "../models/deviceDisclosurePresentation";

/** The latest failed model attempt for this phone, if there has been one. */
export function useLastModelError(
  tenantId: string | undefined,
  since: string | undefined,
): string | undefined {
  const [message, setMessage] = useState<string>();
  useFocusEffect(
    useCallback(() => {
      let active = true;
      if (tenantId === undefined || !localStoreSupported()) {
        setMessage(undefined);
        return () => {
          active = false;
        };
      }
      void (async () => {
        try {
          const database = await openLocalStore();
          const row = await latestDeviceFailure(
            database,
            tenantId,
            since === undefined ? {} : { since },
          );
          if (!active) return;
          setMessage(
            row === undefined ? undefined : deviceSemanticFailureMessage(row.failure_reason),
          );
        } catch (error: unknown) {
          logMobileError("ui.device_model_last_error_read_failed", error, {
            code: "DEVICE_MODEL_LAST_ERROR_READ_FAILED",
            integration: "expo-sqlite",
            operation: "latestDeviceFailure",
          });
        }
      })();
      return () => {
        active = false;
      };
    }, [since, tenantId]),
  );
  return message;
}

/** The latest failed model attempt for each rule revision, keyed by revision id. */
export function useRuleModelErrors(tenantId: string | undefined): ReadonlyMap<string, string> {
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  useFocusEffect(
    useCallback(() => {
      let active = true;
      if (tenantId === undefined || !localStoreSupported()) {
        setErrors(new Map());
        return () => {
          active = false;
        };
      }
      void (async () => {
        try {
          const database = await openLocalStore();
          const since = await readDeviceSemanticErrorWatermark(tenantId);
          const rows = await latestDeviceFailuresByRule(
            database,
            tenantId,
            since === undefined ? {} : { since },
          );
          if (!active) return;
          const next = new Map<string, string>();
          for (const [ruleId, row] of rows) {
            const message = deviceSemanticFailureMessage(row.failure_reason);
            if (message !== undefined) next.set(ruleId, message);
          }
          setErrors(next);
        } catch (error: unknown) {
          logMobileError("ui.rule_model_errors_read_failed", error, {
            code: "RULE_MODEL_ERRORS_READ_FAILED",
            integration: "expo-sqlite",
            operation: "latestDeviceFailuresByRule",
          });
        }
      })();
      return () => {
        active = false;
      };
    }, [tenantId]),
  );
  return errors;
}
