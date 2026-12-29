import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { ReceiptList } from "@/components/ReceiptList";
import { ReceiptScreen } from "@/components/ReceiptScreen";
import {
  AppButton,
  AppText,
  ContextualNotice,
  EditorialSurface,
  FeedbackState,
  LoadingState,
  StatusMessage,
} from "@/components/ui";
import {
  listArchiveInbox,
  restoreArchiveInboxItem,
  type ArchiveInboxItem,
} from "@/features/inbox/api/archiveInbox";
import {
  appIconFor,
  formatCaptureTime,
  type InboxSource,
} from "@/features/inbox/models/inboxPresentation";
import { mergeArchiveRows } from "@/features/inbox/models/archiveInboxPresentation";
import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import type { ArchiveCursor } from "@/modules/relay-device-ingress";

function hiddenKey(item: ArchiveInboxItem): string {
  return `${item.profileId}:${item.id}`;
}

function sourceForIcon(item: ArchiveInboxItem): InboxSource {
  return {
    applicationId: item.applicationId,
    kind: item.sourceKind,
    occurredAt: item.occurredAt ?? new Date(item.capturedAt).toISOString(),
    sender: item.sender,
    subject: item.subject,
    threadId: undefined,
  };
}

/**
 * Captures this reader took out of their inbox.
 *
 * Removed rows are hidden in relay-local.db by profile and archive id, so this list works signed in
 * or out. Restoring deletes only that local hide record: the archive row, its facts, and its event
 * remain, and the notification on the device was never touched.
 */
export default function HiddenInboxScreen() {
  const router = useRouter();
  const [items, setItems] = useState<readonly ArchiveInboxItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [pending, setPending] = useState<string | undefined>();
  const [status, setStatus] = useState<string | undefined>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setUnavailable(false);
    void (async () => {
      try {
        let collected: ArchiveInboxItem[] = [];
        let cursor: ArchiveCursor | null = null;
        for (let pageCount = 0; pageCount < 100; pageCount += 1) {
          const page = await listArchiveInbox({ visibility: "hidden", cursor, limit: 200 });
          if (!active) return;
          collected = mergeArchiveRows(collected, page.items);
          if (!page.hasMore || page.nextCursor === null) break;
          cursor = page.nextCursor;
        }
        if (active) {
          setItems(collected);
          setLoading(false);
        }
      } catch {
        // listArchiveInbox records its own terminal error.
        if (active) {
          setUnavailable(true);
          setLoading(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [attempt]);

  async function restore(item: ArchiveInboxItem, title: string): Promise<void> {
    const key = hiddenKey(item);
    setPending(key);
    setStatus(undefined);
    try {
      await restoreArchiveInboxItem(item.profileId, item.id);
      notifyArchiveChanged("all");
      setItems((current) => current.filter((candidate) => hiddenKey(candidate) !== key));
      AccessibilityInfo.announceForAccessibility(`${title} is back in your inbox`);
    } catch (error: unknown) {
      void error;
      setStatus("Could not put this back in your inbox.");
    } finally {
      setPending(undefined);
    }
  }

  return (
    <ReceiptScreen onBack={() => router.back()} scroll={false} title="Removed">
      <ReceiptList
        data={items}
        header={
          <>
            {loading ? <LoadingState label="Reading removed captures..." /> : null}

            {unavailable ? (
              <>
                <FeedbackState
                  action={
                    <AppButton
                      label="Try again"
                      onPress={() => setAttempt((value) => value + 1)}
                      tone="secondary"
                    />
                  }
                  detail="Relay could not read your removed captures."
                  kind="error"
                  title="Unavailable"
                />
              </>
            ) : null}

            {!loading && !unavailable && items.length === 0 ? (
              <FeedbackState
                detail="Anything you remove from your inbox will wait here so you can put it back."
                kind="empty"
                title="Nothing removed"
              />
            ) : null}

            {status === undefined ? null : <StatusMessage tone="error">{status}</StatusMessage>}

            {items.length === 0 ? null : (
              <ContextualNotice accessibilityLabel="What removed means" tone="info">
                These were taken out of your inbox view. Their captures, facts, and events are all
                still recorded, and no notification was cleared from your device.
              </ContextualNotice>
            )}
          </>
        }
        keyExtractor={(item) => hiddenKey(item)}
        renderItem={({ item }) => {
          const summary =
            item.preview ??
            item.body ??
            (item.subject !== undefined && item.subject !== item.title ? item.subject : undefined);
          const occurredAt = item.occurredAt ?? new Date(item.capturedAt).toISOString();
          return (
            <EditorialSurface
              icon={appIconFor(sourceForIcon(item))}
              meta={formatCaptureTime(occurredAt)}
              title={item.title}
              variant="raised"
            >
              {summary === undefined ? null : <AppText tone="muted">{summary}</AppText>}
              <AppButton
                accessibilityHint="Puts this capture back in your inbox"
                label="Put back"
                loading={pending === hiddenKey(item)}
                onPress={() => void restore(item, item.title)}
                tone="secondary"
              />
            </EditorialSurface>
          );
        }}
      />
    </ReceiptScreen>
  );
}
