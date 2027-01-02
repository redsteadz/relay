import Constants from "expo-constants";
import { AppError } from "@relay/observability";
import {
  ingressEnvelopeSchema,
  notificationSilenceDecisionSchema,
  notificationSilenceOutcomeSchema,
  notificationSilenceSnapshotSchema,
  type IngressEnvelope,
  type NotificationSilenceDecision,
  type NotificationSilenceOutcome,
  type NotificationSilenceSnapshot,
} from "@relay/contracts";
import { PermissionsAndroid, Platform } from "react-native";

import buildConstants from "../../config/build.constants.json";
import { demoDeviceIngress } from "../../lib/demo/device-ingress";
import { demoModeEnabled } from "../../lib/demo/mode";
import { normalizeNotificationAppChoices } from "../../lib/notification-capture";
import { logMobileError } from "../../lib/observability";
import { DEVICE_STORAGE_FULL_CODE, isStorageFullError } from "./errors";
import NativeRelayDeviceIngress, {
  type ArchiveCursor,
  type ArchiveEnvelopeItem,
  type ArchiveEnvelopeRequest,
  type ArchiveInboxMetadataItem,
  type ArchiveMetadataItem,
  type ArchiveMetadataPage,
  type ArchivePage,
  type ArchiveReadItem,
  type ArchiveReadStatus,
  type RepeatKeyBackfillPage,
  type CaptureEnqueuedEvent,
  type DerivedArchivePlaceholder,
  type DeviceStorageStatus,
  type NativeDeviceCapabilities,
  type NativePendingSilence,
  type NativeSilenceOutcome,
  type NotificationCapturePreview,
  type SelectableNotificationApp,
  type SmsCapturePreview,
  type SmsSenderChoice,
  type SourceAppOpenResult,
  type SourceAppResolution,
  type SourceAppTarget,
  type SourceAppUnavailableReason,
} from "./src/RelayDeviceIngressModule";

export { DEVICE_STORAGE_FULL_CODE, isStorageFullError } from "./errors";
export type RelayBuildVariant = keyof typeof buildConstants.buildVariants;
export type DeviceCapabilities = NativeDeviceCapabilities & { buildVariant: RelayBuildVariant };
export type {
  ArchiveCursor,
  ArchiveEnvelopeItem,
  ArchiveEnvelopeRequest,
  ArchiveInboxMetadataItem,
  ArchiveMetadataItem,
  ArchiveMetadataPage,
  ArchivePage,
  ArchiveReadItem,
  ArchiveReadStatus,
  RepeatKeyBackfillPage,
  CaptureEnqueuedEvent,
  DerivedArchivePlaceholder,
  DeviceStorageStatus,
  NativePendingSilence,
  NotificationCapturePreview,
  SelectableNotificationApp,
  SmsCapturePreview,
  SmsSenderChoice,
  SourceAppOpenResult,
  SourceAppResolution,
  SourceAppTarget,
  SourceAppUnavailableReason,
};

const buildVariants = buildConstants.buildVariants as Record<RelayBuildVariant, RelayBuildVariant>;
const buildVariant: RelayBuildVariant =
  Constants.expoConfig?.extra?.relayBuildVariant === buildVariants.sideload
    ? buildVariants.sideload
    : buildVariants.development;

export type RetainedCaptureContent = { body?: string; subject?: string };

function storedText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Content the device kept for itself. Parsed defensively; a malformed row is dropped, not shown. */
function parseRetainedContent(raw: string): RetainedCaptureContent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const body = storedText(record.body);
  const subject = storedText(record.subject);
  if (body === undefined && subject === undefined) return undefined;
  return { ...(body === undefined ? {} : { body }), ...(subject === undefined ? {} : { subject }) };
}

/** How much history one review reads. Bounded natively too; this is the ordinary page. */
export const SILENCE_OUTCOME_LIMIT = 200;

/**
 * How many still-posted candidates one pass is handed.
 *
 * Higher than filing's `DEVICE_SEMANTIC_PASS_LIMIT` because the native side has already discarded
 * every candidate whose notification is gone, so what reaches here is bounded by the shade -- a few
 * dozen at most, and each one is something quieting can still act on. Eight was calibrated when a
 * candidate meant "a rule the reader wrote selected this"; an unscoped rule makes every captured
 * notification a candidate, and eight per pass could never keep up with that.
 */
export const PENDING_SILENCE_LIMIT = 32;

/**
 * One ledger row, as the wire contract defines it.
 *
 * The native row carries epoch milliseconds and a bare decision string; the contract wants an ISO
 * instant and a known verdict. A row that does not satisfy it is dropped rather than coerced -- a
 * verdict this build does not recognise is not something to render a guess about.
 */
function parseSilenceOutcome(row: NativeSilenceOutcome): NotificationSilenceOutcome | undefined {
  if (!Number.isFinite(row.decidedAt)) return undefined;
  const parsed = notificationSilenceOutcomeSchema.safeParse({
    applicationId: row.applicationId,
    decidedAt: new Date(row.decidedAt).toISOString(),
    decision: row.decision,
    envelopeId: row.envelopeId,
    ...(row.filterRuleId === undefined ? {} : { filterRuleId: row.filterRuleId }),
    // Absent from the native row by construction: the ledger holds no content. A caller joins it
    // from retention afterwards, which is why the shape accepts it here.
    ...(row.subject === undefined ? {} : { subject: row.subject }),
  });
  return parsed.success ? parsed.data : undefined;
}

let preparedCaptureGeneration: number | undefined;

function currentCaptureGeneration(): number {
  if (preparedCaptureGeneration === undefined) {
    throw new Error("Notification capture tenant is not prepared");
  }
  return preparedCaptureGeneration;
}

const unsupported: DeviceCapabilities = {
  buildVariant,
  notificationDisabledPackages: [],
  notificationCapturePaused: true,
  notificationListener: false,
  // A runtime with no listener has no authorization to hold, and reports itself maximally stopped
  // rather than merely idle.
  notificationSilenceKillSwitch: true,
  notificationSilenceMode: "off",
  notificationSilenceRevision: 0,
  notificationSilenceRuleCount: 0,
  smsAllowedSenders: [],
  smsAvailable: false,
  smsCapturePaused: true,
  smsPermissionGranted: false,
  smsQueuedCount: 0,
  platform: Platform.OS,
};

/**
 * Demo builds answer every method here locally.
 *
 * The listener grant, the SMS permission and the encrypted queue are all things a demo cannot
 * arrange in front of an audience, so this is the boundary they are replaced at: everything above it
 * -- the source screens, the consent flow, the secure previews, the retained-content reads the inbox
 * depends on -- keeps calling exactly what it calls in a real build. Every demo answer comes from the
 * one stand-in in `lib/demo/device-ingress.ts`, which the device-boundary harness also installs.
 */
const RelayDeviceIngress = {
  async getCapabilities(): Promise<DeviceCapabilities> {
    if (demoModeEnabled()) {
      return { ...(await demoDeviceIngress.getCapabilities()), buildVariant };
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return unsupported;
    }

    const native = await NativeRelayDeviceIngress.getCapabilities();
    return {
      ...native,
      buildVariant,
      smsAvailable: buildVariant === buildVariants.sideload && native.smsAvailable,
    };
  },
  async getSelectableNotificationApps(): Promise<SelectableNotificationApp[]> {
    if (demoModeEnabled()) return demoDeviceIngress.getSelectableNotificationApps();
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    return normalizeNotificationAppChoices(
      await NativeRelayDeviceIngress.getSelectableNotificationApps(),
    );
  },
  async openNotificationAccessSettings(): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.openNotificationAccessSettings();
    if (Platform.OS === "android" && NativeRelayDeviceIngress !== null) {
      await NativeRelayDeviceIngress.openNotificationAccessSettings();
    }
  },
  /**
   * Whether Android currently lets Relay run without battery limits (ADR-0029).
   *
   * Read on screen mount and again when the app resumes from the prompt. Saying no leaves capture
   * and rule saving working, so this is shown as state, never used as a gate.
   */
  async isIgnoringBatteryOptimizations(): Promise<boolean> {
    if (demoModeEnabled()) return demoDeviceIngress.isIgnoringBatteryOptimizations();
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return false;
    return NativeRelayDeviceIngress.isIgnoringBatteryOptimizations();
  },
  /** Opens Android's prompt to let Relay run without battery limits; no-op off Android. */
  async openBatteryOptimizationPrompt(): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.openBatteryOptimizationPrompt();
    if (Platform.OS === "android" && NativeRelayDeviceIngress !== null) {
      await NativeRelayDeviceIngress.openBatteryOptimizationPrompt();
    }
  },
  async configureNotificationCapture(
    tenantId: string,
    disabledPackages: string[],
    paused: boolean,
  ): Promise<void> {
    if (demoModeEnabled()) {
      return demoDeviceIngress.configureNotificationCapture(tenantId, disabledPackages, paused);
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    await NativeRelayDeviceIngress.configureNotificationCapture(
      tenantId,
      disabledPackages,
      paused,
      currentCaptureGeneration(),
    );
  },
  /**
   * Reads the device's own copy of what the given captures said.
   *
   * The server keeps derived facts and destroys the encrypted original after seven days, so this is
   * what lets an item still show its content afterwards. Values are decrypted from Keystore-backed
   * storage on demand and are never written to JavaScript storage or sent anywhere.
   */
  async getRetainedCaptureContent(
    tenantId: string,
    envelopeIds: readonly string[],
  ): Promise<Record<string, RetainedCaptureContent>> {
    if (demoModeEnabled())
      return demoDeviceIngress.getRetainedCaptureContent(tenantId, envelopeIds);
    if (
      Platform.OS !== "android" ||
      NativeRelayDeviceIngress === null ||
      envelopeIds.length === 0
    ) {
      return {};
    }
    const rows = await NativeRelayDeviceIngress.getRetainedCaptureContent(
      tenantId,
      [...envelopeIds],
      currentCaptureGeneration(),
    );
    const content: Record<string, RetainedCaptureContent> = {};
    for (const [envelopeId, raw] of Object.entries(rows)) {
      const parsed = parseRetainedContent(raw);
      if (parsed !== undefined) content[envelopeId] = parsed;
    }
    return content;
  },
  /**
   * One page of permanent archived messages across every account, newest first.
   *
   * Needs no tenant and no prepared state, so it answers signed in or out. Pass `cursor = null`
   * for the newest page, then the previous page's `nextCursor` to load older messages. Every
   * archived row is returned, including incomplete, unreadable, derived-only and too-large ones;
   * rows are never skipped or deleted on read failure. Returns an empty page on platforms or demo
   * builds with no archive.
   */
  async getArchivePage(
    cursor: ArchiveCursor | null = null,
    limit = 50,
    dateBounds: { fromCapturedAt?: number; toCapturedAt?: number } = {},
    quietOnly = false,
  ): Promise<ArchivePage> {
    if (demoModeEnabled()) return { hasMore: false, items: [], nextCursor: null };
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { hasMore: false, items: [], nextCursor: null };
    }
    const page = await NativeRelayDeviceIngress.getArchivePage(
      cursor?.beforeCapturedAt ?? null,
      cursor?.beforeProfileId ?? null,
      cursor?.beforeId ?? null,
      limit,
      dateBounds.fromCapturedAt ?? null,
      dateBounds.toCapturedAt ?? null,
      quietOnly,
    );
    const items = page.items;
    const last = items.at(-1);
    return {
      hasMore: page.hasMore,
      items,
      nextCursor:
        page.hasMore && last !== undefined
          ? {
              beforeCapturedAt: last.capturedAt,
              beforeProfileId: last.profileId,
              beforeId: last.id,
            }
          : null,
    };
  },
  /**
   * One page of archive metadata across every account for derivation, with nothing decrypted.
   *
   * The derivation pass checks which rows are already derived at the current versions against this
   * page, then asks for envelopes only for the rest.
   */
  async getArchiveMetadataPage(
    cursor: ArchiveCursor | null = null,
    limit = 200,
  ): Promise<ArchiveMetadataPage> {
    if (demoModeEnabled()) return { hasMore: false, items: [], nextCursor: null };
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { hasMore: false, items: [], nextCursor: null };
    }
    const page = await NativeRelayDeviceIngress.getArchiveMetadataPage(
      cursor?.beforeCapturedAt ?? null,
      cursor?.beforeProfileId ?? null,
      cursor?.beforeId ?? null,
      limit,
    );
    const items = page.items;
    const last = items.at(-1);
    return {
      hasMore: page.hasMore,
      items,
      nextCursor:
        page.hasMore && last !== undefined
          ? {
              beforeCapturedAt: last.capturedAt,
              beforeProfileId: last.profileId,
              beforeId: last.id,
            }
          : null,
    };
  },
  /**
   * Decrypts envelopes only for the chosen archive rows across every account.
   * A row without a readable envelope omits `envelopeJson` rather than failing the batch.
   */
  async getArchiveEnvelopes(
    entries: readonly ArchiveEnvelopeRequest[],
  ): Promise<ArchiveEnvelopeItem[]> {
    if (entries.length === 0) return [];
    if (demoModeEnabled()) return [];
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    return NativeRelayDeviceIngress.getArchiveEnvelopes(
      entries.map((entry) => ({ id: entry.id, profileId: entry.profileId })),
    );
  },
  /** Records archive placeholders for derived-only local rows, leaving captures untouched. */
  async recordDerivedOnlyArchiveEntries(
    entries: readonly DerivedArchivePlaceholder[],
  ): Promise<void> {
    if (entries.length === 0) return;
    if (demoModeEnabled()) return;
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    await NativeRelayDeviceIngress.recordDerivedOnlyArchiveEntries([...entries]);
  },
  /** Reads one archived message by profile and archive id, with no account required. */
  async getArchiveItem(profileId: string, id: string): Promise<ArchiveReadItem | null> {
    if (demoModeEnabled()) return null;
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return null;
    return NativeRelayDeviceIngress.getArchiveItem(profileId, id);
  },
  /** Decrypts only the chosen archive rows for a filtered inbox page. */
  async getArchiveItems(entries: readonly ArchiveEnvelopeRequest[]): Promise<ArchiveReadItem[]> {
    if (entries.length === 0) return [];
    if (demoModeEnabled()) return [];
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    return NativeRelayDeviceIngress.getArchiveItems(
      entries.map((entry) => ({ id: entry.id, profileId: entry.profileId })),
    );
  },
  /** One inbox metadata page without decrypting, narrowed in SQL by date, quiet and source kind. */
  async getArchiveInboxMetadataPage(
    cursor: ArchiveCursor | null = null,
    limit = 200,
    options: {
      fromCapturedAt?: number | undefined;
      toCapturedAt?: number | undefined;
      quietOnly?: boolean | undefined;
      sourceKind?: string | undefined;
    } = {},
  ): Promise<{
    items: ArchiveInboxMetadataItem[];
    nextCursor: ArchiveCursor | null;
    hasMore: boolean;
  }> {
    if (demoModeEnabled()) return { hasMore: false, items: [], nextCursor: null };
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { hasMore: false, items: [], nextCursor: null };
    }
    const page = await NativeRelayDeviceIngress.getArchiveInboxMetadataPage(
      cursor?.beforeCapturedAt ?? null,
      cursor?.beforeProfileId ?? null,
      cursor?.beforeId ?? null,
      limit,
      options.fromCapturedAt ?? null,
      options.toCapturedAt ?? null,
      options.quietOnly === true,
      options.sourceKind ?? null,
    );
    const items = page.items;
    const last = items.at(-1);
    return {
      hasMore: page.hasMore,
      items,
      nextCursor:
        page.hasMore && last !== undefined
          ? {
              beforeCapturedAt: last.capturedAt,
              beforeProfileId: last.profileId,
              beforeId: last.id,
            }
          : null,
    };
  },
  /**
   * Metadata for every archived copy sharing repeat keys inside a captured-at window.
   *
   * Metadata only: no blob is read or decrypted, and the caller groups by key and local day.
   */
  async getArchiveInboxGroupMetadata(
    repeatKeys: readonly string[],
    fromCapturedAt: number,
    toCapturedAt: number,
  ): Promise<{ items: ArchiveInboxMetadataItem[] }> {
    if (repeatKeys.length === 0 || demoModeEnabled()) return { items: [] };
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return { items: [] };
    if (typeof NativeRelayDeviceIngress.getArchiveInboxGroupMetadata !== "function") {
      return { items: [] };
    }
    return NativeRelayDeviceIngress.getArchiveInboxGroupMetadata(
      [...repeatKeys],
      fromCapturedAt,
      toCapturedAt,
    );
  },
  /**
   * Backfills the opaque repeat key on legacy complete rows in small keyset pages.
   *
   * Only `repeat_key` is written. A row that cannot be parsed or decrypted is skipped by the
   * native cursor, never deleted or rewritten.
   */
  async backfillRepeatKeys(
    cursor: ArchiveCursor | null,
    limit = 50,
  ): Promise<RepeatKeyBackfillPage> {
    if (demoModeEnabled()) {
      return { processed: 0, updated: 0, hasMore: false, nextCursor: null };
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { processed: 0, updated: 0, hasMore: false, nextCursor: null };
    }
    if (typeof NativeRelayDeviceIngress.backfillRepeatKeys !== "function") {
      return { processed: 0, updated: 0, hasMore: false, nextCursor: null };
    }
    const page = await NativeRelayDeviceIngress.backfillRepeatKeys(
      cursor?.beforeCapturedAt ?? null,
      cursor?.beforeProfileId ?? null,
      cursor?.beforeId ?? null,
      limit,
    );
    const nextCursor =
      page.hasMore &&
      page.nextBeforeCapturedAt !== undefined &&
      page.nextBeforeProfileId !== undefined &&
      page.nextBeforeId !== undefined
        ? {
            beforeCapturedAt: page.nextBeforeCapturedAt,
            beforeProfileId: page.nextBeforeProfileId,
            beforeId: page.nextBeforeId,
          }
        : null;
    return {
      processed: page.processed,
      updated: page.updated,
      hasMore: page.hasMore,
      nextCursor,
    };
  },
  /** Count of listable archive rows across every profile, for exact unfiled totals. */
  async getArchiveVisibleCount(
    options: {
      fromCapturedAt?: number | undefined;
      toCapturedAt?: number | undefined;
      sourceKind?: string | undefined;
    } = {},
  ): Promise<number> {
    if (demoModeEnabled()) return 0;
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return 0;
    return NativeRelayDeviceIngress.getArchiveVisibleCount(
      options.fromCapturedAt ?? null,
      options.toCapturedAt ?? null,
      options.sourceKind ?? null,
    );
  },
  /** Keys of group summaries hidden by a captured child, so totals exclude the same rows. */
  async getArchiveHiddenSummaryKeys(): Promise<ArchiveEnvelopeRequest[]> {
    if (demoModeEnabled()) return [];
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    return NativeRelayDeviceIngress.getArchiveHiddenSummaryKeys();
  },
  /** Free disk space and the low-space warning threshold used by the inbox. */
  async getStorageStatus(): Promise<DeviceStorageStatus> {
    if (demoModeEnabled()) return demoDeviceIngress.getStorageStatus();
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { freeBytes: 0, lowSpace: false, relayBytes: 0, writeReserveBytes: 0 };
    }
    return NativeRelayDeviceIngress.getStorageStatus();
  },
  /** Real app icons by package name as small PNG data URIs, read on the phone only. */
  async getApplicationIcons(packageNames: readonly string[]): Promise<Record<string, string>> {
    if (packageNames.length === 0) return {};
    if (demoModeEnabled()) return demoDeviceIngress.getApplicationIcons(packageNames);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return {};
    return NativeRelayDeviceIngress.getApplicationIcons([...packageNames]);
  },
  /** The phone's default SMS app package, for the Texts icon. */
  async getDefaultSmsPackageName(): Promise<string | undefined> {
    if (demoModeEnabled()) return demoDeviceIngress.getDefaultSmsPackageName();
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return undefined;
    return (await NativeRelayDeviceIngress.getDefaultSmsPackageName()) ?? undefined;
  },
  /**
   * Whether the app that sent a message can be opened, without opening it.
   *
   * Notification messages resolve to the app's package; texts resolve to the phone's default SMS
   * app. Missing apps and packages with no launch screen come back as `unavailable` so the message
   * screen can hide the button rather than fail when tapped.
   */
  async resolveSourceApp(target: SourceAppTarget): Promise<SourceAppResolution> {
    if (demoModeEnabled()) return demoDeviceIngress.resolveSourceApp(target);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { status: "unavailable", reason: "unsupported-platform" };
    }
    try {
      return await NativeRelayDeviceIngress.resolveSourceApp(
        target.sourceKind,
        target.applicationId ?? null,
      );
    } catch (error: unknown) {
      logMobileError("device.resolve_source_app_failed", error, {
        code: "SOURCE_APP_RESOLVE_FAILED",
        integration: "relay-device-ingress",
        operation: "resolveSourceApp",
      });
      return { status: "unavailable", reason: "launch-failed" };
    }
  },
  /** Opens the app that sent a message, or says clearly why it could not. */
  async openSourceApp(target: SourceAppTarget): Promise<SourceAppOpenResult> {
    if (demoModeEnabled()) return demoDeviceIngress.openSourceApp(target);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { status: "unavailable", reason: "unsupported-platform" };
    }
    try {
      return await NativeRelayDeviceIngress.openSourceApp(
        target.sourceKind,
        target.applicationId ?? null,
      );
    } catch (error: unknown) {
      logMobileError("device.open_source_app_failed", error, {
        code: "SOURCE_APP_OPEN_FAILED",
        integration: "relay-device-ingress",
        operation: "openSourceApp",
      });
      return { status: "unavailable", reason: "launch-failed" };
    }
  },
  /**
   * Opens Android's own notification settings for one application.
   *
   * The only thing on the device that can stop that application ringing, and Relay is not it: a
   * listener hears about a notification after the system has already alerted. Where Relay cannot
   * act, it hands the person the switch that can.
   */
  async openApplicationNotificationSettings(packageName: string): Promise<void> {
    if (demoModeEnabled()) {
      return demoDeviceIngress.openApplicationNotificationSettings(packageName);
    }
    if (Platform.OS === "android" && NativeRelayDeviceIngress !== null) {
      await NativeRelayDeviceIngress.openApplicationNotificationSettings(packageName);
    }
  },
  /**
   * Caches the authorization the database granted, for services that run with the app dead.
   *
   * Validated here before it is written and again natively when it is read. The second check is not
   * redundant: the services that act on it have no caller to reject a bad snapshot back to, and the
   * act they perform cannot be undone.
   */
  async configureNotificationSilence(
    tenantId: string,
    snapshot: NotificationSilenceSnapshot,
  ): Promise<void> {
    const parsed = notificationSilenceSnapshotSchema.parse(snapshot);
    const json = JSON.stringify(parsed);
    if (demoModeEnabled()) {
      return demoDeviceIngress.configureNotificationSilence(tenantId, json, parsed.revision);
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    await NativeRelayDeviceIngress.configureNotificationSilence(
      tenantId,
      json,
      parsed.revision,
      currentCaptureGeneration(),
    );
  },
  /** The stop. One boolean, no recompilation, nothing that waits on the network. */
  async setNotificationSilenceKillSwitch(tenantId: string, engaged: boolean): Promise<void> {
    if (demoModeEnabled()) {
      return demoDeviceIngress.setNotificationSilenceKillSwitch(tenantId, engaged);
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    await NativeRelayDeviceIngress.setNotificationSilenceKillSwitch(
      tenantId,
      engaged,
      currentCaptureGeneration(),
    );
  },
  /**
   * What the device decided, newest first.
   *
   * Rows are parsed through the wire contract and an unreadable one is dropped rather than shown,
   * because the review these feed is the evidence a person authorizes an irreversible capability on.
   */
  async getNotificationSilenceOutcomes(
    tenantId: string,
    limit = SILENCE_OUTCOME_LIMIT,
  ): Promise<NotificationSilenceOutcome[]> {
    const rows = demoModeEnabled()
      ? await demoDeviceIngress.getNotificationSilenceOutcomes(tenantId, limit)
      : Platform.OS !== "android" || NativeRelayDeviceIngress === null
        ? []
        : await NativeRelayDeviceIngress.getNotificationSilenceOutcomes(
            tenantId,
            limit,
            currentCaptureGeneration(),
          );
    return rows.flatMap((row) => parseSilenceOutcome(row) ?? []);
  },
  /**
   * Calls back the moment a capture lands in the queue, so a running app can deliver it at once.
   *
   * Capture was always immediate; delivery waited for a resume or the fifteen-minute background
   * task, which with the app open in front of a reader was pure latency. Returns a no-op unsubscribe
   * where there is no native module -- web, demo, iOS -- so a caller never branches on platform.
   *
   * The payload names the kind of capture and nothing else. Everything about it is already in the
   * encrypted queue the sync pass reads.
   */
  addCaptureListener(handler: (event: CaptureEnqueuedEvent) => void): () => void {
    if (demoModeEnabled() || Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return () => undefined;
    }
    const subscription = NativeRelayDeviceIngress.addListener("onCaptureEnqueued", handler);
    return () => {
      subscription.remove();
    };
  },
  /**
   * The notifications waiting on a model, for the pass that can ask one.
   *
   * Empty on anything but a prepared Android device, and empty while quieting is off or stopped --
   * the device decides that, not this, so a candidate is never offered under a stop. Demo mode has
   * no shade to act on, so it has nothing pending either.
   */
  async getPendingNotificationSilences(
    tenantId: string,
    limit = PENDING_SILENCE_LIMIT,
  ): Promise<NativePendingSilence[]> {
    if (demoModeEnabled()) return [];
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    return NativeRelayDeviceIngress.getPendingNotificationSilences(
      tenantId,
      limit,
      currentCaptureGeneration(),
    );
  },
  /**
   * Hands the device a model's answer about one candidate.
   *
   * `matched` is an input and not the decision. The device re-reads the rule, the stop and the
   * application scope before it touches a notification, so this call cannot authorize anything the
   * reader has not -- see `resolvePendingSilences`. The returned verdict is what was recorded;
   * `undefined` means the candidate was already resolved, expired, or cleared.
   */
  async resolveNotificationSilence(
    tenantId: string,
    envelopeId: string,
    matched: boolean,
  ): Promise<NotificationSilenceDecision | undefined> {
    if (demoModeEnabled()) return undefined;
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return undefined;
    const decision = await NativeRelayDeviceIngress.resolveNotificationSilence(
      tenantId,
      envelopeId,
      matched,
      currentCaptureGeneration(),
    );
    if (decision === null) return undefined;
    const parsed = notificationSilenceDecisionSchema.safeParse(decision);
    return parsed.success ? parsed.data : undefined;
  },
  /** The observation counts the enable transition records as its evidence. */
  async getNotificationSilenceCounts(
    tenantId: string,
    filterRuleId: string,
    since: number,
  ): Promise<{ matched: number; observed: number }> {
    if (demoModeEnabled()) {
      return demoDeviceIngress.getNotificationSilenceCounts(tenantId, filterRuleId, since);
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) {
      return { matched: 0, observed: 0 };
    }
    return NativeRelayDeviceIngress.getNotificationSilenceCounts(
      tenantId,
      filterRuleId,
      since,
      currentCaptureGeneration(),
    );
  },
  async prepareNotificationCaptureState(
    tenantId: string | undefined,
    cleanupTenantId: string | undefined,
    generation: number,
  ): Promise<void> {
    if (demoModeEnabled()) {
      preparedCaptureGeneration = generation;
      await demoDeviceIngress.prepareNotificationCaptureState(
        tenantId,
        cleanupTenantId,
        generation,
      );
      return;
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    try {
      await NativeRelayDeviceIngress.prepareNotificationCaptureState(
        tenantId ?? null,
        cleanupTenantId ?? null,
        generation,
      );
    } catch (error: unknown) {
      if (isStorageFullError(error)) {
        throw new AppError("Phone storage is full", {
          category: "database",
          cause: error,
          code: DEVICE_STORAGE_FULL_CODE,
          integration: "relay-device-ingress",
          operation: "prepareNotificationCaptureState",
          retryable: true,
        });
      }
      throw error;
    }
    if (preparedCaptureGeneration === undefined || generation > preparedCaptureGeneration) {
      preparedCaptureGeneration = generation;
    }
  },
  async requestSmsPermissions(): Promise<boolean> {
    if (demoModeEnabled()) return demoDeviceIngress.requestSmsPermissions();
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return false;
    const capabilities = await this.getCapabilities();
    if (!capabilities.smsAvailable) return false;
    const results = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.READ_SMS,
      PermissionsAndroid.PERMISSIONS.RECEIVE_SMS,
    ]);
    return (
      results[PermissionsAndroid.PERMISSIONS.READ_SMS] === PermissionsAndroid.RESULTS.GRANTED &&
      results[PermissionsAndroid.PERMISSIONS.RECEIVE_SMS] === PermissionsAndroid.RESULTS.GRANTED
    );
  },
  async configureSmsCapture(
    tenantId: string,
    allowedSenders: string[],
    paused: boolean,
  ): Promise<void> {
    if (demoModeEnabled()) {
      return demoDeviceIngress.configureSmsCapture(tenantId, allowedSenders, paused);
    }
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    await NativeRelayDeviceIngress.configureSmsCapture(
      tenantId,
      allowedSenders,
      paused,
      currentCaptureGeneration(),
    );
  },
  async pickSmsSender(): Promise<SmsSenderChoice | undefined> {
    if (demoModeEnabled()) return demoDeviceIngress.pickSmsSender();
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return undefined;
    return (await NativeRelayDeviceIngress.pickSmsSender()) ?? undefined;
  },
  async syncSmsInbox(tenantId: string): Promise<number> {
    if (demoModeEnabled()) return demoDeviceIngress.syncSmsInbox(tenantId);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return 0;
    return NativeRelayDeviceIngress.syncSmsInbox(tenantId, currentCaptureGeneration());
  },
  async deleteQueuedSms(tenantId: string): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.deleteQueuedSms(tenantId);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    await NativeRelayDeviceIngress.deleteQueuedSms(tenantId, currentCaptureGeneration());
  },
  async enqueueCapture(tenantId: string, envelope: IngressEnvelope): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.enqueueCapture(tenantId, envelope);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    const parsed = ingressEnvelopeSchema.parse(envelope);
    if (parsed.source.kind !== "notification" && parsed.source.kind !== "sms") {
      throw new Error("device_capture_source_invalid");
    }
    await NativeRelayDeviceIngress.enqueueCapture(
      tenantId,
      parsed.id,
      parsed.source.kind,
      Date.parse(parsed.capturedAt),
      JSON.stringify(parsed),
      currentCaptureGeneration(),
    );
  },
  async getReadyCaptures(tenantId: string, now = Date.now()) {
    if (demoModeEnabled()) return demoDeviceIngress.getReadyCaptures(tenantId, now);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    const rows = await NativeRelayDeviceIngress.getReadyCaptures(
      tenantId,
      now,
      currentCaptureGeneration(),
    );
    return rows.map((row) => ({
      attempts: row.attempts,
      envelope: ingressEnvelopeSchema.parse(JSON.parse(row.envelopeJson)),
    }));
  },
  async getNotificationCapturePreviews(
    tenantId: string,
    now = Date.now(),
  ): Promise<NotificationCapturePreview[]> {
    if (demoModeEnabled()) return demoDeviceIngress.getNotificationCapturePreviews(tenantId, now);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    return NativeRelayDeviceIngress.getNotificationCapturePreviews(
      tenantId,
      now,
      currentCaptureGeneration(),
    );
  },
  async getSmsCapturePreviews(tenantId: string, now = Date.now()): Promise<SmsCapturePreview[]> {
    if (demoModeEnabled()) return demoDeviceIngress.getSmsCapturePreviews(tenantId, now);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    return NativeRelayDeviceIngress.getSmsCapturePreviews(
      tenantId,
      now,
      currentCaptureGeneration(),
    );
  },
  async setCapturePreviewSecure(enabled: boolean): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.setCapturePreviewSecure(enabled);
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return;
    await NativeRelayDeviceIngress.setCapturePreviewSecure(enabled);
  },
  async acknowledgeCapture(tenantId: string, envelopeId: string): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.acknowledgeCapture(tenantId, envelopeId);
    await NativeRelayDeviceIngress?.acknowledgeCapture(
      tenantId,
      envelopeId,
      currentCaptureGeneration(),
    );
  },
  async failCapture(tenantId: string, envelopeId: string, terminal: boolean): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.failCapture(tenantId, envelopeId, terminal);
    await NativeRelayDeviceIngress?.failCapture(
      tenantId,
      envelopeId,
      terminal,
      currentCaptureGeneration(),
    );
  },
  async clearCaptureQueue(tenantId: string): Promise<void> {
    if (demoModeEnabled()) return demoDeviceIngress.clearCaptureQueue(tenantId);
    if (NativeRelayDeviceIngress === null) return;
    const generation = currentCaptureGeneration();
    await NativeRelayDeviceIngress.clearCaptureQueue(tenantId, generation);
    if (preparedCaptureGeneration === generation) preparedCaptureGeneration = undefined;
  },
  async clearAllCaptureData(): Promise<string[]> {
    if (demoModeEnabled()) return demoDeviceIngress.clearAllCaptureData();
    if (Platform.OS !== "android" || NativeRelayDeviceIngress === null) return [];
    const tenants = await NativeRelayDeviceIngress.clearAllCaptureData();
    preparedCaptureGeneration = undefined;
    return tenants;
  },
};

export default RelayDeviceIngress;
