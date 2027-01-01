import { deviceSemanticConfigSchema, type DeviceSemanticConfig } from "@relay/contracts";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

import { logMobileError } from "./observability";

/**
 * The model endpoint this device uses, and its key if it needs one.
 *
 * Keystore-backed and never uploaded. This is not the server's BYOK credential: the API stores that
 * encrypted and never returns it, which is correct and unchanged, and neither side learns the
 * other's. A reader may configure both — the device for local evaluation, the server for the hosted
 * path. See [ADR-0019](../../../docs/decisions/0019-device-semantic-evaluation.md).
 *
 * Scoped per tenant, so signing into a different account does not inherit the previous reader's
 * endpoint, and clearing one account's configuration leaves the other's alone. The local store is
 * forbidden from holding an `api_key` column and a test asserts it; this is where a key belongs
 * instead.
 */
const volatileWebConfigs = new Map<string, string>();

/**
 * SecureStore rejects any key outside `[A-Za-z0-9._-]` and validates on read as well as write, so a
 * separator it does not accept would make every read throw. Supabase user IDs are UUIDs, which are
 * already within that set — the same reasoning as `deviceInstallationKey`.
 */
export function deviceSemanticConfigKey(tenantId: string): string {
  return `relay-semantic.${tenantId}`;
}

/**
 * When the model settings were last saved, kept beside the configuration.
 *
 * `activeSince` answers when a model started checking new messages, which stays put when a key is
 * fixed on the same host. A failure older than the last save is no longer the reader's problem, so
 * the interface reads this timestamp instead and clears old errors once settings change.
 */
export function deviceSemanticConfigSavedKey(tenantId: string): string {
  return `relay-semantic-saved.${tenantId}`;
}

export async function readDeviceSemanticConfigSavedAt(
  tenantId: string,
): Promise<string | undefined> {
  const raw = await readRaw(deviceSemanticConfigSavedKey(tenantId));
  if (raw === null) return undefined;
  return Number.isNaN(Date.parse(raw)) ? undefined : raw;
}

/** The moment errors from before a settings change stop showing; old configs fall back to activeSince. */
export async function readDeviceSemanticErrorWatermark(
  tenantId: string,
): Promise<string | undefined> {
  const savedAt = await readDeviceSemanticConfigSavedAt(tenantId);
  if (savedAt !== undefined) return savedAt;
  return (await readDeviceSemanticConfig(tenantId))?.activeSince;
}

async function readRaw(key: string): Promise<string | null> {
  if (Platform.OS === "web") return volatileWebConfigs.get(key) ?? null;
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    // An unreadable keychain entry is indistinguishable from an absent one as far as behaviour
    // goes: either way this device has no endpoint, and semantic clauses stay awaiting a model.
    return null;
  }
}

async function writeRaw(key: string, serialized: string): Promise<void> {
  if (Platform.OS === "web") {
    volatileWebConfigs.set(key, serialized);
    return;
  }
  await SecureStore.setItemAsync(key, serialized);
}

/**
 * The configuration, or nothing.
 *
 * Parsed through the contract on the way out rather than trusted, because a stored value can predate
 * a change to the shape. An unparseable one is treated as absent, which leaves clauses awaiting a
 * model rather than sending a request built from a guess.
 *
 * A configuration saved before the activeSince field existed is stamped now on first read, so an
 * upgrade cannot send the archive to the model without the reader's agreement.
 */
export async function readDeviceSemanticConfig(
  tenantId: string,
  now: () => string = () => new Date().toISOString(),
): Promise<DeviceSemanticConfig | undefined> {
  const key = deviceSemanticConfigKey(tenantId);
  const stored = await readRaw(key);
  if (stored === null) return undefined;

  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return undefined;
  }
  const parsed = deviceSemanticConfigSchema.safeParse(value);
  if (!parsed.success) return undefined;
  if (parsed.data.allowExisting === true || parsed.data.activeSince !== undefined) {
    return parsed.data;
  }
  const stamped: DeviceSemanticConfig = { ...parsed.data, activeSince: now() };
  try {
    await writeRaw(key, JSON.stringify(stamped));
  } catch {
    // The in-memory stamp still keeps this pass from sending old captures; a later read stamps again.
  }
  return stamped;
}

/** Origin of a configured address, used to tell the same endpoint from a new one. */
function endpointOrigin(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Validates before storing, so an endpoint that could never be used is refused at the point of entry.
 *
 * Saving a model on the same host keeps both existing boundaries: a key fix or model change does
 * not move the "new messages" start time or clear the reader's older-messages choice. Saving to a
 * new host starts a new activeSince boundary and drops the agreement, so changing the endpoint
 * cannot silently send the old archive to it. A caller that explicitly agrees sets allowExisting.
 */
export async function writeDeviceSemanticConfig(
  tenantId: string,
  config: unknown,
  now: () => string = () => new Date().toISOString(),
): Promise<DeviceSemanticConfig> {
  const parsed = deviceSemanticConfigSchema.parse(config);
  const savedAt = now();
  const previous = await readDeviceSemanticConfig(tenantId, () => savedAt);
  const sameHost =
    previous !== undefined &&
    endpointOrigin(previous.baseUrl) !== undefined &&
    endpointOrigin(previous.baseUrl) === endpointOrigin(parsed.baseUrl);

  let stored: DeviceSemanticConfig;
  if (parsed.allowExisting === true) {
    stored = { ...parsed, allowExisting: true };
    delete stored.activeSince;
  } else if (sameHost && previous !== undefined && parsed.allowExisting !== false) {
    if (previous.allowExisting === true) {
      stored = { ...parsed, allowExisting: true };
      delete stored.activeSince;
    } else {
      stored = { ...parsed, activeSince: previous.activeSince ?? parsed.activeSince ?? savedAt };
      delete stored.allowExisting;
    }
  } else {
    stored = { ...parsed, activeSince: parsed.activeSince ?? savedAt };
    delete stored.allowExisting;
  }
  await writeRaw(deviceSemanticConfigKey(tenantId), JSON.stringify(stored));
  await writeRaw(deviceSemanticConfigSavedKey(tenantId), savedAt);
  return stored;
}

/**
 * Records whether the reader agreed to send captures saved before activeSince to this model.
 *
 * Returns nothing when no model is configured: there is nothing for the agreement to apply to.
 */
export async function setDeviceSemanticExistingAgreement(
  tenantId: string,
  allowed: boolean,
  now: () => string = () => new Date().toISOString(),
): Promise<DeviceSemanticConfig | undefined> {
  const savedAt = now();
  const current = await readDeviceSemanticConfig(tenantId, () => savedAt);
  if (current === undefined) return undefined;
  const next: DeviceSemanticConfig = allowed
    ? { ...current, allowExisting: true }
    : { ...current, activeSince: savedAt };
  if (allowed) delete next.activeSince;
  else delete next.allowExisting;
  await writeRaw(deviceSemanticConfigKey(tenantId), JSON.stringify(next));
  await writeRaw(deviceSemanticConfigSavedKey(tenantId), savedAt);
  return next;
}

/**
 * Forgets this device's endpoint and key.
 *
 * Separate from revoking the server's credential, and the privacy screen says so: one does not
 * revoke the other, because neither is derivable from the other.
 */
export async function clearDeviceSemanticConfig(tenantId: string): Promise<void> {
  const keys = [deviceSemanticConfigKey(tenantId), deviceSemanticConfigSavedKey(tenantId)];
  if (Platform.OS === "web") {
    for (const key of keys) volatileWebConfigs.delete(key);
    return;
  }
  let failure: unknown;
  for (const key of keys) {
    try {
      await SecureStore.deleteItemAsync(key);
    } catch (error: unknown) {
      // Keep trying the other key so a partial removal never leaves a stale saved timestamp; the
      // caller still needs to know removal failed, or the UI would claim the model was removed.
      failure ??= error;
    }
  }
  if (failure !== undefined) {
    logMobileError("device.semantic_config_clear_failed", failure, {
      code: "DEVICE_MODEL_REMOVE_FAILED",
      integration: "expo-secure-store",
      operation: "clearDeviceSemanticConfig",
    });
    throw failure instanceof Error
      ? failure
      : new Error("Device model removal failed", { cause: failure });
  }
}
