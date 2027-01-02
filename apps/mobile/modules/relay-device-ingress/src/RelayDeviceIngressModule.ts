import { requireOptionalNativeModule } from "expo";

import type { NotificationSilenceMode } from "@relay/contracts";

export type NativeDeviceCapabilities = {
  notificationDisabledPackages: string[];
  notificationCapturePaused: boolean;
  notificationListener: boolean;
  notificationSilenceKillSwitch: boolean;
  notificationSilenceMode: NotificationSilenceMode;
  notificationSilenceRevision: number;
  notificationSilenceRuleCount: number;
  smsAllowedSenders: string[];
  smsAvailable: boolean;
  smsCapturePaused: boolean;
  smsPermissionGranted: boolean;
  smsQueuedCount: number;
  platform: string;
};

export type SelectableNotificationApp = {
  label: string;
  packageName: string;
};

export type NotificationCapturePreview = {
  applicationId?: string;
  attempts: number;
  body?: string;
  capturedAt: string;
  envelopeId: string;
  sender?: string;
  subject?: string;
};

export type SmsCapturePreview = {
  attempts: number;
  body?: string;
  capturedAt: string;
  envelopeId: string;
  sender?: string;
};

export type SmsSenderChoice = {
  label: string;
  sender: string;
};

/** Why the app that sent a message cannot be opened. UI hides or explains instead of failing. */
export type SourceAppUnavailableReason =
  | "unsupported-source"
  | "missing-app"
  | "no-launch-screen"
  | "launch-failed"
  | "unsupported-platform";

/** Which app would open for a message, or why none can. */
export type SourceAppResolution =
  | { status: "available"; packageName: string }
  | { status: "unavailable"; reason: SourceAppUnavailableReason };

/** Result of trying to open the app that sent a message. */
export type SourceAppOpenResult =
  | { status: "opened"; packageName: string }
  | { status: "unavailable"; reason: SourceAppUnavailableReason };

/** What a message records about its source app. */
export type SourceAppTarget = {
  sourceKind: string;
  applicationId?: string | null;
};

/** One content-free verdict from the device's own silencing ledger. */
export type NativeSilenceOutcome = {
  applicationId: string;
  decidedAt: number;
  decision: string;
  envelopeId: string;
  filterRuleId?: string;
  /** Never set natively. A caller joins it from retained capture content for display. */
  subject?: string;
};

/**
 * One notification whose rule is still waiting on a model.
 *
 * `filterRuleId` is required, unlike on a recorded outcome: a candidate that names no rule cannot be
 * resolved against one, and the device omits such a row rather than offering work that cannot finish.
 */
export type NativePendingSilence = {
  applicationId: string;
  decidedAt: number;
  envelopeId: string;
  filterRuleId: string;
};

/**
 * One message read from the permanent archive, as the inbox pages through it.
 *
 * `capturedAt` is epoch milliseconds so the cursor never loses precision to ISO formatting.
 * `status` is the only state the UI must render: complete has both the saved envelope and content;
 * incomplete is a migrated queue-only or content-only row and keeps whatever fields exist;
 * unreadable means the row is present but could not decrypt or parse and is never deleted;
 * too-large means the row is saved intact but too big to display safely, so the inbox must not
 * present it as damaged; derived-only is a migrated derived row whose original text is unavailable.
 */
export type ArchiveReadStatus =
  "complete" | "incomplete" | "unreadable" | "derived-only" | "too-large";

export type ArchiveReadItem = {
  id: string;
  /** The local profile (legacy tenant id) that owns this archive row. */
  profileId: string;
  sourceKind: string;
  capturedAt: number;
  applicationId?: string;
  /** Group or conversation name Android supplied for a chat notification, when absent from upload. */
  conversationTitle?: string;
  sender?: string;
  subject?: string;
  body?: string;
  occurredAt?: string;
  status: ArchiveReadStatus;
  /** True only when a recorded quiet decision for this row was dismissed or snoozed. */
  quiet: boolean;
  /** Opaque versioned grouping key for identical complete rows; absent until captured or backfilled. */
  repeatKey?: string;
};

export type ArchiveCursor = {
  beforeCapturedAt: number;
  beforeProfileId: string;
  beforeId: string;
};

export type ArchivePage = {
  items: ArchiveReadItem[];
  nextCursor: ArchiveCursor | null;
  hasMore: boolean;
};

/** One archive metadata row for the derivation pass. Nothing is decrypted to produce this. */
export type ArchiveMetadataItem = {
  id: string;
  profileId: string;
  sourceKind: string;
  capturedAt: number;
  status: ArchiveReadStatus;
};

export type ArchiveMetadataPage = {
  items: ArchiveMetadataItem[];
  nextCursor: ArchiveCursor | null;
  hasMore: boolean;
};

/** One inbox metadata row, read without blobs or decryption, with recorded quiet state. */
export type ArchiveInboxMetadataItem = {
  id: string;
  profileId: string;
  sourceKind: string;
  capturedAt: number;
  status: ArchiveReadStatus;
  quiet: boolean;
  repeatKey?: string;
};

/** One page of repeat-key backfill work on legacy rows; only repeat_key is written. */
export type RepeatKeyBackfillPage = {
  processed: number;
  updated: number;
  hasMore: boolean;
  nextCursor: ArchiveCursor | null;
};

/** One archive row whose envelope should be decrypted for the derivation pass. */
export type ArchiveEnvelopeRequest = {
  id: string;
  profileId: string;
};

/** One archive envelope for the derivation pass. No envelope means the row has none readable. */
export type ArchiveEnvelopeItem = {
  id: string;
  profileId: string;
  sourceKind: string;
  capturedAt: number;
  status: ArchiveReadStatus;
  envelopeJson?: string;
};

/** A derived local row recorded as an archive placeholder so it stays listable. */
export type DerivedArchivePlaceholder = {
  profileId: string;
  id: string;
  sourceKind: string;
  capturedAt: number;
};

export type DeviceStorageStatus = {
  freeBytes: number;
  lowSpace: boolean;
  writeReserveBytes: number;
  /** Bytes held by Relay's own databases and their sidecars on this phone. */
  relayBytes: number;
};

/** What the listener reports the moment a capture lands in the queue. Never capture content. */
export type CaptureEnqueuedEvent = { sourceKind: string };

type RelayDeviceIngressNativeModule = {
  addListener(
    event: "onCaptureEnqueued",
    handler: (payload: CaptureEnqueuedEvent) => void,
  ): { remove: () => void };
  getCapabilities(): Promise<NativeDeviceCapabilities>;
  getSelectableNotificationApps(): Promise<SelectableNotificationApp[]>;
  openNotificationAccessSettings(): Promise<void>;
  /** Android's real battery-optimization exemption state; false off Android and in demo. */
  isIgnoringBatteryOptimizations(): Promise<boolean>;
  /** Opens Android's allow prompt (falling back to the battery list); no-op off Android. */
  openBatteryOptimizationPrompt(): Promise<void>;
  configureNotificationCapture(
    tenantId: string,
    disabledPackages: string[],
    paused: boolean,
    generation: number,
  ): Promise<void>;
  prepareNotificationCaptureState(
    tenantId: string | null,
    cleanupTenantId: string | null,
    generation: number,
  ): Promise<void>;
  configureSmsCapture(
    tenantId: string,
    allowedSenders: string[],
    paused: boolean,
    generation: number,
  ): Promise<void>;
  pickSmsSender(): Promise<SmsSenderChoice | null>;
  syncSmsInbox(tenantId: string, generation: number): Promise<number>;
  deleteQueuedSms(tenantId: string, generation: number): Promise<void>;
  enqueueCapture(
    tenantId: string,
    envelopeId: string,
    sourceKind: "notification" | "sms",
    capturedAt: number,
    envelopeJson: string,
    generation: number,
  ): Promise<void>;
  getReadyCaptures(
    tenantId: string,
    now: number,
    generation: number,
  ): Promise<Array<{ envelopeId: string; attempts: number; envelopeJson: string }>>;
  getNotificationCapturePreviews(
    tenantId: string,
    now: number,
    generation: number,
  ): Promise<NotificationCapturePreview[]>;
  getSmsCapturePreviews(
    tenantId: string,
    now: number,
    generation: number,
  ): Promise<SmsCapturePreview[]>;
  setCapturePreviewSecure(enabled: boolean): Promise<void>;
  acknowledgeCapture(tenantId: string, envelopeId: string, generation: number): Promise<void>;
  failCapture(
    tenantId: string,
    envelopeId: string,
    terminal: boolean,
    generation: number,
  ): Promise<void>;
  clearCaptureQueue(tenantId: string, generation: number): Promise<void>;
  /** Removes every capture row and key across all profiles; returns the profiles cleared. */
  clearAllCaptureData(): Promise<string[]>;
  getRetainedCaptureContent(
    tenantId: string,
    envelopeIds: string[],
    generation: number,
  ): Promise<Record<string, string>>;
  /**
   * One keyset page of the permanent archive across every profile, newest first. Pass null for the
   * first page, then the returned nextCursor's fields. Returns every row including incomplete,
   * unreadable, derived-only and too-large ones.
   */
  getArchivePage(
    beforeCapturedAt: number | null,
    beforeProfileId: string | null,
    beforeId: string | null,
    limit: number,
    fromCapturedAt: number | null,
    toCapturedAt: number | null,
    quietOnly: boolean,
  ): Promise<{ items: ArchiveReadItem[]; hasMore: boolean }>;
  /** One keyset page of archive metadata across every profile, without decrypting anything. */
  getArchiveMetadataPage(
    beforeCapturedAt: number | null,
    beforeProfileId: string | null,
    beforeId: string | null,
    limit: number,
  ): Promise<{ items: ArchiveMetadataItem[]; hasMore: boolean }>;
  /** Decrypts envelopes only for the chosen archive rows. */
  getArchiveEnvelopes(entries: ArchiveEnvelopeRequest[]): Promise<ArchiveEnvelopeItem[]>;
  /** Adds archive placeholders for derived-only local rows without overwriting captures. */
  recordDerivedOnlyArchiveEntries(entries: DerivedArchivePlaceholder[]): Promise<void>;
  /** Reads one archive row by profile and id without an account or prepared tenant. */
  getArchiveItem(profileId: string, id: string): Promise<ArchiveReadItem | null>;
  /** Decrypts only the chosen archive rows for a filtered inbox page. */
  getArchiveItems(entries: ArchiveEnvelopeRequest[]): Promise<ArchiveReadItem[]>;
  /** One inbox metadata page without decrypting, narrowed by date, quiet and source kind in SQL. */
  getArchiveInboxMetadataPage(
    beforeCapturedAt: number | null,
    beforeProfileId: string | null,
    beforeId: string | null,
    limit: number,
    fromCapturedAt: number | null,
    toCapturedAt: number | null,
    quietOnly: boolean,
    sourceKind: string | null,
  ): Promise<{ items: ArchiveInboxMetadataItem[]; hasMore: boolean }>;
  /** Metadata for every archived copy sharing repeat keys inside a captured-at window. */
  getArchiveInboxGroupMetadata(
    repeatKeys: string[],
    fromCapturedAt: number,
    toCapturedAt: number,
  ): Promise<{ items: ArchiveInboxMetadataItem[] }>;
  /** Backfills repeat_key on legacy complete rows, keyset-paged; writes no other column. */
  backfillRepeatKeys(
    beforeCapturedAt: number | null,
    beforeProfileId: string | null,
    beforeId: string | null,
    limit: number,
  ): Promise<{
    processed: number;
    updated: number;
    hasMore: boolean;
    nextBeforeCapturedAt?: number;
    nextBeforeProfileId?: string;
    nextBeforeId?: string;
  }>;
  /** Count of listable archive rows across every profile, for exact unfiled totals. */
  getArchiveVisibleCount(
    fromCapturedAt: number | null,
    toCapturedAt: number | null,
    sourceKind: string | null,
  ): Promise<number>;
  /** Keys of group summaries hidden by a captured child, so totals exclude the same rows. */
  getArchiveHiddenSummaryKeys(): Promise<ArchiveEnvelopeRequest[]>;
  getStorageStatus(): Promise<DeviceStorageStatus>;
  getApplicationIcons(packageNames: string[]): Promise<Record<string, string>>;
  getDefaultSmsPackageName(): Promise<string | null>;
  resolveSourceApp(sourceKind: string, applicationId: string | null): Promise<SourceAppResolution>;
  openSourceApp(sourceKind: string, applicationId: string | null): Promise<SourceAppOpenResult>;
  openApplicationNotificationSettings(packageName: string): Promise<void>;
  configureNotificationSilence(
    tenantId: string,
    snapshotJson: string,
    revision: number,
    generation: number,
  ): Promise<void>;
  setNotificationSilenceKillSwitch(
    tenantId: string,
    engaged: boolean,
    generation: number,
  ): Promise<void>;
  getNotificationSilenceOutcomes(
    tenantId: string,
    limit: number,
    generation: number,
  ): Promise<NativeSilenceOutcome[]>;
  getNotificationSilenceCounts(
    tenantId: string,
    filterRuleId: string,
    since: number,
    generation: number,
  ): Promise<{ matched: number; observed: number }>;
  getPendingNotificationSilences(
    tenantId: string,
    limit: number,
    generation: number,
  ): Promise<NativePendingSilence[]>;
  /**
   * Hands the device a model's answer and gets back what the device did with it.
   *
   * `matched` is an input to the decision, never the decision. The device re-reads the rule, the
   * stop and the application scope before acting, so this cannot authorize anything the reader has
   * not. `null` means the candidate was already resolved, expired, or cleared.
   */
  resolveNotificationSilence(
    tenantId: string,
    envelopeId: string,
    matched: boolean,
    generation: number,
  ): Promise<string | null>;
};

export default requireOptionalNativeModule<RelayDeviceIngressNativeModule>("RelayDeviceIngress");
