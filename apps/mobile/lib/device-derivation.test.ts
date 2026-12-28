import type { IngressEnvelope } from "@relay/contracts";
import { SOURCE_EVENT_EXTRACTOR_VERSION, SOURCE_FACT_NORMALIZER_VERSION } from "@relay/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getArchiveEnvelopePage = vi.hoisted(() => vi.fn());
const derivedCaptureIds = vi.hoisted(() => vi.fn());
const persistDerivedCapture = vi.hoisted(() => vi.fn());
const openLocalStore = vi.hoisted(() => vi.fn());
const localStoreSupported = vi.hoisted(() => vi.fn());

vi.mock("../modules/relay-device-ingress", () => ({ default: { getArchiveEnvelopePage } }));
// The digest is delegated to WebCrypto so the fingerprints this pass produces are real values rather
// than placeholders; expo-crypto itself is a native module and cannot load here.
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: (algorithm: string, data: BufferSource) => crypto.subtle.digest(algorithm, data),
}));
vi.mock("./local-store", () => ({
  derivedCaptureIds,
  localStoreSupported,
  openLocalStore,
  persistDerivedCapture,
}));

const { deriveArchivedCaptures } = await import("./device-derivation");

function envelopeFor(suffix: string): IngressEnvelope {
  return {
    schemaVersion: 1,
    id: `20000000-0000-4000-8000-00000000${suffix}`,
    occurredAt: "2026-09-27T10:00:00Z",
    capturedAt: "2026-09-27T10:00:01Z",
    source: {
      kind: "notification",
      externalId: `synthetic-${suffix}`,
      applicationId: "com.example.app",
    },
    sender: "Example Bank",
    subject: "Synthetic card purchase",
    attributes: { amount: "14.20", currency: "USD" },
  };
}

function entry(suffix: string, profileId = "profile-a") {
  return {
    id: `20000000-0000-4000-8000-00000000${suffix}`,
    profileId,
    sourceKind: "notification",
    capturedAt: 1_800_000_000_000,
    status: "complete",
    envelopeJson: JSON.stringify(envelopeFor(suffix)),
  } satisfies {
    id: string;
    profileId: string;
    sourceKind: string;
    capturedAt: number;
    status: string;
    envelopeJson?: string | undefined;
  };
}

function page(
  items: ReturnType<typeof entry>[],
  nextCursor: { beforeCapturedAt: number; beforeProfileId: string; beforeId: string } | null = null,
) {
  return { items, nextCursor, hasMore: nextCursor !== null };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStoreSupported.mockReturnValue(true);
  openLocalStore.mockResolvedValue({});
  derivedCaptureIds.mockResolvedValue(new Set<string>());
  persistDerivedCapture.mockResolvedValue({ events: 1, facts: 4 });
});

describe("deriveArchivedCaptures", () => {
  it("derives every archived capture across every profile in pages", async () => {
    getArchiveEnvelopePage
      .mockResolvedValueOnce(
        page([entry("0001"), entry("0002")], {
          beforeCapturedAt: 1_800_000_000_000,
          beforeProfileId: "profile-a",
          beforeId: "20000000-0000-4000-8000-000000000002",
        }),
      )
      .mockResolvedValueOnce(page([entry("0003", "profile-b")]));

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 3,
      notDerivable: 0,
      skipped: 0,
    });
    expect(getArchiveEnvelopePage).toHaveBeenCalledTimes(2);
    expect(persistDerivedCapture).toHaveBeenCalledTimes(3);
    expect(persistDerivedCapture.mock.calls[2]?.[1]).toBe("profile-b");
  });

  it("asks for already-derived captures per profile at the current versions", async () => {
    getArchiveEnvelopePage.mockResolvedValueOnce(
      page([entry("0004", "profile-a"), entry("0005", "profile-b")]),
    );
    derivedCaptureIds.mockImplementation((_store: unknown, profileId: string) =>
      Promise.resolve(profileId === "profile-a" ? new Set([entry("0004").id]) : new Set()),
    );

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 1,
      notDerivable: 0,
      skipped: 1,
    });
    expect(derivedCaptureIds).toHaveBeenCalledWith(
      {},
      "profile-a",
      SOURCE_FACT_NORMALIZER_VERSION,
      SOURCE_EVENT_EXTRACTOR_VERSION,
    );
    expect(derivedCaptureIds).toHaveBeenCalledWith(
      {},
      "profile-b",
      SOURCE_FACT_NORMALIZER_VERSION,
      SOURCE_EVENT_EXTRACTOR_VERSION,
    );
    expect(persistDerivedCapture).toHaveBeenCalledTimes(1);
  });

  it("counts an invalid envelope and still derives the rest", async () => {
    const broken = { ...entry("0006"), envelopeJson: JSON.stringify({ id: "not-a-uuid" }) };
    getArchiveEnvelopePage.mockResolvedValueOnce(page([broken, entry("0007")]));

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 1,
      notDerivable: 1,
      skipped: 0,
    });
    expect(persistDerivedCapture).toHaveBeenCalledTimes(1);
  });

  it("skips rows with no readable envelope without opening the local store", async () => {
    const withoutEnvelope = entry("0008");
    delete (withoutEnvelope as { envelopeJson?: string }).envelopeJson;
    getArchiveEnvelopePage.mockResolvedValueOnce(
      page([{ ...withoutEnvelope, status: "too-large" }]),
    );

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 0,
      notDerivable: 0,
      skipped: 0,
    });
    expect(openLocalStore).not.toHaveBeenCalled();
  });

  it("does nothing on a platform without a local store", async () => {
    localStoreSupported.mockReturnValue(false);

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 0,
      notDerivable: 0,
      skipped: 0,
    });
    expect(getArchiveEnvelopePage).not.toHaveBeenCalled();
  });

  it("reports one incident and returns an empty pass when the archive cannot be read", async () => {
    const loggedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    getArchiveEnvelopePage.mockRejectedValue(new Error("synthetic native detail"));

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 0,
      notDerivable: 0,
      skipped: 0,
    });

    expect(loggedError).toHaveBeenCalledOnce();
    const output = JSON.parse(loggedError.mock.calls[0]?.[0] as string) as Record<string, unknown>;
    expect(output).toMatchObject({
      event: "background.capture_derivation_failed",
      error: { code: "CAPTURE_DERIVATION_FAILED" },
    });
    expect(loggedError.mock.calls[0]?.[0]).not.toContain("synthetic native detail");
  });
});
