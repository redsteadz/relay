import { describe, expect, it, vi, beforeEach } from "vitest";

import type { ArchiveInboxItem, ArchiveInboxPage } from "@/features/inbox/api/archiveInbox";
import type { ArchiveCursor } from "@/modules/relay-device-ingress";

import {
  listRecentMessagesForApps,
  RULE_MESSAGE_LIMIT,
  RULE_MESSAGE_SCAN_LIMIT,
} from "./ruleMessages";

const listArchiveInbox = vi.hoisted(() => vi.fn());
vi.mock("@/features/inbox/api/archiveInbox", () => ({ listArchiveInbox }));

const STORAGE = {
  freeBytes: 800_000_000,
  lowSpace: false,
  relayBytes: 0,
  writeReserveBytes: 64 * 1024 * 1024,
};

function archiveItem(id: string, overrides: Partial<ArchiveInboxItem> = {}): ArchiveInboxItem {
  const base: ArchiveInboxItem = {
    id,
    profileId: "profile-a",
    sourceKind: "notification",
    capturedAt: Date.parse("2027-01-01T12:00:00Z"),
    status: "complete",
    applicationId: "com.example.mail",
    appLabel: "Mail",
    title: `Title ${id}`,
    sender: "Sender",
    subject: `Subject ${id}`,
    body: `Body ${id}`,
    preview: `Preview ${id}`,
    needsYou: false,
    reason: null,
    quiet: false,
    hidden: false,
    category: null,
    scheduledAt: null,
    reviewReasons: [],
    eventId: null,
    threadKey: null,
    searchText: "",
    derived: null,
    ...overrides,
  };
  return base;
}

function page(
  items: ArchiveInboxItem[],
  options: { hasMore?: boolean; nextCursor?: ArchiveCursor | null } = {},
): ArchiveInboxPage {
  return {
    items,
    hasMore: options.hasMore ?? false,
    nextCursor: options.nextCursor ?? null,
    storage: STORAGE,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listRecentMessagesForApps", () => {
  it("reads the chosen apps from the visible archive without touching a model", async () => {
    const message = archiveItem("one", {
      category: { id: "cat-1", name: "Work", slug: "work" },
    });
    listArchiveInbox.mockResolvedValue(page([message]));

    const result = await listRecentMessagesForApps([" com.example.mail ", "com.example.mail"]);
    expect(listArchiveInbox).toHaveBeenCalledTimes(1);
    expect(listArchiveInbox).toHaveBeenCalledWith({
      cursor: null,
      filter: { applicationIds: ["com.example.mail"] },
      limit: RULE_MESSAGE_LIMIT,
      list: "all",
      visibility: "visible",
    });
    expect(result).toEqual([
      {
        appLabel: "Mail",
        archiveId: "one",
        body: "Body one",
        capturedAt: Date.parse("2027-01-01T12:00:00Z"),
        id: "profile-a:one",
        item: {
          attributes: {},
          body: "Body one",
          category: "work",
          sender: "Sender",
          source: { applicationId: "com.example.mail", kind: "notification" },
          subject: "Subject one",
        },
        label: "Title one",
        preview: "Preview one",
        profileId: "profile-a",
        sender: "Sender",
        sourceKind: "notification",
        subject: "Subject one",
        synthetic: false,
        title: "Title one",
        applicationId: "com.example.mail",
      },
    ]);
  });

  it("does not read the archive when no app is chosen", async () => {
    await expect(listRecentMessagesForApps([])).resolves.toEqual([]);
    await expect(listRecentMessagesForApps(["  "])).resolves.toEqual([]);
    expect(listArchiveInbox).not.toHaveBeenCalled();
  });

  it("skips rows with no readable text and continues to the limit", async () => {
    listArchiveInbox
      .mockResolvedValueOnce(
        page(
          [
            archiveItem("too-large", { status: "too-large" }),
            archiveItem("derived", { status: "derived-only" }),
            archiveItem("unreadable", { status: "unreadable" }),
            archiveItem("empty", { sender: undefined, subject: undefined, body: undefined }),
            archiveItem("usable", { status: "incomplete" }),
          ],
          {
            hasMore: true,
            nextCursor: { beforeCapturedAt: 10, beforeId: "usable", beforeProfileId: "profile-a" },
          },
        ),
      )
      .mockResolvedValueOnce(page([archiveItem("second", { id: "second" })]));

    const result = await listRecentMessagesForApps(["com.example.mail"], { limit: 2 });
    expect(listArchiveInbox).toHaveBeenCalledTimes(2);
    expect(listArchiveInbox.mock.calls[1]?.[0]).toMatchObject({
      cursor: { beforeCapturedAt: 10, beforeId: "usable", beforeProfileId: "profile-a" },
      limit: 1,
    });
    expect(result.map((message) => message.archiveId)).toEqual(["usable", "second"]);
  });

  it("stops at the requested limit within one page", async () => {
    listArchiveInbox.mockResolvedValue(
      page([archiveItem("one"), archiveItem("two"), archiveItem("three")], { hasMore: true }),
    );
    const result = await listRecentMessagesForApps(["com.example.mail"], { limit: 2 });
    expect(listArchiveInbox).toHaveBeenCalledTimes(1);
    expect(listArchiveInbox.mock.calls[0]?.[0]).toMatchObject({ limit: 2 });
    expect(result.map((message) => message.archiveId)).toEqual(["one", "two"]);
  });

  it("bounds how far back a lookup scans", async () => {
    let counter = 0;
    listArchiveInbox.mockImplementation(() => {
      counter += 1;
      return Promise.resolve(
        page([], {
          hasMore: true,
          nextCursor: {
            beforeCapturedAt: counter,
            beforeId: `row-${String(counter)}`,
            beforeProfileId: "profile-a",
          },
        }),
      );
    });

    await expect(
      listRecentMessagesForApps(["com.example.mail"], {
        scanLimit: 400,
      }),
    ).resolves.toEqual([]);
    expect(listArchiveInbox).toHaveBeenCalledTimes(2);
  });

  it("stops when the archive cursor does not advance", async () => {
    const cursor = { beforeCapturedAt: 10, beforeId: "row", beforeProfileId: "profile-a" };
    listArchiveInbox.mockResolvedValue(page([], { hasMore: true, nextCursor: cursor }));
    listArchiveInbox.mockResolvedValueOnce(page([], { hasMore: true, nextCursor: cursor }));

    await expect(listRecentMessagesForApps(["com.example.mail"])).resolves.toEqual([]);
    expect(listArchiveInbox).toHaveBeenCalledTimes(2);
  });

  it("uses the default scan bound for a lookup with no options", async () => {
    listArchiveInbox.mockResolvedValue(page([]));
    await listRecentMessagesForApps(["com.example.mail"]);
    expect(listArchiveInbox).toHaveBeenCalledTimes(1);
    expect(RULE_MESSAGE_SCAN_LIMIT).toBeGreaterThan(0);
  });
});
