import type { FilterCompileRequest, NotificationSilenceSnapshot } from "@relay/contracts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as SilenceApi from "@/features/silence/api/silence";
import type * as Observability from "@/lib/observability";
import type { SilenceAuthorization } from "@/lib/notification-silence";

vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android" },
}));
vi.mock("@/features/device-capture/hooks/useDeviceCaptureCapabilities", () => ({
  useDeviceCaptureMode: () => ({ tenantId: undefined }),
}));
const openLocalStore = vi.hoisted(() => vi.fn());
const saveLocalFilterRule = vi.hoisted(() => vi.fn());
const deleteLocalFilterRule = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/lib/local-store", () => ({
  deleteLocalFilterRule,
  listLocalFilterRevisions: vi.fn(),
  localStoreSupported: () => false,
  openLocalStore,
  saveLocalFilterRule,
}));
const runLocalFilingPass = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
vi.mock("@/lib/local-filing", () => ({ runLocalFilingPass }));
const syncLocalSortingTaskRegistration = vi.hoisted(() =>
  vi.fn<() => Promise<void>>(() => Promise.resolve()),
);
vi.mock("@/lib/background-capture-sync", () => ({ syncLocalSortingTaskRegistration }));

const logMobileError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof Observability>()),
  logMobileError,
}));

const configureNotificationSilence = vi.hoisted(() =>
  vi.fn<(tenantId: string, snapshot: NotificationSilenceSnapshot) => Promise<void>>(() =>
    Promise.resolve(),
  ),
);
const configureNotificationCapture = vi.hoisted(() =>
  vi.fn<(tenantId: string, disabledPackages: string[], paused: boolean) => Promise<void>>(() =>
    Promise.resolve(),
  ),
);
const getCapabilities = vi.hoisted(() =>
  vi.fn<
    () => Promise<{ notificationCapturePaused: boolean; notificationDisabledPackages: string[] }>
  >(),
);
const isIgnoringBatteryOptimizations = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("@/modules/relay-device-ingress", () => ({
  default: {
    configureNotificationCapture,
    configureNotificationSilence,
    getCapabilities,
    isIgnoringBatteryOptimizations,
  },
  SILENCE_OUTCOME_LIMIT: 200,
}));

const listSilenceAuthorizations = vi.hoisted(() => vi.fn<() => Promise<SilenceAuthorization[]>>());
vi.mock("@/features/silence/api/silence", async (importOriginal) => ({
  ...(await importOriginal<typeof SilenceApi>()),
  listSilenceAuthorizations,
  readDismissalSettings: () => Promise.resolve(false),
}));

const saveFilterRule = vi.hoisted(() => vi.fn());
vi.mock("../api/filters", () => ({ listFilterRevisions: vi.fn(), saveFilterRule }));

const { deleteLocalRuleRevision, saveLocalRuleRevision, saveRuleRevision } =
  await import("./useFilterRules");
const { publishSilenceSnapshot } = await import("@/features/silence/api/silenceSnapshot");

const TENANT = "70000000-0000-4000-8000-000000000001";
const SERIES = "6f1a2b3c-4d5e-4f60-8a91-b2c3d4e5f600";
const client = {} as SupabaseClient;

const plan = {
  compilerVersion: 1,
  deterministic: { field: "source.applicationId", operator: "equals", value: "com.android.shell" },
  intent: "subject contains relay-qa",
  schemaVersion: 1,
};

/** A rule set to clear, authorized directly from Quiet. */
const clearing: SilenceAuthorization = {
  action: "dismiss",
  authorized: true,
  dryRunCompletedAt: undefined,
  dryRunStartedAt: undefined,
  enabled: true,
  id: "7f1a2b3c-4d5e-4f60-8a91-b2c3d4e5f607",
  name: "QA pings",
  plan,
  seriesId: SERIES,
  version: 1,
};

function request(overrides: Partial<FilterCompileRequest>): FilterCompileRequest {
  return {
    categoryId: null,
    enabled: true,
    intent: plan.intent,
    name: clearing.name,
    ...overrides,
  };
}

function published(): NotificationSilenceSnapshot[] {
  return configureNotificationSilence.mock.calls.map(([, snapshot]) => snapshot);
}

beforeEach(() => {
  vi.clearAllMocks();
  listSilenceAuthorizations.mockResolvedValue([clearing]);
  saveFilterRule.mockResolvedValue({ rule: { enabled: true, plan } });
  saveLocalFilterRule.mockResolvedValue({ rule: { enabled: true, plan } });
  getCapabilities.mockResolvedValue({
    notificationCapturePaused: false,
    notificationDisabledPackages: [],
  });
});

// #251: the phone kept acting on a rule paused here until someone opened Quiet, which was the only
// thing that ever updated the device. Nothing below mounts Quiet or its hook.
describe("saving a rule from Rules", () => {
  // Otherwise every "no rules on the device" below would pass for the wrong reason.
  it("starts from a rule the device would act on", async () => {
    await publishSilenceSnapshot(client, TENANT);
    expect(published()[0]?.mode).toBe("enforcing");
    expect(published()[0]?.rules[0]?.action).toBe("dismiss");
  });

  it("takes a paused rule off the device before the save is sent", async () => {
    await saveRuleRevision(
      client,
      TENANT,
      "token",
      request({ enabled: false, expectedVersion: 1, seriesId: SERIES }),
    );

    expect(published()).toHaveLength(1);
    expect(published()[0]?.rules).toStrictEqual([]);
    expect(published()[0]?.mode).toBe("off");
    expect(configureNotificationSilence.mock.invocationCallOrder[0]).toBeLessThan(
      saveFilterRule.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("leaves the device with less than the server when an edit fails to save", async () => {
    saveFilterRule.mockRejectedValue(new Error("pipeline timed out"));
    await expect(
      saveRuleRevision(
        client,
        TENANT,
        "token",
        request({ expectedVersion: 1, intent: "subject contains qa", seriesId: SERIES }),
      ),
    ).rejects.toThrow("pipeline timed out");

    // The server still authorizes v1; the phone no longer acts on it.
    expect(published()).toHaveLength(1);
    expect(published()[0]?.rules).toStrictEqual([]);
  });

  it("does not touch the device's quiet rules for a new rule", async () => {
    await saveRuleRevision(client, TENANT, "token", request({}));
    expect(configureNotificationSilence).not.toHaveBeenCalled();
    expect(saveFilterRule).toHaveBeenCalledOnce();
    expect(configureNotificationCapture).not.toHaveBeenCalled();
  });

  it("turns a turned-off app back on when a saved rule names it", async () => {
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: false,
      notificationDisabledPackages: ["com.android.shell", "com.example.other"],
    });

    await saveRuleRevision(client, TENANT, "token", request({}));

    expect(configureNotificationCapture).toHaveBeenCalledWith(TENANT, ["com.example.other"], false);
  });

  it("keeps an explicit capture pause when turning a named app back on", async () => {
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: true,
      notificationDisabledPackages: ["com.android.shell"],
    });

    await saveRuleRevision(client, TENANT, "token", request({}));

    expect(configureNotificationCapture).toHaveBeenCalledWith(TENANT, [], true);
  });

  it("does not rewrite capture settings when the named app is already on", async () => {
    await saveRuleRevision(client, TENANT, "token", request({}));
    expect(configureNotificationCapture).not.toHaveBeenCalled();
  });

  it("does not turn a turned-off app back on when the saved rule is paused", async () => {
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: false,
      notificationDisabledPackages: ["com.android.shell"],
    });
    saveFilterRule.mockResolvedValue({ rule: { enabled: false, plan } });

    await saveRuleRevision(client, TENANT, "token", request({ enabled: false }));

    expect(configureNotificationCapture).not.toHaveBeenCalled();
  });

  it("keeps the saved rule when turning its named app back on fails", async () => {
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: false,
      notificationDisabledPackages: ["com.android.shell"],
    });
    const failure = new Error("capture_settings_write_failed");
    configureNotificationCapture.mockRejectedValueOnce(failure);

    await expect(saveRuleRevision(client, TENANT, "token", request({}))).resolves.toEqual({
      rule: { enabled: true, plan },
    });
    expect(logMobileError).toHaveBeenCalledWith(
      "capture.named_applications_enable_failed",
      failure,
      {
        code: "NAMED_APPLICATIONS_ENABLE_FAILED",
        integration: "relay-device-ingress",
        operation: "configureNotificationCapture",
      },
    );
  });

  it("does not turn on an app a saved rule only excludes", async () => {
    const exclusionPlan = {
      ...plan,
      deterministic: {
        not: {
          field: "source.applicationId" as const,
          operator: "equals" as const,
          value: "com.android.shell",
        },
      },
    };
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: false,
      notificationDisabledPackages: ["com.android.shell"],
    });
    saveFilterRule.mockResolvedValue({ rule: { enabled: true, plan: exclusionPlan } });

    await saveRuleRevision(client, TENANT, "token", request({}));

    expect(configureNotificationCapture).not.toHaveBeenCalled();
  });

  it("keeps a saved local rule when capture settings fail and still runs filing", async () => {
    const response = { rule: { enabled: true, plan } };
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: false,
      notificationDisabledPackages: ["com.android.shell"],
    });
    saveLocalFilterRule.mockResolvedValue(response);
    const failure = new Error("capture_settings_write_failed");
    configureNotificationCapture.mockRejectedValueOnce(failure);

    await expect(saveLocalRuleRevision({} as never, TENANT, request({}))).resolves.toBe(response);
    expect(logMobileError).toHaveBeenCalledWith(
      "capture.named_applications_enable_failed",
      failure,
      {
        code: "NAMED_APPLICATIONS_ENABLE_FAILED",
        integration: "relay-device-ingress",
        operation: "configureNotificationCapture",
      },
    );
    expect(syncLocalSortingTaskRegistration).toHaveBeenCalledOnce();
    expect(runLocalFilingPass).toHaveBeenCalledOnce();
  });

  it("does not turn a turned-off app back on for a paused local rule and reconciles sorting", async () => {
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: false,
      notificationDisabledPackages: ["com.android.shell"],
    });
    saveLocalFilterRule.mockResolvedValue({ rule: { enabled: false, plan } });

    await saveLocalRuleRevision({} as never, TENANT, request({ enabled: false }));

    expect(configureNotificationCapture).not.toHaveBeenCalled();
    expect(syncLocalSortingTaskRegistration).toHaveBeenCalledOnce();
    expect(runLocalFilingPass).toHaveBeenCalledOnce();
  });

  it("reconciles sorting registration after deleting a local rule", async () => {
    await deleteLocalRuleRevision({} as never, TENANT, SERIES);

    expect(deleteLocalFilterRule).toHaveBeenCalledWith({}, TENANT, SERIES);
    expect(syncLocalSortingTaskRegistration).toHaveBeenCalledOnce();
  });

  it("saves a local rule and registers sorting while the battery exemption is off", async () => {
    const response = { rule: { enabled: true, plan } };
    getCapabilities.mockResolvedValue({
      notificationCapturePaused: false,
      notificationDisabledPackages: [],
    });
    isIgnoringBatteryOptimizations.mockResolvedValue(false);
    saveLocalFilterRule.mockResolvedValue(response);

    await expect(saveLocalRuleRevision({} as never, TENANT, request({}))).resolves.toBe(response);

    expect(saveLocalFilterRule).toHaveBeenCalledOnce();
    expect(syncLocalSortingTaskRegistration).toHaveBeenCalledOnce();
    expect(runLocalFilingPass).toHaveBeenCalledOnce();
    expect(isIgnoringBatteryOptimizations).not.toHaveBeenCalled();
  });

  it("does not touch sorting registration when a hosted rule is saved", async () => {
    await saveRuleRevision(client, TENANT, "token", request({}));

    expect(syncLocalSortingTaskRegistration).not.toHaveBeenCalled();
  });
});
