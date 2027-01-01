import { useState } from "react";

import { isValidNotificationDisabledPackages } from "@/lib/notification-capture";
import { logMobileError, runInBackground } from "@/lib/observability";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

import { notificationControlIntent } from "../models/capturePresentation";
import { useDeviceCaptureCapabilities } from "./useDeviceCaptureCapabilities";

export function useNotificationCaptureController() {
  const capture = useDeviceCaptureCapabilities();
  const [busy, setBusy] = useState(false);
  const [consentVisible, setConsentVisible] = useState(false);
  const [message, setMessage] = useState<string>();
  const capabilities = capture.capabilities;
  const intent = capabilities === undefined ? "authorize" : notificationControlIntent(capabilities);

  async function configure(paused: boolean) {
    if (
      capture.mode.tenantId === undefined ||
      capabilities === undefined ||
      !isValidNotificationDisabledPackages(capabilities.notificationDisabledPackages)
    ) {
      setMessage("Could not read which apps are turned off.");
      return false;
    }
    await RelayDeviceIngress.configureNotificationCapture(
      capture.mode.tenantId,
      capabilities.notificationDisabledPackages,
      paused,
    );
    await capture.refresh();
    return true;
  }

  async function pause() {
    setBusy(true);
    setMessage(undefined);
    try {
      if (await configure(true)) setMessage("Notification capture paused.");
    } catch (error: unknown) {
      logMobileError("capture.notification_state_update_failed", error, {
        code: "NOTIFICATION_CAPTURE_STATE_FAILED",
        integration: "relay-device-ingress",
        operation: "setNotificationCapturePaused",
      });
      setMessage("Could not pause notification capture.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmConsent() {
    setBusy(true);
    setMessage(undefined);
    try {
      if (intent === "authorize") {
        // Never configured is not a pause (ADR-0027): granting Android listener access in settings
        // is enough for capture to start with every app on, so no settings write is needed here.
        setConsentVisible(false);
        await RelayDeviceIngress.openNotificationAccessSettings();
        return;
      }
      if (await configure(false)) {
        setConsentVisible(false);
        setMessage("Notification capture resumed.");
      }
    } catch (error: unknown) {
      logMobileError("capture.notification_consent_failed", error, {
        code: "NOTIFICATION_CONSENT_FAILED",
        integration: "relay-device-ingress",
        operation: "confirmNotificationCaptureConsent",
      });
      setMessage(
        intent === "authorize"
          ? "Could not open Android notification access settings."
          : "Could not resume notification capture.",
      );
    } finally {
      setBusy(false);
    }
  }

  return {
    ...capture,
    busy,
    closeConsent: () => setConsentVisible(false),
    confirmConsent,
    consentVisible,
    intent,
    message,
    openConsent: () => setConsentVisible(true),
    openSystemSettings: () =>
      runInBackground(
        RelayDeviceIngress.openNotificationAccessSettings(),
        "capture.notification_access_open_failed",
        {
          code: "NOTIFICATION_ACCESS_OPEN_FAILED",
          integration: "relay-device-ingress",
          operation: "openNotificationAccessSettings",
        },
      ),
    pause,
  };
}
