import type { DeviceCapabilities } from "@/modules/relay-device-ingress";

/**
 * The permissions step of the introduction.
 *
 * One row per thing Relay has to be allowed before it can work, each one stating in a line what it
 * reads, beside the control that grants it. The line is the disclosure: it sits next to the action
 * rather than behind it, so the person reads what they are allowing before they allow it.
 *
 * App selection is not a row. Every app is on unless turned off later (ADR-0027), so the only
 * thing onboarding needs is the system access the listener itself requires. Running in background
 * asks Android for its battery exemption (ADR-0029); it is offered without a helper paragraph and
 * never gates continuing.
 */

export type PermissionState = "checking" | "needed" | "granted" | "unavailable";

export type PermissionId = "background" | "notifications";

export type PermissionRow = {
  detail: string;
  icon: string;
  id: PermissionId;
  state: PermissionState;
  title: string;
};

export type BackgroundPermissionInput = {
  available: boolean;
  checking: boolean;
  enabled: boolean;
};

export function notificationPermission(
  capabilities: DeviceCapabilities | undefined,
  readFailed: boolean,
): PermissionRow {
  // A failed read still offers the control. Opening Android's settings works whether or not Relay
  // could read the current state, and a row stuck on "checking" would leave no way forward.
  const state: PermissionState =
    capabilities === undefined
      ? readFailed
        ? "needed"
        : "checking"
      : capabilities.platform !== "android"
        ? "unavailable"
        : capabilities.notificationListener
          ? "granted"
          : "needed";
  return {
    detail: "All apps except ones you turn off. Encrypted on this phone.",
    icon: "bell-outline",
    id: "notifications",
    state,
    title: "Read notifications",
  };
}

export function backgroundPermission(input: BackgroundPermissionInput): PermissionRow {
  const state: PermissionState = !input.available
    ? "unavailable"
    : input.checking
      ? "checking"
      : input.enabled
        ? "granted"
        : "needed";
  return {
    // No helper paragraph: the row says what Android's prompt asks for.
    detail: "",
    icon: "lightning-bolt-outline",
    id: "background",
    state,
    title: "Run in background",
  };
}

/** Rows worth showing. A permission this device cannot grant is not a step. */
export function visibleRows(rows: readonly PermissionRow[]): PermissionRow[] {
  return rows.filter((row) => row.state !== "unavailable");
}

/**
 * Whether setup is done.
 *
 * Only notification access gates it, because without it Relay has nothing to read. Running in the
 * background is offered, not required: messages are still captured and sorted without it, just
 * possibly later on an idle phone.
 */
export function setupComplete(notifications: PermissionRow): boolean {
  return notifications.state === "granted" || notifications.state === "unavailable";
}

export function continueLabel(notifications: PermissionRow): string {
  if (setupComplete(notifications)) return "Continue";
  return notifications.state === "checking" ? "Checking access" : "Waiting for notification access";
}
