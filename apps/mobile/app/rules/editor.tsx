import { randomUUID } from "expo-crypto";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from "react-native";
import { Switch } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { useCategoryManagement } from "@/features/categories/hooks/useCategoryManagement";
import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import {
  BentoField,
  BentoChoiceChip,
  BentoRuleNotice,
  BentoRuleTopBar,
} from "@/features/filters/components/BentoRuleForm";
import { BentoRuleCompiled, BentoRuleDryRun } from "@/features/filters/components/BentoRulePreview";
import {
  BentoRuleLoadingRows,
  BentoRuleStateCard,
} from "@/features/filters/components/BentoRuleStates";
import { useFilterRules } from "@/features/filters/hooks/useFilterRules";
import {
  filterDraftFor,
  filterIntentError,
  filterNameError,
  filterSaveErrorMessage,
  filterSaveRequest,
  previewFilterCompilation,
  ruleCategoryChoices,
  type FilterDraft,
} from "@/features/filters/models/filterPresentation";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useRuleModelErrors } from "@/features/privacy/hooks/useDeviceModelErrors";
import { useAuth } from "@/lib/auth-context";
import { reportUnexpectedUiError } from "@/lib/observability";
import { fontFamilies, useRelayTheme } from "@/theme";

/**
 * One rule in Lagoon: what it is called, what it matches, the exact compiled plan, a dry run, and
 * where a match is filed.
 *
 * The preview under the match field is produced by `@relay/domain`, the same compiler and evaluator
 * the device runs, so what is shown is the behaviour the rule would have. No numbered stages: the
 * fields and their consequences read top to bottom in the order a person thinks about them.
 */
export default function RuleEditorScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const theme = useRelayTheme();
  const { bento, borders, layout, radii, sizes, spacing } = theme.relay;
  const { seriesId } = useLocalSearchParams<{ seriesId?: string }>();
  const { client, session } = useAuth();
  const mode = useDeviceCaptureMode();
  const filters = useFilterRules(client, session?.user.id, session?.access_token);
  const categories = useCategoryManagement(client, session?.user.id);
  const modelErrors = useRuleModelErrors(mode.tenantId);

  const existing =
    seriesId === undefined ? undefined : filters.rules.find((rule) => rule.seriesId === seriesId);
  const [draft, setDraft] = useState<FilterDraft | undefined>();
  const [attempted, setAttempted] = useState(false);
  // One key for the rule this screen creates, sent on every save from it. A save that was stored
  // after Relay stopped waiting then returns that rule on retry instead of adding a second one.
  const [creationKey] = useState(randomUUID);

  // The stored revision arrives after the first paint, so the draft is seeded from it once rather
  // than held in sync: re-seeding on every render would discard what a person had typed.
  const current = draft ?? filterDraftFor(existing);
  const seeded = draft !== undefined || seriesId === undefined || existing !== undefined;
  const opening = filters.isLoading && !seeded;
  const missing = seriesId !== undefined && !seeded && !filters.isLoading;

  const descriptors = categories.activeCustom
    .concat(categories.systemCategories)
    .map((category) => ({ name: category.name, slug: category.slug }));
  // A rule already filing into an archived category still shows that category as its selected
  // target, so pausing or renaming it does not look like clearing where it files.
  const options = ruleCategoryChoices(
    categories.activeCustom.concat(categories.systemCategories),
    categories.archivedCustom,
    existing?.categoryId,
  );
  const archivedTarget = options.find((option) => option.archived);

  // Compiled on every keystroke because it is a pure, synchronous function over a bounded intent.
  // The preview on screen is therefore always the plan for the text on screen.
  const preview = previewFilterCompilation(current.intent.trim(), descriptors);
  const nameError = attempted ? filterNameError(current.name) : undefined;
  const intentError = attempted ? filterIntentError(current.intent) : undefined;
  const nextVersion = existing === undefined ? 1 : existing.version + 1;
  const existingError = existing === undefined ? undefined : modelErrors.get(existing.id);

  function update(patch: Partial<FilterDraft>) {
    setDraft({ ...current, ...patch });
  }

  async function save() {
    setAttempted(true);
    if (
      filterNameError(current.name) !== undefined ||
      filterIntentError(current.intent) !== undefined
    ) {
      return;
    }
    try {
      await filters.save(filterSaveRequest(current, creationKey));
      router.back();
    } catch (error: unknown) {
      // The fixed save message stays visible below; this only keeps the rejection observable.
      reportUnexpectedUiError(error, "ui.filter_rule_operation_failed", {
        code: "FILTER_RULE_UI_OPERATION_FAILED",
        integration: "relay-api",
        operation: "saveFilterRule",
      });
    }
  }

  const title = existing === undefined && seriesId === undefined ? "New rule" : "Edit rule";

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.fill}
      >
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
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <BentoRuleTopBar onBack={() => router.back()} title={title} />

          {opening ? <BentoRuleLoadingRows /> : null}

          {missing ? (
            <BentoRuleStateCard>
              {filters.loadError == null ? (
                <BentoCenterState
                  actions={
                    <BentoButton label="Back to rules" onPress={() => router.back()} tone="ghost" />
                  }
                  detail="It may have been removed on another device or in another tab."
                  icon="filter-variant"
                  title="This rule is no longer here"
                  tone="neutral"
                />
              ) : (
                <BentoCenterState
                  actions={
                    <BentoButton
                      label="Try again"
                      onPress={() => void filters.refresh()}
                      tone="ghost"
                    />
                  }
                  detail="Your rules are still safe. Check your connection and try again."
                  icon="alert-outline"
                  title="Couldn't open this rule"
                  tone="coral"
                />
              )}
            </BentoRuleStateCard>
          ) : null}

          {!opening && !missing && seeded ? (
            <>
              <AppText style={{ color: bento.muted }} variant="caption">
                {existing === undefined
                  ? "New rule · saves as v1"
                  : `Editing v${String(existing.version)} · saves as v${String(nextVersion)}`}
              </AppText>

              {existingError === undefined ? null : (
                <BentoRuleNotice message={existingError} title="Last model error" />
              )}

              <BentoField
                error={nameError}
                label="Name"
                maxLength={80}
                onChangeText={(name) => update({ name })}
                placeholder="Receipts"
                value={current.name}
              />

              <BentoField
                error={intentError}
                hint="Relay compiles this as you type. The preview below is exactly how it will decide."
                label="What it should match"
                maxLength={4000}
                multiline
                onChangeText={(intent) => update({ intent })}
                placeholder="Receipts from my bank over 50 USD"
                value={current.intent}
              />

              <View style={{ gap: spacing.sm }}>
                <AppText
                  style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
                  variant="caption"
                >
                  How it compiles
                </AppText>
                {preview.status === "incomplete" ? (
                  <View
                    style={{
                      backgroundColor: bento.surface,
                      borderColor: bento.line,
                      borderRadius: radii.xl,
                      borderWidth: borders.hairline,
                      padding: spacing.md,
                    }}
                  >
                    <AppText style={{ color: bento.muted }} variant="body">
                      {preview.message}
                    </AppText>
                  </View>
                ) : (
                  <>
                    <BentoRuleCompiled compilation={preview.compilation} />
                    <View style={{ gap: spacing.sm, paddingTop: spacing.xs }}>
                      <AppText
                        style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
                        variant="caption"
                      >
                        Dry run
                      </AppText>
                      <BentoRuleDryRun plan={preview.compilation.plan} />
                    </View>
                  </>
                )}
              </View>

              <View style={{ gap: spacing.sm }}>
                <AppText
                  style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
                  variant="caption"
                >
                  Where it files
                </AppText>
                <AppText style={{ color: bento.muted }} variant="caption">
                  A rule with no category still decides, but the capture is filed without one.
                </AppText>
                <View style={[styles.categories, { gap: spacing.sm }]}>
                  <BentoChoiceChip
                    accessibilityHint="Files matching captures without naming a category"
                    label="No category"
                    onPress={() => update({ categoryId: undefined })}
                    selected={current.categoryId === undefined}
                  />
                  {options.map((category) => (
                    <BentoChoiceChip
                      accessibilityHint={
                        category.archived
                          ? `Targets ${category.name}, which is archived`
                          : `Files matching captures into ${category.name}`
                      }
                      key={category.id}
                      label={category.label}
                      onPress={() => update({ categoryId: category.id })}
                      selected={current.categoryId === category.id}
                    />
                  ))}
                </View>
                {archivedTarget === undefined || current.categoryId !== archivedTarget.id ? null : (
                  <BentoRuleNotice
                    message={`${archivedTarget.name} is archived. This rule keeps it as its category, but new matches will not be filed there.`}
                    tone="butter"
                  />
                )}
                {categories.loadError === null || categories.loadError === undefined ? null : (
                  <AppText style={{ color: bento.muted }} variant="caption">
                    Categories could not be loaded. You can still save without one.
                  </AppText>
                )}
              </View>

              <View
                style={[
                  styles.enabledRow,
                  {
                    backgroundColor: bento.surface,
                    borderColor: bento.line,
                    borderRadius: radii.xl,
                    borderWidth: borders.hairline,
                    gap: spacing.md,
                    minHeight: sizes.touchTarget,
                    padding: spacing.md,
                  },
                ]}
              >
                <View style={{ flex: 1, gap: spacing.xxs, minWidth: 0 }}>
                  <AppText
                    style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
                    variant="label"
                  >
                    Enabled
                  </AppText>
                  <AppText style={{ color: bento.muted }} variant="caption">
                    A paused rule keeps its history and stops deciding anything.
                  </AppText>
                </View>
                <Switch
                  accessibilityLabel="Enabled"
                  color={bento.blue}
                  onValueChange={(enabled) => update({ enabled })}
                  value={current.enabled}
                />
              </View>

              {existing === undefined ? null : (
                <AppText style={{ color: bento.muted }} variant="caption">
                  Saving appends v{String(nextVersion)}. v{String(existing.version)} is kept and
                  stays inspectable.
                </AppText>
              )}

              {filters.saveError === null || filters.saveError === undefined ? null : (
                <BentoRuleNotice message={filterSaveErrorMessage(filters.saveError)} />
              )}

              <BentoButton
                fullWidth
                label={existing === undefined ? "Save v1" : `Save as v${String(nextVersion)}`}
                large
                loading={filters.saving}
                onPress={() => void save()}
                tone="primary"
              />
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  categories: { flexDirection: "row", flexWrap: "wrap" },
  content: { alignSelf: "center", width: "100%" },
  enabledRow: { alignItems: "center", flexDirection: "row" },
  fill: { flex: 1 },
  root: { flex: 1 },
});
