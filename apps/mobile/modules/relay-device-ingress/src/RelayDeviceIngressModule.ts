import { requireOptionalNativeModule } from "expo";

import type { NotificationSilenceMode } from "@relay/contracts";

export type NativeDeviceCapabilities = {
  notificationAllowedPackages: string[];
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
 * derived-only is a migrated derived row whose original text is unavailable.
 */
export type ArchiveReadStatus = "complete" | "incomplete" | "unreadable" | "derived-only";

export type ArchiveReadItem = {
  id: string;
  sourceKind: string;
  capturedAt: number;
  applicationId?: string;
  sender?: string;
  subject?: string;
  body?: string;
  occurredAt?: string;
  status: ArchiveReadStatus;
};

export type ArchiveCursor = { beforeCapturedAt: number; beforeId: string };

export type ArchivePage = {
  items: ArchiveReadItem[];
  nextCursor: ArchiveCursor | null;
  hasMore: boolean;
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
  configureNotificationCapture(
    tenantId: string,
    allowedPackages: string[],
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
  getRetainedCaptureContent(
    tenantId: string,
    envelopeIds: string[],
    generation: number,
  ): Promise<Record<string, string>>;
  /**
   * One keyset page of the permanent archive, newest first. Pass null for the first page, then
   * the returned nextCursor's fields. Returns every row including incomplete and unreadable ones.
   */
  getArchivePage(
    tenantId: string,
    beforeCapturedAt: number | null,
    beforeId: string | null,
    limit: number,
    generation: number,
  ): Promise<{ items: ArchiveReadItem[]; hasMore: boolean }>;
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
