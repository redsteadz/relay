import type { FilterRuleVersion } from "@relay/contracts";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { BentoConfirmDialog } from "@/features/categories/components/BentoConfirmDialog";
import { useCategoryManagement } from "@/features/categories/hooks/useCategoryManagement";
import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { RuleRow } from "@/features/filters/components/RuleRow";
import {
  BentoRuleErrorBanner,
  BentoRuleLoadingRows,
  BentoRuleNote,
  BentoRuleStateCard,
} from "@/features/filters/components/BentoRuleStates";
import { useFilterRules } from "@/features/filters/hooks/useFilterRules";
import {
  filterDraftFor,
  filterSaveErrorMessage,
  filterSaveRequest,
} from "@/features/filters/models/filterPresentation";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRuleModelErrors } from "@/features/privacy/hooks/useDeviceModelErrors";
import { useAuth } from "@/lib/auth-context";
import { reportUnexpectedUiError } from "@/lib/observability";
import { fontFamilies, useRelayTheme } from "@/theme";

const EVALUATION_NOTE =
  "Checks on this phone run first. A rule reaches a model only for a clause those checks cannot decide, and only if you have set one up.";

function reportRuleUiFailure(error: unknown, operation: string): void {
  reportUnexpectedUiError(error, "ui.filter_rule_operation_failed", {
    code: "FILTER_RULE_UI_OPERATION_FAILED",
    integration: "relay-api",
    operation,
  });
}

/**
 * The rules deciding what happens to a capture, in Lagoon.
 *
 * Each card states the rule as the conditional it compiles to, so what is read is what runs. Only
 * pausing switches in place; changing a rule appends a version, so it opens the editor. A failed
 * pause keeps the dialog open with the reason instead of closing silently.
 */
export default function AutomationsScreen() {
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { bento, layout, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { client, session } = useAuth();
  const mode = useDeviceCaptureMode();
  const filters = useFilterRules(client, session?.user.id, session?.access_token);
  const categories = useCategoryManagement(client, session?.user.id);
  const modelErrors = useRuleModelErrors(mode.tenantId);
  const [disableTarget, setDisableTarget] = useState<FilterRuleVersion>();
  const [disableError, setDisableError] = useState<string>();
  const [infoOpen, setInfoOpen] = useState(false);

  // Resolved once for the whole list rather than per row: a rule names a category by id, and a row
  // that cannot say where a capture lands is much less useful.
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

  const active = filters.rules.filter((rule) => rule.enabled).length;
  const countLabel = filters.isLoading
    ? "Loading..."
    : filters.rules.length === 0
      ? "No rules yet"
      : `${String(active)} active`;

  async function applyDisable() {
    if (disableTarget === undefined) return;
    setDisableError(undefined);
    try {
      await filters.save(
        filterSaveRequest({ ...filterDraftFor(disableTarget), enabled: !disableTarget.enabled }),
      );
      setDisableTarget(undefined);
    } catch (error: unknown) {
      reportRuleUiFailure(error, "toggleFilterRule");
      setDisableError(filterSaveErrorMessage(error));
    }
  }

  function refreshRules() {
    void filters.refresh().catch((error: unknown) => {
      reportRuleUiFailure(error, "refreshFilterRules");
    });
  }

  function openNewRule() {
    filters.clearSaveError();
    router.push("/rules/editor");
  }

  const header = (
    <View style={{ gap: spacing.xs }}>
      <View style={[styles.headerRow, { gap: spacing.sm }]}>
        <View style={{ flexShrink: 1, minWidth: 0 }}>
          <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="display">
            Rules
          </AppText>
          <AppText style={{ color: bento.muted }} variant="caption">
            {countLabel}
          </AppText>
        </View>
        <View style={[styles.headerActions, { gap: spacing.sm }]}>
          <Pressable
            accessibilityHint="Explains when a model is asked"
            accessibilityLabel="How rules are evaluated"
            accessibilityRole="button"
            accessibilityState={{ expanded: infoOpen }}
            onPress={() => setInfoOpen((open) => !open)}
            style={({ pressed }) => [
              styles.infoButton,
              {
                backgroundColor: bento.surface,
                borderColor: bento.line,
                borderRadius: radii.lg,
                borderWidth: theme.relay.borders.hairline,
                height: sizes.touchTarget,
                opacity: pressed ? theme.relay.interaction.pressedOpacity : 1,
                width: sizes.touchTarget,
              },
            ]}
          >
            <Icon color={bento.ink} size={scale(sizes.icon.md)} source="information-outline" />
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
      </View>
      {infoOpen ? <BentoRuleNote text={EVALUATION_NOTE} /> : null}
    </View>
  );

  if (!filters.available) {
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
          <BentoRuleStateCard>
            <BentoCenterState
              detail="Rules are stored on this phone. This build cannot open its local rule store."
              icon="alert-outline"
              title="Rules are unavailable"
              tone="neutral"
            />
          </BentoRuleStateCard>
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
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            gap: spacing.lg,
            maxWidth: sizes.contentMaxWidth,
            paddingBottom: layout.screenBottom,
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.sm,
          },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {header}

        {filters.isLoading ? <BentoRuleLoadingRows /> : null}

        {refreshFailed ? (
          <BentoRuleErrorBanner
            message="Relay could not refresh your rules. Showing the ones already saved."
            onRetry={refreshRules}
          />
        ) : null}

        {firstLoadFailed ? (
          <BentoRuleStateCard>
            <BentoCenterState
              actions={<BentoButton label="Try again" onPress={refreshRules} tone="ghost" />}
              detail="Your rules are still safe. Check your connection and try again."
              icon="alert-outline"
              title="Couldn't load your rules"
              tone="coral"
            />
          </BentoRuleStateCard>
        ) : null}

        {empty ? (
          <BentoRuleStateCard>
            <BentoCenterState
              actions={
                <BentoButton icon="plus" label="New rule" onPress={openNewRule} tone="primary" />
              }
              detail="Describe a rule in plain language. Relay shows how it compiles, a dry run, and what a model would see before you save."
              icon="filter-variant"
              title="No rules yet"
              tone="blue"
            />
          </BentoRuleStateCard>
        ) : null}

        {filters.rules.length === 0 ? null : (
          <View style={{ gap: spacing.sm }}>
            <View style={[styles.sectionLabel, { gap: spacing.sm }]}>
              <AppText
                accessibilityRole="header"
                style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
                variant="caption"
              >
                Your rules
              </AppText>
              <AppText style={{ color: bento.muted }} variant="caption">
                {String(filters.rules.length)}
              </AppText>
            </View>
            {filters.rules.map((rule) => {
              const category =
                rule.categoryId === undefined ? undefined : namedCategories.get(rule.categoryId);
              return (
                <RuleRow
                  busy={filters.saving}
                  {...(category === undefined
                    ? {}
                    : { categoryName: category.name, categorySlug: category.slug })}
                  history={filters.historyFor(rule.seriesId)}
                  key={rule.seriesId}
                  modelError={modelErrors.get(rule.id)}
                  onOpen={() => {
                    filters.clearSaveError();
                    router.push({ params: { seriesId: rule.seriesId }, pathname: "/rules/editor" });
                  }}
                  onToggleEnabled={() => {
                    setDisableError(undefined);
                    setDisableTarget(rule);
                  }}
                  revision={rule}
                />
              );
            })}
          </View>
        )}
      </ScrollView>

      <BentoConfirmDialog
        confirmLabel={disableTarget?.enabled === true ? "Pause rule" : "Enable rule"}
        detail={
          disableTarget?.enabled === true
            ? "While this rule is paused, messages it filed move to Unfiled unless another rule matches them. Enable it again to file them back. Messages in archived categories stay where they are."
            : "This rule starts filing again, including saved messages that match it, unless another rule matches them first. Messages in archived categories stay where they are."
        }
        errorMessage={disableError}
        loading={filters.saving}
        onCancel={() => {
          if (!filters.saving) setDisableTarget(undefined);
        }}
        onConfirm={() => void applyDisable()}
        title={disableTarget?.enabled === true ? "Pause this rule?" : "Enable this rule?"}
        visible={disableTarget !== undefined}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  content: { alignSelf: "center", width: "100%" },
  headerActions: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  headerRow: {
    alignItems: "flex-start",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    width: "100%",
  },
  infoButton: { alignItems: "center", justifyContent: "center" },
  root: { flex: 1 },
  sectionLabel: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    width: "100%",
  },
});
