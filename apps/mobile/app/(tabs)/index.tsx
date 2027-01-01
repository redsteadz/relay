import { useRouter } from "expo-router";
import { useMemo } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useArchiveVisuals } from "@/features/inbox/hooks/useArchiveVisuals";
import { BentoTodayHeader } from "@/features/today/components/BentoTodayHeader";
import { BentoTodayNeedsCard } from "@/features/today/components/BentoTodayNeedsCard";
import { BentoTodaySources } from "@/features/today/components/BentoTodaySources";
import {
  BentoTodayEmpty,
  BentoTodayLoading,
  BentoTodaySectionLabel,
} from "@/features/today/components/BentoTodayStates";
import { BentoTodayTiles } from "@/features/today/components/BentoTodayTiles";
import { useTodayArchive } from "@/features/today/hooks/useTodayArchive";
import {
  pickTodayNeedsYou,
  presentTodayNeedsCard,
  todayArrivalBars,
  todayBounds,
  todayCounts,
  todayDateLabel,
  todaySources,
  todaySourcesNeedingYou,
} from "@/features/today/models/todayPresentation";
import { useRelayTheme } from "@/theme";

/**
 * Today: what arrived today, what still needs a person, and which apps sent the most.
 *
 * The screen reads the permanent archive on the phone, so it works signed in or out. Everything
 * below the header is drawn from two complete reads: today's messages and every message still
 * waiting in Needs you. A failed read shows a retry instead of partial counts; a background
 * refresh keeps the loaded day visible while it runs.
 */
export default function TodayScreen() {
  const router = useRouter();
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { bento, layout, spacing } = theme.relay;
  const archive = useTodayArchive();
  const data = archive.data;
  const now = useMemo(() => new Date(), [data]);

  const counts = useMemo(() => todayCounts(data?.today ?? [], data?.needsYou ?? []), [data]);
  const needsItem = useMemo(() => pickTodayNeedsYou(data?.needsYou ?? []), [data]);
  const bars = useMemo(() => todayArrivalBars(data?.today ?? []), [data]);
  const applicationIds = useMemo(() => {
    const ids = new Set<string>();
    for (const app of data?.sources ?? []) {
      if (app.applicationId !== null && app.applicationId !== undefined) {
        ids.add(app.applicationId);
      }
    }
    if (needsItem?.applicationId !== undefined) ids.add(needsItem.applicationId);
    return [...ids];
  }, [data, needsItem]);
  const visuals = useArchiveVisuals(applicationIds);
  const needsYouKeys = useMemo(
    () => todaySourcesNeedingYou(data?.needsYou ?? [], todayBounds(now)),
    [data, now],
  );
  const sources = useMemo(
    () => todaySources(data?.sources ?? [], needsYouKeys, visuals.labels, visuals.smsPackage),
    [data, needsYouKeys, visuals.labels, visuals.smsPackage],
  );
  const needsCard = useMemo(
    () =>
      needsItem === null
        ? null
        : presentTodayNeedsCard(needsItem, {
            labels: visuals.labels,
            now,
            smsPackage: visuals.smsPackage,
          }),
    [needsItem, visuals.labels, visuals.smsPackage, now],
  );

  const firstLoad = archive.loading && data === undefined;
  const failed = !archive.loading && data === undefined;

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: bento.canvas,
          paddingTop: insets.top,
        },
      ]}
    >
      <BentoTodayHeader
        dateLabel={todayDateLabel(now)}
        onOpenActivity={() => router.push("/activity")}
      />

      {firstLoad ? (
        archive.stillCounting ? (
          <View style={[styles.fill, { paddingHorizontal: spacing.lg }]}>
            <BentoCenterState
              detail="Reading today's messages on this phone."
              icon="timer-sand"
              title="Still counting today"
              tone="sky"
            />
          </View>
        ) : (
          <ScrollView
            contentContainerStyle={[
              styles.content,
              {
                gap: spacing.lg,
                paddingBottom: layout.screenBottom,
                paddingHorizontal: spacing.lg,
                paddingTop: spacing.md,
              },
            ]}
            showsVerticalScrollIndicator={false}
          >
            <BentoTodayLoading />
          </ScrollView>
        )
      ) : failed ? (
        <View style={[styles.fill, { paddingHorizontal: spacing.lg }]}>
          <BentoCenterState
            actions={<BentoButton label="Try again" onPress={archive.reload} />}
            detail="Your messages are still on this phone."
            icon="alert-outline"
            title="Couldn't open today."
            tone="coral"
          />
        </View>
      ) : data === undefined ? null : (
        <ScrollView
          contentContainerStyle={[
            styles.content,
            {
              gap: spacing.lg,
              paddingBottom: layout.screenBottom,
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.md,
            },
          ]}
          showsVerticalScrollIndicator={false}
        >
          <BentoTodayTiles bars={bars} counts={counts} />

          <View style={{ gap: spacing.sm }}>
            <BentoTodaySectionLabel label="Needs you" trailing={String(counts.needsYou)} />
            {needsItem !== null && needsCard !== null ? (
              <BentoTodayNeedsCard
                card={needsCard}
                icons={visuals.icons}
                item={needsItem}
                onOpen={() =>
                  router.push({
                    pathname: "/inbox/[id]",
                    params: { id: needsItem.id, profileId: needsItem.profileId },
                  })
                }
              />
            ) : (
              <BentoTodayEmpty
                detail="You're all caught up."
                icon="check-circle-outline"
                title="Nothing needs you"
              />
            )}
          </View>

          <View style={{ gap: spacing.sm }}>
            <BentoTodaySectionLabel
              label="Top sources"
              trailing={counts.captured > 0 ? `${String(counts.captured)} total` : undefined}
            />
            {sources.length > 0 ? (
              <BentoTodaySources icons={visuals.icons} sources={sources} />
            ) : (
              <BentoTodayEmpty
                detail="New notifications show up here."
                icon="inbox-outline"
                title="Nothing arrived today"
              />
            )}
          </View>

          <AppText style={{ color: bento.muted }} variant="caption">
            Captured, filed and sources cover today in your own time zone.
          </AppText>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1 },
  fill: { flex: 1 },
  root: { flex: 1 },
});
