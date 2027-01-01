import type { FilterRuleVersion } from "@relay/contracts";
import { router } from "expo-router";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { useCategoryManagement } from "@/features/categories/hooks/useCategoryManagement";
import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { BentoRuleRow } from "@/features/filters/components/BentoRuleRow";
import { RuleErrorBanner, RuleNotice } from "@/features/filters/components/RuleNotice";
import { useFilterRules } from "@/features/filters/hooks/useFilterRules";
import {
  filterDraftFor,
  filterSaveErrorMessage,
  filterSaveRequest,
} from "@/features/filters/models/filterPresentation";
import { ruleApplicationIds } from "@/features/filters/models/rulePresentation";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useArchiveVisuals } from "@/features/inbox/hooks/useArchiveVisuals";
import { useRuleModelErrors } from "@/features/privacy/hooks/useDeviceModelErrors";
import { useAuth } from "@/lib/auth-context";
import { reportUnexpectedUiError } from "@/lib/observability";
import { useRelayTheme } from "@/theme";

function reportRuleUiFailure(error: unknown, operation: string): void {
  reportUnexpectedUiError(error, "ui.filter_rule_operation_failed", {
    code: "FILTER_RULE_UI_OPERATION_FAILED",
    integration: "relay-api",
    operation,
  });
}

function RuleLoadingRows() {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  return (
    <View
      accessibilityLabel="Loading rules"
      accessibilityRole="progressbar"
      style={{ gap: spacing.sm }}
    >
      {[0, 1, 2].map((index) => (
        <View
          key={index}
          style={{
            alignItems: "center",
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.xl,
            borderWidth: borders.hairline,
            flexDirection: "row",
            gap: spacing.sm,
            opacity: index === 2 ? 0.7 : 1,
            padding: spacing.md,
          }}
        >
          <View
            style={{
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.md,
              height: sizes.tile,
              width: sizes.tile,
            }}
          />
          <View style={{ flex: 1, gap: spacing.xs }}>
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.xs,
                height: spacing.md,
                width: "52%",
              }}
            />
            <View
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.pill,
                height: spacing.md,
                width: spacing.xxl + spacing.xl,
              }}
            />
          </View>
        </View>
      ))}
    </View>
  );
}

function StateCard({ children }: { children: ReactNode }) {
  const theme = useRelayTheme();
  const { bento, borders, radii } = theme.relay;
  return (
    <View
      style={{
        backgroundColor: bento.surface,
        borderColor: bento.line,
        borderRadius: radii.xl,
        borderWidth: borders.hairline,
        overflow: "hidden",
      }}
    >
      {children}
    </View>
  );
}

export default function AutomationsScreen() {
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { bento, borders, interaction, layout, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { client, session } = useAuth();
  const mode = useDeviceCaptureMode();
  const filters = useFilterRules(client, session?.user.id, session?.access_token);
  const categories = useCategoryManagement(client, session?.user.id);
  const modelErrors = useRuleModelErrors(mode.tenantId);
  const [togglingId, setTogglingId] = useState<string>();
  const [toggleError, setToggleError] = useState<string>();

  const namedCategories = useMemo(() => {
    const named = new Map<string, { name: string; slug: string }>();
    for (const category of [
      ...categories.activeCustom,
      ...categories.archivedCustom,
      ...categories.systemCategories,
    ]) {
      named.set(category.id, { name: category.name, slug: category.slug });
    }
    return named;
  }, [categories.activeCustom, categories.archivedCustom, categories.systemCategories]);

  const appIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rule of filters.rules) {
      for (const id of ruleApplicationIds(rule)) ids.add(id);
    }
    return [...ids].sort();
  }, [filters.rules]);
  const visuals = useArchiveVisuals(appIds);

  const activeCount = filters.rules.filter((rule) => rule.enabled).length;
  const countLabel = filters.isLoading
    ? "Loading..."
    : filters.rules.length === 0
      ? "No rules yet"
      : `${String(activeCount)} active`;

  function openNewRule() {
    filters.clearSaveError();
    router.push("/rules/editor");
  }

  async function toggleRule(rule: FilterRuleVersion) {
    if (filters.saving) return;
    setToggleError(undefined);
    setTogglingId(rule.seriesId);
    try {
      await filters.save(filterSaveRequest({ ...filterDraftFor(rule), enabled: !rule.enabled }));
    } catch (error: unknown) {
      reportRuleUiFailure(error, "toggleFilterRule");
      setToggleError(filterSaveErrorMessage(error));
    } finally {
      setTogglingId(undefined);
    }
  }

  const header = (
    <View style={[styles.header, { gap: spacing.sm, paddingTop: spacing.sm }]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="display">
          Rules
        </AppText>
        <AppText style={{ color: bento.muted }} variant="caption">
          {countLabel}
        </AppText>
      </View>
      <Pressable
        accessibilityLabel="Settings"
        accessibilityRole="button"
        onPress={() => router.push("/settings")}
        style={({ pressed }) => [
          styles.square,
          {
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.lg,
            borderWidth: borders.hairline,
            height: sizes.touchTarget,
            opacity: pressed ? interaction.pressedOpacity : 1,
            width: sizes.touchTarget,
          },
        ]}
      >
        <Icon color={bento.ink} size={scale(sizes.icon.md + 1)} source="cog-outline" />
      </Pressable>
      <BentoButton
        accessibilityLabel="New rule"
        disabled={!filters.available}
        icon="plus"
        label="New rule"
        onPress={openNewRule}
        tone="blue"
      />
    </View>
  );

  const scrollContent = [
    styles.content,
    {
      gap: spacing.md,
      maxWidth: sizes.contentMaxWidth,
      paddingBottom: layout.screenBottom + insets.bottom,
      paddingHorizontal: spacing.lg,
    },
  ];

  if (!filters.available) {
    return (
      <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
        <ScrollView contentContainerStyle={scrollContent}>
          {header}
          <StateCard>
            <BentoCenterState
              detail="Rules are stored on this phone. This build cannot open its local rule store."
              icon="alert-outline"
              title="Rules are unavailable"
              tone="neutral"
            />
          </StateCard>
        </ScrollView>
      </View>
    );
  }

  const firstLoadFailed =
    !filters.isLoading && filters.loadError != null && filters.rules.length === 0;
  const refreshFailed = filters.loadError != null && filters.rules.length > 0;
  const empty = !filters.isLoading && filters.loadError == null && filters.rules.length === 0;

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <ScrollView contentContainerStyle={scrollContent} showsVerticalScrollIndicator={false}>
        {header}

        {toggleError === undefined ? null : <RuleNotice message={toggleError} />}

        {filters.isLoading ? <RuleLoadingRows /> : null}

        {refreshFailed ? (
          <RuleErrorBanner
            message="Could not refresh your rules. Showing the ones already saved."
            onRetry={() => {
              void filters.refresh().catch((error: unknown) => {
                reportRuleUiFailure(error, "refreshFilterRules");
              });
            }}
          />
        ) : null}

        {firstLoadFailed ? (
          <StateCard>
            <BentoCenterState
              actions={
                <BentoButton
                  label="Try again"
                  onPress={() => {
                    void filters.refresh().catch((error: unknown) => {
                      reportRuleUiFailure(error, "refreshFilterRules");
                    });
                  }}
                  tone="ghost"
                />
              }
              detail="Check your connection and try again."
              icon="alert-outline"
              title="Couldn't load your rules"
              tone="coral"
            />
          </StateCard>
        ) : null}

        {empty ? (
          <StateCard>
            <BentoCenterState
              actions={
                <BentoButton icon="plus" label="New rule" onPress={openNewRule} tone="blue" />
              }
              detail="Pick apps and write one sentence."
              icon="filter-variant"
              title="No rules yet"
              tone="blue"
            />
          </StateCard>
        ) : null}

        {filters.rules.length === 0 ? null : (
          <View style={{ gap: spacing.sm }}>
            {filters.rules.map((rule) => {
              const category =
                rule.categoryId === undefined ? undefined : namedCategories.get(rule.categoryId);
              return (
                <BentoRuleRow
                  applicationIds={ruleApplicationIds(rule)}
                  busy={filters.saving || togglingId === rule.seriesId}
                  categoryName={category?.name}
                  icons={visuals.icons}
                  key={rule.seriesId}
                  labels={visuals.labels}
                  modelError={modelErrors.get(rule.id)}
                  onOpen={() => {
                    filters.clearSaveError();
                    router.push({ params: { seriesId: rule.seriesId }, pathname: "/rules/editor" });
                  }}
                  onToggleEnabled={() => void toggleRule(rule)}
                  revision={rule}
                />
              );
            })}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { alignSelf: "center", width: "100%" },
  header: { alignItems: "center", flexDirection: "row", width: "100%" },
  root: { flex: 1 },
  square: { alignItems: "center", justifyContent: "center" },
});
