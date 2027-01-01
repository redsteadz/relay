import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
const control = { failDelete: false };
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-secure-store", () => ({
  deleteItemAsync: (key: string) => {
    if (control.failDelete) return Promise.reject(new Error("Keychain unavailable"));
    store.delete(key);
    return Promise.resolve();
  },
  getItemAsync: (key: string) => Promise.resolve(store.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    store.set(key, value);
    return Promise.resolve();
  },
}));

const {
  clearDeviceSemanticConfig,
  deviceSemanticConfigKey,
  readDeviceSemanticConfig,
  readDeviceSemanticConfigSavedAt,
  readDeviceSemanticErrorWatermark,
  setDeviceSemanticExistingAgreement,
  writeDeviceSemanticConfig,
} = await import("./device-semantic-config");

const TENANT = "70000000-0000-4000-8000-000000000001";
const CONFIG = {
  baseUrl: "https://openrouter.ai/api/v1",
  model: "openai/gpt-4o-mini",
  protocol: "openai" as const,
  responseFormat: "json-object" as const,
};
const SAVED_AT = "2027-01-01T10:00:00.000Z";
const LATER = "2027-01-02T10:00:00.000Z";

beforeEach(() => {
  store.clear();
  control.failDelete = false;
});

describe("the device model's active boundary", () => {
  it("stamps a newly saved model with the time it took effect", async () => {
    const saved = await writeDeviceSemanticConfig(TENANT, CONFIG, () => SAVED_AT);
    expect(saved.activeSince).toBe(SAVED_AT);
    expect(await readDeviceSemanticConfig(TENANT)).toMatchObject({ activeSince: SAVED_AT });
  });

  it("stamps an older stored configuration on first read instead of sending the archive", async () => {
    store.set(deviceSemanticConfigKey(TENANT), JSON.stringify(CONFIG));
    const read = await readDeviceSemanticConfig(TENANT, () => SAVED_AT);
    expect(read?.activeSince).toBe(SAVED_AT);
    const stored = JSON.parse(store.get(deviceSemanticConfigKey(TENANT)) ?? "{}") as {
      activeSince?: string;
    };
    expect(stored.activeSince).toBe(SAVED_AT);
  });

  it("keeps an agreement to evaluate saved messages until it is withdrawn", async () => {
    await writeDeviceSemanticConfig(TENANT, CONFIG, () => SAVED_AT);
    const allowed = await setDeviceSemanticExistingAgreement(TENANT, true, () => LATER);
    expect(allowed).toMatchObject({ allowExisting: true });
    expect(allowed?.activeSince).toBeUndefined();

    const withdrawn = await setDeviceSemanticExistingAgreement(TENANT, false, () => LATER);
    expect(withdrawn?.allowExisting).toBeUndefined();
    expect(withdrawn?.activeSince).toBe(LATER);
  });

  it("keeps no boundary when the caller explicitly agrees on save", async () => {
    const saved = await writeDeviceSemanticConfig(
      TENANT,
      { ...CONFIG, allowExisting: true },
      () => SAVED_AT,
    );
    expect(saved.allowExisting).toBe(true);
    expect(saved.activeSince).toBeUndefined();
  });

  it("keeps the start time and agreement when the host is unchanged", async () => {
    await writeDeviceSemanticConfig(TENANT, CONFIG, () => SAVED_AT);
    const keyFixed = await writeDeviceSemanticConfig(
      TENANT,
      { ...CONFIG, apiKey: "fixed-key", model: "openai/gpt-4o" },
      () => LATER,
    );
    expect(keyFixed.activeSince).toBe(SAVED_AT);
    expect(keyFixed.allowExisting).toBeUndefined();

    await setDeviceSemanticExistingAgreement(TENANT, true, () => LATER);
    const afterAgreement = await writeDeviceSemanticConfig(
      TENANT,
      { ...CONFIG, apiKey: "another-key" },
      () => LATER,
    );
    expect(afterAgreement.allowExisting).toBe(true);
    expect(afterAgreement.activeSince).toBeUndefined();
  });

  it("records when the settings were last saved, separately from the message boundary", async () => {
    await writeDeviceSemanticConfig(TENANT, CONFIG, () => SAVED_AT);
    expect(await readDeviceSemanticConfigSavedAt(TENANT)).toBe(SAVED_AT);

    await writeDeviceSemanticConfig(
      TENANT,
      { ...CONFIG, apiKey: "fixed-key", model: "openai/gpt-4o" },
      () => LATER,
    );
    expect((await readDeviceSemanticConfig(TENANT))?.activeSince).toBe(SAVED_AT);
    expect(await readDeviceSemanticConfigSavedAt(TENANT)).toBe(LATER);
    expect(await readDeviceSemanticErrorWatermark(TENANT)).toBe(LATER);

    await setDeviceSemanticExistingAgreement(TENANT, false, () => SAVED_AT);
    expect(await readDeviceSemanticConfigSavedAt(TENANT)).toBe(SAVED_AT);
  });

  it("surfaces a failed removal and leaves the stored model in place", async () => {
    await writeDeviceSemanticConfig(TENANT, CONFIG, () => SAVED_AT);
    control.failDelete = true;
    await expect(clearDeviceSemanticConfig(TENANT)).rejects.toThrow("Keychain unavailable");
    expect(await readDeviceSemanticConfig(TENANT)).toMatchObject({ model: CONFIG.model });
    control.failDelete = false;
    await clearDeviceSemanticConfig(TENANT);
    expect(await readDeviceSemanticConfig(TENANT)).toBeUndefined();
  });

  it("starts a new boundary and clears the agreement for a new host", async () => {
    await writeDeviceSemanticConfig(TENANT, CONFIG, () => SAVED_AT);
    await setDeviceSemanticExistingAgreement(TENANT, true, () => LATER);
    const moved = await writeDeviceSemanticConfig(
      TENANT,
      { ...CONFIG, baseUrl: "https://thejevai.com/v1", apiKey: "new-key" },
      () => LATER,
    );
    expect(moved.activeSince).toBe(LATER);
    expect(moved.allowExisting).toBeUndefined();
  });
});
