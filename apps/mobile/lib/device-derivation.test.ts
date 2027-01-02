import type { IngressEnvelope } from "@relay/contracts";
import { SOURCE_EVENT_EXTRACTOR_VERSION, SOURCE_FACT_NORMALIZER_VERSION } from "@relay/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { subscribeArchiveChanges, type ArchiveChange } from "./archive-change-signal";

const getArchiveMetadataPage = vi.hoisted(() => vi.fn());
const getArchiveEnvelopes = vi.hoisted(() => vi.fn());
const derivedCaptureIds = vi.hoisted(() => vi.fn());
const persistDerivedCapture = vi.hoisted(() => vi.fn());
const openLocalStore = vi.hoisted(() => vi.fn());
const localStoreSupported = vi.hoisted(() => vi.fn());

vi.mock("../modules/relay-device-ingress", () => ({
  default: { getArchiveEnvelopes, getArchiveMetadataPage },
}));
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

function idFor(suffix: string): string {
  return `20000000-0000-4000-8000-00000000${suffix}`;
}

function envelopeFor(suffix: string): IngressEnvelope {
  return {
    schemaVersion: 1,
    id: idFor(suffix),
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

function meta(suffix: string, profileId = "profile-a", status = "complete") {
  return {
    id: idFor(suffix),
    profileId,
    sourceKind: "notification",
    capturedAt: 1_800_000_000_000,
    status,
  };
}

function envelopeEntry(suffix: string, profileId = "profile-a") {
  return {
    ...meta(suffix, profileId),
    envelopeJson: JSON.stringify(envelopeFor(suffix)),
  };
}

function page(
  items: ReturnType<typeof meta>[],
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
  getArchiveEnvelopes.mockImplementation((entries: Array<{ id: string; profileId: string }>) =>
    Promise.resolve(
      entries.map((entry) => {
        const suffix = entry.id.slice(-4);
        return envelopeEntry(suffix, entry.profileId);
      }),
    ),
  );
});

describe("deriveArchivedCaptures", () => {
  it("derives every archived capture across every profile in pages", async () => {
    getArchiveMetadataPage
      .mockResolvedValueOnce(
        page([meta("0001"), meta("0002")], {
          beforeCapturedAt: 1_800_000_000_000,
          beforeProfileId: "profile-a",
          beforeId: idFor("0002"),
        }),
      )
      .mockResolvedValueOnce(page([meta("0003", "profile-b")]));

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 3,
      notDerivable: 0,
      skipped: 0,
      oldestDerivedCapturedAt: 1_800_000_000_000,
    });
    expect(getArchiveMetadataPage).toHaveBeenCalledTimes(2);
    expect(getArchiveEnvelopes).toHaveBeenCalledTimes(2);
    expect(persistDerivedCapture).toHaveBeenCalledTimes(3);
    expect(persistDerivedCapture.mock.calls[2]?.[1]).toBe("profile-b");
  });

  it("asks for already-derived captures per profile and decrypts only the rest", async () => {
    getArchiveMetadataPage.mockResolvedValueOnce(
      page([meta("0004", "profile-a"), meta("0005", "profile-b")]),
    );
    derivedCaptureIds.mockImplementation((_store: unknown, profileId: string) =>
      Promise.resolve(profileId === "profile-a" ? new Set([idFor("0004")]) : new Set()),
    );

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 1,
      notDerivable: 0,
      skipped: 1,
      oldestDerivedCapturedAt: 1_800_000_000_000,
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
    // The already-derived row was never handed to decryption.
    expect(getArchiveEnvelopes).toHaveBeenCalledWith([
      { id: idFor("0005"), profileId: "profile-b" },
    ]);
    expect(persistDerivedCapture).toHaveBeenCalledTimes(1);
  });

  it("announces the oldest capture whose sorting wrote derived details", async () => {
    getArchiveMetadataPage.mockResolvedValueOnce(
      page([
        { ...meta("0001"), capturedAt: 1_800_000_000_500 },
        { ...meta("0002"), capturedAt: 1_800_000_000_100 },
      ]),
    );
    const changes: ArchiveChange[] = [];
    const unsubscribe = subscribeArchiveChanges((change) => changes.push(change));
    try {
      await deriveArchivedCaptures();
    } finally {
      unsubscribe();
    }
    expect(changes).toEqual([{ scope: "newer", fromCapturedAt: 1_800_000_000_100 }]);
  });

  it("does no decryption at all when every row is already derived", async () => {
    getArchiveMetadataPage.mockResolvedValueOnce(page([meta("0009"), meta("0010")]));
    derivedCaptureIds.mockResolvedValue(new Set([idFor("0009"), idFor("0010")]));

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 0,
      notDerivable: 0,
      skipped: 2,
    });
    expect(getArchiveEnvelopes).not.toHaveBeenCalled();
  });

  it("counts an invalid envelope and still derives the rest", async () => {
    getArchiveMetadataPage.mockResolvedValueOnce(page([meta("0006"), meta("0007")]));
    getArchiveEnvelopes.mockResolvedValueOnce([
      {
        ...meta("0006"),
        envelopeJson: JSON.stringify({ id: "not-a-uuid" }),
      },
      envelopeEntry("0007"),
    ]);

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 1,
      notDerivable: 1,
      skipped: 0,
      oldestDerivedCapturedAt: 1_800_000_000_000,
    });
    expect(persistDerivedCapture).toHaveBeenCalledTimes(1);
  });

  it("skips rows with no readable envelope without opening the local store or decrypting", async () => {
    getArchiveMetadataPage.mockResolvedValueOnce(page([meta("0008", "profile-a", "too-large")]));

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 0,
      notDerivable: 0,
      skipped: 0,
    });
    expect(openLocalStore).not.toHaveBeenCalled();
    expect(getArchiveEnvelopes).not.toHaveBeenCalled();
  });

  it("does nothing on a platform without a local store", async () => {
    localStoreSupported.mockReturnValue(false);

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 0,
      notDerivable: 0,
      skipped: 0,
    });
    expect(getArchiveMetadataPage).not.toHaveBeenCalled();
  });

  it("announces rows sorted before a later page fails", async () => {
    const loggedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const capturedAt = 1_800_000_000_500;
    getArchiveMetadataPage
      .mockResolvedValueOnce(
        page([{ ...meta("0001"), capturedAt }], {
          beforeCapturedAt: capturedAt,
          beforeProfileId: "profile-a",
          beforeId: idFor("0001"),
        }),
      )
      .mockRejectedValueOnce(new Error("synthetic later page failure"));
    const changes: ArchiveChange[] = [];
    const unsubscribe = subscribeArchiveChanges((change) => changes.push(change));
    try {
      await expect(deriveArchivedCaptures()).resolves.toEqual({
        derived: 0,
        notDerivable: 0,
        skipped: 0,
        oldestDerivedCapturedAt: capturedAt,
      });
    } finally {
      unsubscribe();
      loggedError.mockRestore();
    }
    expect(persistDerivedCapture).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([{ scope: "newer", fromCapturedAt: capturedAt }]);
  });

  it("stops a background wake at the first page with nothing new", async () => {
    const cursor = {
      beforeCapturedAt: 1_800_000_000_000,
      beforeProfileId: "profile-a",
      beforeId: idFor("0002"),
    };
    getArchiveMetadataPage.mockResolvedValueOnce(page([meta("0001"), meta("0002")], cursor));
    derivedCaptureIds.mockResolvedValue(new Set([idFor("0001"), idFor("0002")]));

    await expect(deriveArchivedCaptures({ stopAtFirstUnchangedPage: true })).resolves.toEqual({
      derived: 0,
      notDerivable: 0,
      skipped: 2,
    });
    expect(getArchiveMetadataPage).toHaveBeenCalledTimes(1);
    expect(getArchiveEnvelopes).not.toHaveBeenCalled();
  });

  it("keeps walking older pages on app open when a newer page has nothing new", async () => {
    const cursor = {
      beforeCapturedAt: 1_800_000_000_000,
      beforeProfileId: "profile-a",
      beforeId: idFor("0001"),
    };
    getArchiveMetadataPage
      .mockResolvedValueOnce(page([meta("0001")], cursor))
      .mockResolvedValueOnce(page([meta("0002")]));
    derivedCaptureIds.mockResolvedValue(new Set([idFor("0001")]));

    await expect(deriveArchivedCaptures()).resolves.toEqual({
      derived: 1,
      notDerivable: 0,
      skipped: 1,
      oldestDerivedCapturedAt: 1_800_000_000_000,
    });
    expect(getArchiveMetadataPage).toHaveBeenCalledTimes(2);
    expect(getArchiveEnvelopes).toHaveBeenCalledWith([
      { id: idFor("0002"), profileId: "profile-a" },
    ]);
  });

  it("awaits a follow-up pass requested while one is running", async () => {
    function deferredPage() {
      let resolve!: (value: ReturnType<typeof page>) => void;
      const promise = new Promise<ReturnType<typeof page>>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }
    const firstPage = deferredPage();
    const rerunPage = deferredPage();
    getArchiveMetadataPage
      .mockImplementationOnce(() => firstPage.promise)
      .mockImplementationOnce(() => rerunPage.promise);

    const first = deriveArchivedCaptures();
    await vi.waitFor(() => expect(getArchiveMetadataPage).toHaveBeenCalledTimes(1));
    const joined = deriveArchivedCaptures();
    let firstResolved = false;
    let joinedResolved = false;
    void first.then(() => {
      firstResolved = true;
    });
    void joined.then(() => {
      joinedResolved = true;
    });

    firstPage.resolve(page([meta("0001")]));
    await vi.waitFor(() => expect(getArchiveMetadataPage).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(firstResolved).toBe(false);
    expect(joinedResolved).toBe(false);

    rerunPage.resolve(page([meta("0002")]));
    const [firstResult, joinedResult] = await Promise.all([first, joined]);
    expect(firstResult).toEqual({
      derived: 2,
      notDerivable: 0,
      skipped: 0,
      oldestDerivedCapturedAt: 1_800_000_000_000,
    });
    expect(joinedResult).toEqual(firstResult);
    expect(firstResolved).toBe(true);
    expect(joinedResolved).toBe(true);
    expect(persistDerivedCapture).toHaveBeenCalledTimes(2);
    expect(getArchiveEnvelopes).toHaveBeenCalledTimes(2);
  });

  it("reports one incident and returns an empty pass when the archive cannot be read", async () => {
    const loggedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    getArchiveMetadataPage.mockRejectedValue(new Error("synthetic native detail"));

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
