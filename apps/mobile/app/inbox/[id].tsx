import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { ReceiptScreen } from "@/components/ReceiptScreen";
import {
  AppButton,
  AppText,
  ContextualNotice,
  FeedbackState,
  LoadingState,
  StatusMessage,
} from "@/components/ui";
import { useProposedActions } from "@/features/actions/hooks/useProposedActions";
import {
  getArchiveInboxItem,
  removeArchiveInboxItem,
  type ArchiveInboxItem,
} from "@/features/inbox/api/archiveInbox";
import { BentoAppIcon } from "@/features/inbox/components/bento/BentoAppIcon";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { DecisionLine } from "@/features/inbox/components/DecisionLine";
import { FactChipRow } from "@/features/inbox/components/FactChipRow";
import { ProposedActionBlock } from "@/features/inbox/components/ProposedActionBlock";
import { ReceiptField, ReceiptStage } from "@/features/inbox/components/ReceiptStage";
import { useArchiveVisuals } from "@/features/inbox/hooks/useArchiveVisuals";
import { useInbox } from "@/features/inbox/hooks/useInbox";
import {
  archiveDetailAppName,
  archiveDetailMessage,
  archiveDetailSubtitle,
  archiveWhyDiscloses,
  archiveWhyLines,
  openAppFailureMessage,
  type ArchiveWhyLine,
} from "@/features/inbox/models/archiveDetailPresentation";
import { presentArchiveRow } from "@/features/inbox/models/archiveInboxPresentation";
import { formatCaptureTime, type InboxItem } from "@/features/inbox/models/inboxPresentation";
import { eventKindLabel, receiptDecision } from "@/features/inbox/models/receiptPresentation";
import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import { useAuth } from "@/lib/auth-context";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress from "@/modules/relay-device-ingress";
import { fontFamilies, useRelayTheme } from "@/theme";

const SOURCE_LABEL: Record<string, string> = {
  gmail: "Gmail",
  notification: "Android notification",
  sms: "SMS",
  unknown: "Source no longer retained",
};

/**
 * What a filing method actually did.
 *
 * Named in full here rather than abbreviated to a badge, because this is the screen a person opens
 * when they want to know whether anything left the device. "Deterministic" and "semantic" are the
 * two answers, and they differ in exactly that.
 */
const METHOD_NOTE: Record<string, string> = {
  deterministic:
    "No model was involved. Relay matched the fields a rule names and nothing left this account.",
  manual: "You filed this yourself. No rule and no model decided it.",
  semantic:
    "No deterministic rule matched, so allowlisted fields were sent to your configured model. The raw body was not among them.",
};

/**
 * One captured message, opened from the inbox.
 *
 * A message opened from the archive is read by profile and archive id, so it opens signed in or
 * out and without a derived event. It uses the Bento message screen and shows the saved body
 * whole; the legacy receipt screen below still serves links that carry only a derived event id.
 */
export default function InboxItemScreen() {
  const params = useLocalSearchParams<{ id?: string; profileId?: string }>();
  const id = typeof params.id === "string" ? params.id : "";
  const profileId = typeof params.profileId === "string" ? params.profileId : "";
  if (profileId.length > 0) return <ArchiveItemScreen id={id} profileId={profileId} />;
  return <LegacyEventScreen id={id} />;
}

/** A captured message opened from the local archive, signed in or not. */
function ArchiveItemScreen({ id, profileId }: { id: string; profileId: string }) {
  const router = useRouter();
  const theme = useRelayTheme();
  const { bento, spacing } = theme.relay;
  const scale = useBentoScale();
  const { client, session } = useAuth();
  const proposals = useProposedActions(client, session?.user.id);
  const [item, setItem] = useState<ArchiveInboxItem | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [removeError, setRemoveError] = useState<string | undefined>();
  const [openError, setOpenError] = useState<string | undefined>();
  const [opening, setOpening] = useState(false);
  const [openAvailable, setOpenAvailable] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);

  useEffect(() => {
    let active = true;
    setItem(undefined);
    setFailed(false);
    void getArchiveInboxItem(profileId, id)
      .then((loaded) => {
        if (active) setItem(loaded);
      })
      .catch(() => {
        // getArchiveInboxItem records its own terminal error.
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [attempt, id, profileId]);

  const sourceKind = item?.sourceKind;
  const applicationId = item?.applicationId ?? null;
  const appIds = useMemo(() => (applicationId === null ? [] : [applicationId]), [applicationId]);
  const visuals = useArchiveVisuals(appIds);
  const row = useMemo(
    () =>
      item === null || item === undefined
        ? null
        : presentArchiveRow(item, {
            labels: visuals.labels,
            now: new Date(),
            smsPackage: visuals.smsPackage,
          }),
    [item, visuals.labels, visuals.smsPackage],
  );

  useEffect(() => {
    let active = true;
    setOpenAvailable(false);
    if (sourceKind === undefined) return;
    void RelayDeviceIngress.resolveSourceApp({ applicationId, sourceKind })
      .then((result) => {
        if (active) setOpenAvailable(result.status === "available");
      })
      .catch(() => {
        if (active) setOpenAvailable(false);
      });
    return () => {
      active = false;
    };
  }, [applicationId, sourceKind]);

  async function openInApp(): Promise<void> {
    if (item === null || item === undefined || opening) return;
    setOpenError(undefined);
    setOpening(true);
    try {
      const result = await RelayDeviceIngress.openSourceApp({
        applicationId: item.applicationId ?? null,
        sourceKind: item.sourceKind,
      });
      if (result.status === "unavailable") {
        setOpenError(openAppFailureMessage(result.reason));
        if (result.reason !== "launch-failed") setOpenAvailable(false);
      }
    } catch (error: unknown) {
      void error;
      setOpenError(openAppFailureMessage("launch-failed"));
    } finally {
      setOpening(false);
    }
  }

  async function remove(): Promise<void> {
    if (item === null || item === undefined || pending) return;
    setPending(true);
    setRemoveError(undefined);
    try {
      await removeArchiveInboxItem(item.profileId, item.id);
      notifyArchiveChanged("all");
      router.back();
    } catch (error: unknown) {
      void error;
      setRemoveError("Could not remove this from your inbox.");
    } finally {
      setPending(false);
    }
  }

  const loading = item === undefined && !failed;
  const unavailable = item === null || item === undefined;
  const showContent = !failed && item !== null && item !== undefined && row !== null;
  const message =
    item === null || item === undefined || row === null ? null : archiveDetailMessage(item, row);
  const appName = row === null ? "" : archiveDetailAppName(row, visuals.labels, visuals.smsPackage);
  const subtitle = row === null ? "" : archiveDetailSubtitle(row, appName);
  const whyLines = item === null || item === undefined ? [] : archiveWhyLines(item, new Date());
  const eventId = item?.eventId ?? item?.derived?.id;
  const open = eventId === undefined ? [] : proposals.forEvent(eventId);

  return (
    <MessageFrame onBack={() => router.back()} scroll={showContent}>
      {loading ? <DetailLoading /> : null}

      {failed && unavailable ? (
        <BentoCenterState
          actions={
            <BentoButton label="Try again" onPress={() => setAttempt((value) => value + 1)} />
          }
          detail="Relay could not read this message. Try again."
          icon="alert-outline"
          title="Couldn't open this message"
          tone="coral"
        />
      ) : null}

      {!loading && !failed && item === null ? (
        <BentoCenterState
          detail="This capture is not in your inbox. It may have been removed."
          icon="inbox-outline"
          title="Nothing to show"
          tone="neutral"
        />
      ) : null}

      {showContent && message !== null && row !== null && item !== null && item !== undefined ? (
        <>
          <View style={[styles.head, { gap: spacing.md }]}>
            <BentoAppIcon
              icons={visuals.icons}
              identity={row.app}
              large
              size={scale(theme.relay.sizes.bentoTile + spacing.lg)}
            />
            <View style={[styles.headText, { gap: spacing.xxs }]}>
              <AppText
                accessibilityRole="header"
                style={{ color: bento.ink }}
                variant="messageTitle"
              >
                {row.title}
              </AppText>
              {subtitle.length === 0 ? null : (
                <AppText style={{ color: bento.muted }} variant="caption">
                  {subtitle}
                </AppText>
              )}
            </View>
          </View>

          {message.duplicate ? null : (
            <AppText style={{ color: bento.ink }} variant="message">
              {message.text}
            </AppText>
          )}
          {message.note === undefined ? null : (
            <AppText style={{ color: bento.muted }} variant="caption">
              {message.note}
            </AppText>
          )}

          {row.tags.length === 0 ? null : (
            <View style={[styles.tagRow, { gap: spacing.xs + spacing.xxs }]}>
              {row.tags.map((tag) => (
                <BentoTag key={tag.key} tag={tag} />
              ))}
            </View>
          )}

          {item.status === "incomplete" ? (
            <DetailNotice icon="alert-outline" tone="warning">
              Relay accepted this capture but has not finished processing it, so its facts may still
              be incomplete.
            </DetailNotice>
          ) : null}
          {item.status === "derived-only" ? (
            <DetailNotice icon="information-outline">
              The original text wasn't saved for this message. Only what Relay read from it is kept.
            </DetailNotice>
          ) : null}

          {openAvailable ? (
            <View style={[styles.actions, { gap: spacing.sm }]}>
              <DetailButton
                accessibilityHint={
                  item.sourceKind === "sms"
                    ? "Opens your messaging app"
                    : "Opens the app that sent this message"
                }
                icon="open-in-new"
                label="Open app"
                loading={opening}
                onPress={() => void openInApp()}
              />
            </View>
          ) : null}
          {openError === undefined ? null : (
            <DetailNotice icon="alert-circle-outline" liveRegion="polite" tone="error">
              {openError}
            </DetailNotice>
          )}

          {open.length === 0 ? null : (
            <View style={{ gap: spacing.xs }}>
              {open.map((proposal) => (
                <ProposedActionBlock
                  busy={proposals.deciding === proposal.id}
                  key={proposal.id}
                  onApprove={() => void proposals.approve(proposal.id)}
                  onSkip={() => void proposals.skip(proposal.id)}
                  proposal={proposal}
                />
              ))}
            </View>
          )}
          {proposals.error === undefined ? null : (
            <DetailNotice icon="alert-circle-outline" liveRegion="polite" tone="error">
              {proposals.error}
            </DetailNotice>
          )}

          <DetailWhyCard
            discloses={archiveWhyDiscloses(item)}
            lines={whyLines}
            onDisclose={() => router.push("/disclosures")}
            onOpenActivity={() => router.push("/activity")}
            onToggle={() => setWhyOpen((value) => !value)}
            open={whyOpen}
          />

          <DetailNotice icon="information-outline">
            Removing takes this out of your Relay inbox only. The notification on your device is not
            touched, and nothing is deleted from the source.
          </DetailNotice>
          {removeError === undefined ? null : (
            <DetailNotice icon="alert-circle-outline" liveRegion="polite" tone="error">
              {removeError}
            </DetailNotice>
          )}
          <DetailButton
            accessibilityHint="Takes this capture out of your Relay inbox"
            fullWidth
            icon="trash-can-outline"
            label="Remove from inbox"
            loading={pending}
            onPress={() => void remove()}
            tone="quiet"
          />
        </>
      ) : null}
    </MessageFrame>
  );
}

/** The message screen's own frame: Lagoon canvas, a back control and the centered title. */
function MessageFrame({
  children,
  onBack,
  scroll,
}: {
  children: ReactNode;
  onBack: () => void;
  scroll: boolean;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const insets = useSafeAreaInsets();
  // The nav controls keep their 48dp square at every font size, so a two-times label still fits
  // between them on a narrow phone.
  const backSize = sizes.touchTarget;
  return (
    <SafeAreaView
      edges={["top", "left", "right"]}
      style={[styles.frame, { backgroundColor: bento.canvas }]}
    >
      <View
        style={[
          styles.nav,
          { gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.xs },
        ]}
      >
        <Pressable
          accessibilityLabel="Go back"
          accessibilityRole="button"
          hitSlop={spacing.xs}
          onPress={onBack}
          style={({ pressed }) => [
            styles.navButton,
            {
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderRadius: radii.lg,
              borderWidth: borders.hairline,
              height: backSize,
              opacity: pressed ? interaction.pressedOpacity : 1,
              width: backSize,
            },
          ]}
        >
          <Icon color={bento.ink} size={sizes.icon.lg} source="arrow-left" />
        </Pressable>
        <AppText style={{ color: bento.muted }} variant="label">
          Message
        </AppText>
        <View
          importantForAccessibility="no-hide-descendants"
          style={{ height: backSize, width: backSize }}
        />
      </View>
      <View style={[styles.frameBody, { paddingBottom: insets.bottom }]}>
        {scroll ? (
          <ScrollView
            contentContainerStyle={[
              styles.content,
              {
                gap: spacing.md,
                maxWidth: sizes.contentMaxWidth,
                paddingBottom: spacing.xxl,
                paddingHorizontal: spacing.lg,
                paddingTop: spacing.sm,
              },
            ]}
            keyboardShouldPersistTaps="handled"
          >
            {children}
          </ScrollView>
        ) : (
          <View style={styles.frameBody}>{children}</View>
        )}
      </View>
    </SafeAreaView>
  );
}

function DetailLoading() {
  const theme = useRelayTheme();
  const { bento, spacing } = theme.relay;
  return (
    <View accessibilityLiveRegion="polite" style={[styles.center, { gap: spacing.md }]}>
      <ActivityIndicator color={bento.ink} size="large" />
      <AppText style={{ color: bento.muted }} variant="caption">
        Reading this message...
      </AppText>
    </View>
  );
}

function DetailButton({
  accessibilityHint,
  accessibilityLabel,
  disabled = false,
  fullWidth = false,
  icon,
  label,
  loading = false,
  onPress,
  tone = "primary",
}: {
  accessibilityHint?: string | undefined;
  accessibilityLabel?: string | undefined;
  disabled?: boolean | undefined;
  fullWidth?: boolean | undefined;
  icon?: string | undefined;
  label: string;
  loading?: boolean | undefined;
  onPress: () => void;
  tone?: "primary" | "soft" | "quiet" | undefined;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const palette =
    tone === "primary"
      ? { background: bento.ink, foreground: bento.onInk, border: bento.ink }
      : tone === "soft"
        ? { background: bento.surfaceSoft, foreground: bento.ink, border: bento.surfaceSoft }
        : { background: "transparent", foreground: bento.muted, border: bento.line };
  const inactive = disabled || loading;
  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ busy: loading, disabled: inactive }}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        fullWidth ? styles.buttonFull : undefined,
        {
          backgroundColor: palette.background,
          borderColor: palette.border,
          borderRadius: tone === "quiet" ? radii.lg : radii.pill,
          borderWidth: borders.hairline,
          gap: spacing.xs + spacing.xxs,
          minHeight: scale(sizes.touchTarget),
          opacity: inactive
            ? interaction.disabledOpacity
            : pressed
              ? interaction.pressedOpacity
              : 1,
          paddingHorizontal: spacing.lg,
          paddingVertical: spacing.sm,
        },
      ]}
    >
      {loading ? (
        <ActivityIndicator color={palette.foreground} size="small" />
      ) : icon === undefined ? null : (
        <Icon color={palette.foreground} size={scale(sizes.icon.sm)} source={icon} />
      )}
      <AppText
        style={{ color: palette.foreground, flexShrink: 1, textAlign: "center" }}
        variant="label"
      >
        {label}
      </AppText>
    </Pressable>
  );
}

function DetailNotice({
  children,
  icon = "information-outline",
  liveRegion,
  tone = "info",
}: {
  children: string;
  icon?: string | undefined;
  liveRegion?: "polite" | "assertive" | undefined;
  tone?: "info" | "warning" | "error" | undefined;
}) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      accessibilityLiveRegion={liveRegion}
      style={[
        styles.notice,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.lg,
          borderWidth: borders.hairline,
          gap: spacing.sm,
          padding: spacing.md,
        },
      ]}
    >
      <View style={{ marginTop: spacing.xxs }}>
        <Icon
          color={tone === "error" ? bento.coral : bento.muted}
          size={scale(sizes.icon.sm)}
          source={tone === "error" ? "alert-circle-outline" : icon}
        />
      </View>
      <AppText style={[styles.noticeText, { color: bento.ink }]} variant="actionText">
        {children}
      </AppText>
    </View>
  );
}

function DetailWhyCard({
  discloses,
  lines,
  onDisclose,
  onOpenActivity,
  onToggle,
  open,
}: {
  discloses: boolean;
  lines: readonly ArchiveWhyLine[];
  onDisclose: () => void;
  onOpenActivity: () => void;
  onToggle: () => void;
  open: boolean;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <View
      style={[
        styles.why,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.xs,
        },
      ]}
    >
      <Pressable
        accessibilityHint={open ? "Hides why Relay did this" : "Shows why Relay did this"}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.whyHead,
          {
            gap: spacing.sm,
            minHeight: scale(sizes.touchTarget),
            opacity: pressed ? interaction.pressedOpacity : 1,
          },
        ]}
      >
        <Icon color={bento.ink} size={scale(sizes.icon.md)} source="eye-outline" />
        <AppText style={[styles.whyTitle, { color: bento.ink }]} variant="label">
          Why Relay did this
        </AppText>
        <Icon
          color={bento.muted}
          size={scale(sizes.icon.md)}
          source={open ? "chevron-down" : "chevron-right"}
        />
      </Pressable>
      {open ? (
        <View
          style={[
            styles.whyBody,
            {
              borderTopColor: bento.line,
              borderTopWidth: borders.hairline,
              gap: spacing.xs,
              paddingBottom: spacing.sm,
              paddingTop: spacing.sm,
            },
          ]}
        >
          {lines.map((line) => (
            <AppText key={line.key} style={{ color: bento.muted }} variant="actionText">
              <AppText
                style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
                variant="actionText"
              >
                {`${line.label}: `}
              </AppText>
              {line.text}
            </AppText>
          ))}
          {discloses ? (
            <DetailButton
              accessibilityHint="Shows every field Relay has ever sent to a model"
              icon="eye-outline"
              label="See what was disclosed"
              onPress={onDisclose}
              tone="soft"
            />
          ) : null}
          <Pressable
            accessibilityRole="link"
            onPress={onOpenActivity}
            style={({ pressed }) => [
              styles.whyLink,
              {
                minHeight: scale(sizes.touchTarget),
                opacity: pressed ? interaction.pressedOpacity : 1,
                paddingRight: spacing.lg,
              },
            ]}
          >
            <AppText style={[styles.whyLinkText, { color: bento.blue }]} variant="label">
              See Activity
            </AppText>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/** A capture opened by derived event id, kept for links from Today, app and category lists. */
function LegacyEventScreen({ id }: { id: string }) {
  const router = useRouter();
  const theme = useRelayTheme();
  const { client, session } = useAuth();
  const inbox = useInbox();
  const proposals = useProposedActions(client, session?.user.id);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<string | undefined>();
  const [whyOpen, setWhyOpen] = useState(false);

  const all = inbox.sections.flatMap((section) => section.items);
  const item: InboxItem | undefined = all.find((candidate) => candidate.id === id);

  const thread =
    item?.threadKey === undefined
      ? []
      : all
          .filter((candidate) => candidate.threadKey === item.threadKey && candidate.id !== item.id)
          .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));

  const open = item === undefined ? [] : proposals.forEvent(item.id);

  async function hide(): Promise<void> {
    if (item === undefined) return;
    setPending(true);
    setStatus(undefined);
    try {
      await inbox.hide(item.id);
      router.back();
    } catch (error: unknown) {
      logMobileError("ui.inbox_hide_failed", error, {
        code: "INBOX_HIDE_FAILED",
        integration: "supabase-postgrest",
        operation: "hideInboxEvent",
      });
      setStatus("Could not remove this from your inbox.");
    } finally {
      setPending(false);
    }
  }

  const decision =
    item === undefined ? undefined : receiptDecision(item.category, item.reviewReasons.length > 0);

  return (
    <ReceiptScreen onBack={() => router.back()} title={item?.title ?? "Receipt"}>
      {inbox.loading ? <LoadingState label="Reading this capture..." /> : null}

      {!inbox.loading && item === undefined ? (
        <FeedbackState
          detail="This capture is not in your inbox. It may have been removed."
          kind="empty"
          title="Nothing to show"
        />
      ) : null}

      {item === undefined ? null : (
        <View style={[styles.body, { gap: theme.relay.spacing.xl }]}>
          {status === undefined ? null : <StatusMessage tone="error">{status}</StatusMessage>}
          {proposals.error === undefined ? null : (
            <StatusMessage tone="error">{proposals.error}</StatusMessage>
          )}

          {/* The application, not the full source line: the title above is already the sender, and
              "RECORD · GMAIL · GOOGLE" spent the screen's second line saying Google twice. */}
          <AppText tone="muted" variant="monoMeta">
            {`${eventKindLabel(item.kind)} · ${item.appLabel}`.toUpperCase()}
          </AppText>

          <ReceiptStage label="Arrived" ordinal={1}>
            <ReceiptField
              label="Source"
              value={SOURCE_LABEL[item.source.kind] ?? item.source.kind}
            />
            <ReceiptField label="Application" value={item.appLabel} />
            <ReceiptField label="Sender" value={item.source.sender} />
            <ReceiptField label="Subject" value={item.source.subject} />
            <ReceiptField label="Received" value={formatCaptureTime(item.source.occurredAt)} />
            <ReceiptField
              label="Raw copy"
              value={
                item.retention.rawExpired
                  ? "Expired and deleted"
                  : item.retention.rawExpiresAt === undefined
                    ? "Not retained"
                    : `Expires ${formatCaptureTime(item.retention.rawExpiresAt)}`
              }
            />
          </ReceiptStage>

          <ReceiptStage label="Read" ordinal={2}>
            {item.summary === undefined ? (
              <AppText tone="muted" variant="caption">
                Relay retained no readable text for this capture.
              </AppText>
            ) : (
              <AppText>{item.summary}</AppText>
            )}
            {item.evidence.length === 0 ? (
              <AppText tone="muted" variant="caption">
                No structured facts were derived, so it was filed without any.
              </AppText>
            ) : (
              <FactChipRow evidence={item.evidence} />
            )}
            {item.processing === "pending" ? (
              <ContextualNotice accessibilityLabel="Why this item is incomplete" tone="warning">
                Relay accepted this capture but has not finished processing it, so its facts may
                still be incomplete.
              </ContextualNotice>
            ) : null}
          </ReceiptStage>

          <ReceiptStage
            label="Filed"
            ordinal={3}
            trailing={
              item.category === undefined ? null : (
                <Pressable
                  accessibilityHint="Explains what this filing method did"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: whyOpen }}
                  onPress={() => setWhyOpen(!whyOpen)}
                >
                  <AppText tone="accent" variant="caption">
                    {whyOpen ? "Hide" : "Why?"}
                  </AppText>
                </Pressable>
              )
            }
          >
            {decision === undefined ? (
              <AppText tone="muted" variant="caption">
                Relay has not filed this yet.
              </AppText>
            ) : (
              <DecisionLine decision={decision} />
            )}

            {item.reviewReasons.map((reason) => (
              <AppText key={reason} tone="warning" variant="caption">
                {reason}
              </AppText>
            ))}

            {whyOpen && item.category !== undefined ? (
              <AppText tone="muted" variant="caption">
                {METHOD_NOTE[item.category.method] ??
                  "Relay recorded this filing method but cannot describe it in this build."}
              </AppText>
            ) : null}

            {whyOpen && item.category?.method === "semantic" ? (
              <AppButton
                accessibilityHint="Shows every field Relay has ever sent to a model"
                label="See what was disclosed"
                onPress={() => router.push("/disclosures")}
                tone="secondary"
              />
            ) : null}
          </ReceiptStage>

          <ReceiptStage label="Proposed" ordinal={4}>
            {open.length === 0 ? (
              <AppText tone="muted" variant="caption">
                Relay proposed nothing for this. Filing it changed nothing outside Relay.
              </AppText>
            ) : (
              open.map((proposal) => (
                <View
                  key={proposal.id}
                  style={[
                    styles.proposal,
                    {
                      backgroundColor: theme.relay.colors.surface,
                      borderColor: theme.relay.colors.borderSubtle,
                      borderRadius: theme.relay.radii.md,
                      borderWidth: theme.relay.borders.hairline,
                    },
                  ]}
                >
                  <ProposedActionBlock
                    busy={proposals.deciding === proposal.id}
                    onApprove={() => void proposals.approve(proposal.id)}
                    onSkip={() => void proposals.skip(proposal.id)}
                    proposal={proposal}
                  />
                </View>
              ))
            )}
          </ReceiptStage>

          {thread.length === 0 ? null : (
            <ReceiptStage label="Same conversation" ordinal={5}>
              {thread.map((other) => (
                <AppText key={other.id} tone="muted" variant="caption">
                  {formatCaptureTime(other.source.occurredAt)} · {other.title}
                </AppText>
              ))}
            </ReceiptStage>
          )}

          {item.retention.rawExpired ? (
            <ContextualNotice accessibilityLabel="Raw copy retention" tone="info">
              The encrypted original expired and was deleted. This receipt is what Relay retains.
            </ContextualNotice>
          ) : null}

          <ContextualNotice accessibilityLabel="What removing does" tone="info">
            Removing takes this out of your Relay inbox only. The notification on your device is not
            touched, and nothing is deleted from the source.
          </ContextualNotice>

          <AppButton
            accessibilityHint="Takes this capture out of your Relay inbox"
            label="Remove from inbox"
            loading={pending}
            onPress={() => void hide()}
            tone="destructive"
          />
        </View>
      )}
    </ReceiptScreen>
  );
}

const styles = StyleSheet.create({
  actions: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  body: { width: "100%" },
  button: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "center",
    maxWidth: "100%",
  },
  buttonFull: { width: "100%" },
  center: { alignItems: "center", flex: 1, justifyContent: "center" },
  content: { alignSelf: "center", width: "100%" },
  frame: { flex: 1 },
  frameBody: { flex: 1 },
  head: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  headText: { flex: 1 },
  nav: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
  navButton: { alignItems: "center", justifyContent: "center" },
  notice: {
    alignItems: "flex-start",
    flexDirection: "row",
    width: "100%",
  },
  noticeText: { flex: 1 },
  proposal: { overflow: "hidden", width: "100%" },
  tagRow: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  why: { width: "100%" },
  whyBody: { width: "100%" },
  whyHead: { alignItems: "center", flexDirection: "row", width: "100%" },
  whyLink: { alignSelf: "flex-start", justifyContent: "center" },
  whyLinkText: { textDecorationLine: "underline" },
  whyTitle: { flexShrink: 1 },
});
