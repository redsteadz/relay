import { router } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { BentoActivityRow } from "@/features/activity/components/BentoActivityRow";
import {
  BentoActivityFilterChip,
  BentoActivityLoadingRows,
  BentoActivityNotice,
  BentoActivityStateCard,
  BentoActivityTopBar,
} from "@/features/activity/components/BentoActivityStates";
import { useActivityTimeline } from "@/features/activity/hooks/useActivityTimeline";
import { useLocalActivity } from "@/features/activity/hooks/useLocalActivity";
import {
  activityCounts,
  activityFiltersFor,
  filterActivityEntries,
  groupBentoActivityByDay,
  serverActivityEntries,
  type ActivityFilterKey,
} from "@/features/activity/models/localActivityPresentation";
import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useAuth } from "@/lib/auth-context";
import { demoModeEnabled } from "@/lib/demo/mode";
import { localStoreSupported } from "@/lib/local-store";
import { reportUnexpectedUiError } from "@/lib/observability";
import { fontFamilies, useRelayTheme } from "@/theme";

const EMPTY_FILTER: Record<Exclude<ActivityFilterKey, "all">, { detail: string; title: string }> = {
  action: {
    detail: "Relay has not proposed an action on this phone. Actions still need an account.",
    title: "No actions yet",
  },
  error: {
    detail: "Failed model calls appear here with the reason and what to fix.",
    title: "No model errors",
  },
  model: {
    detail: "When a rule asks your model on this phone, the field names and decision appear here.",
    title: "No model calls yet",
  },
  quiet: {
    detail: "When a quiet rule watches or acts on a notification, its verdict appears here.",
    title: "No quiet verdicts yet",
  },
  retention: {
    detail: "When raw copies are deleted, the record appears here.",
    title: "No retention records yet",
  },
  rule: {
    detail: "Saving, editing, pausing or enabling a rule appears here.",
    title: "No rule changes yet",
  },
  source: {
    detail: "Connected or removed sources appear here.",
    title: "No source records yet",
  },
};

function reportActivityUiFailure(error: unknown): void {
  reportUnexpectedUiError(error, "ui.activity_refresh_failed", {
    code: "ACTIVITY_UI_REFRESH_FAILED",
    integration: "supabase-postgrest",
    operation: "refreshActivity",
  });
}

/**
 * Everything Relay did, in one column.
 *
 * On a local-only phone with no account this reads what the phone recorded: rule saves, model
 * calls (including failures), and quiet verdicts. Signed into a hosted account it falls back to the
 * account ledger, disclosures and audit trail, so the screen is never only a sign-in gate.
 */
export default function ActivityScreen() {
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { bento, layout, sizes, spacing } = theme.relay;
  const { client, session } = useAuth();
  const mode = useDeviceCaptureMode();
  const localTenantId = demoModeEnabled()
    ? mode.tenantId
    : session === null && localStoreSupported()
      ? mode.tenantId
      : undefined;
  const usingLocal = localTenantId !== undefined;

  const local = useLocalActivity(localTenantId);
  const server = useActivityTimeline(client, session?.user.id, session?.access_token);
  const [filter, setFilter] = useState<ActivityFilterKey>("all");

  const entries = usingLocal ? local.entries : serverActivityEntries(server.entries);
  const filters = activityFiltersFor(entries);
  const activeFilter = filters.some((entry) => entry.key === filter) ? filter : "all";
  const counts = activityCounts(entries);
  const visible = filterActivityEntries(entries, activeFilter);
  const days = groupBentoActivityByDay(visible);

  const loading = usingLocal ? local.loading : server.isLoading;
  const failedEntirely = usingLocal
    ? local.error && entries.length === 0
    : server.ledgerUnavailable && server.disclosuresUnavailable && server.auditUnavailable;
  const refreshError = usingLocal ? local.error && entries.length > 0 : false;
  const refreshing = usingLocal ? local.refreshing : server.refreshing;

  function refreshActivity() {
    if (usingLocal) {
      void local.refresh();
      return;
    }
    void server.refresh().catch(reportActivityUiFailure);
  }

  const header = (
    <>
      <BentoActivityTopBar onBack={() => router.back()} />
      <AppText style={{ color: bento.muted }} variant="caption">
        {usingLocal
          ? "What Relay did on this phone. No account needed."
          : "Everything Relay has recorded for this account."}
      </AppText>
    </>
  );

  if (session === null && !usingLocal) {
    return (
      <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
        <ScrollView
          contentContainerStyle={[
            styles.content,
            {
              gap: spacing.lg,
              maxWidth: sizes.contentMaxWidth,
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.sm,
            },
          ]}
        >
          {header}
          <BentoActivityStateCard>
            <BentoCenterState
              actions={
                <BentoButton
                  label="Sign in to see activity"
                  onPress={() =>
                    router.push({ params: { reason: "activity" }, pathname: "/sign-in" })
                  }
                  tone="primary"
                />
              }
              detail="The timeline is account-owned. Sign in to see what Relay proposed, what you decided, and what was ever sent to a model."
              icon="shield-check-outline"
              title="Sign in to see activity"
              tone="neutral"
            />
          </BentoActivityStateCard>
        </ScrollView>
      </View>
    );
  }

  const emptyFilter = activeFilter === "all" ? undefined : EMPTY_FILTER[activeFilter];

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            gap: spacing.lg,
            maxWidth: sizes.contentMaxWidth,
            paddingBottom: layout.screenBottom + insets.bottom,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          },
        ]}
        refreshControl={
          <RefreshControl
            colors={[bento.blue]}
            onRefresh={refreshActivity}
            refreshing={refreshing}
            tintColor={bento.blue}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {header}

        <View style={[styles.filters, { gap: spacing.sm }]}>
          {filters.map((item) => (
            <BentoActivityFilterChip
              count={counts.get(item.key) ?? 0}
              key={item.key}
              label={item.label}
              onPress={() => setFilter(item.key)}
              selected={activeFilter === item.key}
            />
          ))}
        </View>

        {!usingLocal && activeFilter === "all" && server.pendingCount > 0 ? (
          <BentoActivityNotice
            message={
              server.pendingCount === 1
                ? "1 action is waiting for your decision in the inbox."
                : `${String(server.pendingCount)} actions are waiting for your decision in the inbox.`
            }
            tone="butter"
          />
        ) : null}

        {!usingLocal && !failedEntirely ? (
          <>
            {server.ledgerUnavailable ? (
              <BentoActivityNotice
                message="Approvals and retries could not be loaded, so this timeline is incomplete."
                tone="butter"
              />
            ) : null}
            {server.disclosuresUnavailable ? (
              <BentoActivityNotice
                message="Disclosure history could not be loaded, so this timeline is incomplete. It does not mean nothing was disclosed."
                tone="butter"
              />
            ) : null}
            {server.auditUnavailable ? (
              <BentoActivityNotice
                message="Rule, retention and source records could not be loaded, so this timeline is incomplete."
                tone="butter"
              />
            ) : null}
          </>
        ) : null}

        {refreshError ? (
          <BentoActivityNotice
            message="Couldn't refresh activity. Pull down to try again."
            tone="coral"
          />
        ) : null}

        {loading ? <BentoActivityLoadingRows /> : null}

        {failedEntirely && !loading ? (
          <BentoActivityStateCard>
            <BentoCenterState
              actions={<BentoButton label="Try again" onPress={refreshActivity} tone="ghost" />}
              detail={
                usingLocal
                  ? "Relay could not read the history saved on this phone. Try again."
                  : "Relay could not load your activity. Check your connection and retry."
              }
              icon="alert-outline"
              title="Couldn't load activity"
              tone="coral"
            />
          </BentoActivityStateCard>
        ) : null}

        {!loading && !failedEntirely && entries.length === 0 ? (
          <BentoActivityStateCard>
            <BentoCenterState
              detail={
                usingLocal
                  ? "When a rule is saved, a model is asked, or a quiet rule decides, it appears here."
                  : "When Relay proposes an action or sends allowlisted fields to a model, the record appears here."
              }
              icon="clock-outline"
              title="Nothing has happened yet"
              tone="blue"
            />
          </BentoActivityStateCard>
        ) : null}

        {!loading &&
        !failedEntirely &&
        entries.length > 0 &&
        visible.length === 0 &&
        emptyFilter !== undefined ? (
          <BentoActivityStateCard>
            <BentoCenterState
              actions={
                <BentoButton label="Show all" onPress={() => setFilter("all")} tone="ghost" />
              }
              detail={emptyFilter.detail}
              icon="clock-outline"
              title={emptyFilter.title}
              tone="neutral"
            />
          </BentoActivityStateCard>
        ) : null}

        {!loading && !failedEntirely
          ? days.map((group) => (
              <View key={group.day} style={{ gap: spacing.sm }}>
                <AppText
                  accessibilityRole="header"
                  style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
                  variant="caption"
                >
                  {group.day}
                </AppText>
                <View style={{ gap: spacing.sm }}>
                  {group.entries.map((entry) => (
                    <BentoActivityRow entry={entry} key={entry.id} />
                  ))}
                </View>
              </View>
            ))
          : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { alignSelf: "center", width: "100%" },
  filters: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  root: { flex: 1 },
});
