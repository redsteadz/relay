import { useCallback, useEffect, useState } from "react";

import type { DeviceSemanticConfig } from "@relay/contracts";

import {
  clearDeviceSemanticConfig,
  readDeviceSemanticConfig,
  readDeviceSemanticConfigSavedAt,
  setDeviceSemanticExistingAgreement,
  writeDeviceSemanticConfig,
} from "@/lib/device-semantic-config";
import { testDeviceSemanticModel, type DeviceModelTestResult } from "@/lib/device-model-test";
import { reportUnexpectedUiError } from "@/lib/observability";

import {
  deviceModelConfigFrom,
  deviceModelTestConfigFrom,
  type DeviceModelFormValues,
} from "../models/deviceModelPresentation";

/**
 * The model endpoint stored on this phone.
 *
 * Not a react-query resource. It is device-local rather than account-backed, nothing else reads it,
 * and it has no server state to keep in step -- so a cache keyed by tenant would be machinery around
 * one keychain entry. See [ADR-0019](../../../../docs/decisions/0019-device-semantic-evaluation.md).
 */
export function useDeviceModel(tenantId: string | undefined) {
  const [config, setConfig] = useState<DeviceSemanticConfig>();
  const [savedAt, setSavedAt] = useState<string>();
  const [loading, setLoading] = useState(tenantId !== undefined);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [removeError, setRemoveError] = useState<string>();
  const [agreementError, setAgreementError] = useState<unknown>(null);

  const refresh = useCallback(async () => {
    if (tenantId === undefined) {
      setConfig(undefined);
      setSavedAt(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await readDeviceSemanticConfig(tenantId);
      const saved = await readDeviceSemanticConfigSavedAt(tenantId);
      setConfig(next);
      setSavedAt(saved ?? next?.activeSince);
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Stores an already-validated config and reports whether it was written. */
  const saveConfig = useCallback(
    async (next: DeviceSemanticConfig): Promise<boolean> => {
      if (tenantId === undefined) return false;
      setSaving(true);
      setSaveError(null);
      try {
        const stored = await writeDeviceSemanticConfig(tenantId, next);
        const saved = await readDeviceSemanticConfigSavedAt(tenantId);
        setConfig(stored);
        setSavedAt(saved ?? stored.activeSince);
        return true;
      } catch (error: unknown) {
        reportUnexpectedUiError(error, "ui.device_model_save_failed", {
          code: "DEVICE_MODEL_SAVE_FAILED",
          integration: "device-semantic",
          operation: "writeDeviceSemanticConfig",
        });
        setSaveError(error);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [tenantId],
  );

  /**
   * Stores the endpoint, keeping the existing key when the field was left blank.
   *
   * Blank-means-keep is the same convention the server panel uses, and it is what lets a reader
   * change a model or an address without retyping a key they cannot see.
   */
  const save = useCallback(
    async (values: DeviceModelFormValues): Promise<boolean> => {
      if (tenantId === undefined) return false;
      const form = deviceModelConfigFrom(values);
      const retained =
        form.apiKey === undefined && config?.apiKey !== undefined
          ? { ...form, apiKey: config.apiKey }
          : form;
      return saveConfig(retained);
    },
    [config?.apiKey, saveConfig, tenantId],
  );

  /**
   * Sends one synthetic request from the form, without saving or touching a capture.
   *
   * Uses the form values rather than the stored config so a reader can check a change before
   * committing it, while a blank key still tests the key already saved on this phone.
   */
  const test = useCallback(
    async (values: DeviceModelFormValues): Promise<DeviceModelTestResult> => {
      setTesting(true);
      try {
        return await testDeviceSemanticModel(deviceModelTestConfigFrom(values, config));
      } finally {
        setTesting(false);
      }
    },
    [config],
  );

  /**
   * Agrees to check, or stops checking, captures saved before this model was set up.
   *
   * The backend never sends older captures without this, so a rule that asks a model leaves them
   * waiting until the reader chooses to include them.
   */
  const setExistingAgreement = useCallback(
    async (allowed: boolean): Promise<boolean> => {
      if (tenantId === undefined) return false;
      setSaving(true);
      setAgreementError(null);
      try {
        const next = await setDeviceSemanticExistingAgreement(tenantId, allowed);
        if (next !== undefined) {
          const saved = await readDeviceSemanticConfigSavedAt(tenantId);
          setConfig(next);
          setSavedAt(saved ?? next.activeSince);
          return true;
        }
        return false;
      } catch (error: unknown) {
        reportUnexpectedUiError(error, "ui.device_model_agreement_failed", {
          code: "DEVICE_MODEL_AGREEMENT_FAILED",
          integration: "device-semantic",
          operation: "setDeviceSemanticExistingAgreement",
        });
        setAgreementError(error);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [tenantId],
  );

  /** Forgets this device's endpoint. The server's credential is separate and is untouched. */
  const remove = useCallback(async (): Promise<boolean> => {
    if (tenantId === undefined) return false;
    setSaving(true);
    setRemoveError(undefined);
    try {
      await clearDeviceSemanticConfig(tenantId);
      setConfig(undefined);
      setSavedAt(undefined);
      return true;
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.device_model_remove_failed", {
        code: "DEVICE_MODEL_REMOVE_FAILED",
        integration: "device-semantic",
        operation: "clearDeviceSemanticConfig",
      });
      setRemoveError("Could not remove the model from this phone. Try again.");
      return false;
    } finally {
      setSaving(false);
    }
  }, [tenantId]);

  return {
    agreementError,
    clearRemoveError: () => setRemoveError(undefined),
    config,
    loading,
    refresh,
    remove,
    removeError,
    save,
    saveConfig,
    savedAt,
    saveError,
    saving,
    setExistingAgreement,
    test,
    testing,
  };
}
