import type { FilterPlan } from "@relay/contracts";
import { randomUUID } from "expo-crypto";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { Icon, Switch } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText, KeyboardAwareView } from "@/components/ui";
import { useCategoryManagement } from "@/features/categories/hooks/useCategoryManagement";
import {
  useDeviceCaptureCapabilities,
  useDeviceCaptureMode,
} from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { useSelectableNotificationApps } from "@/features/device-capture/hooks/useSelectableNotificationApps";
import { RuleAppStack } from "@/features/filters/components/RuleAppStack";
import { RuleAppsSheet, type RuleAppChoice } from "@/features/filters/components/RuleAppsSheet";
import {
  RuleCategoriesSheet,
  type RuleCategoryOption,
} from "@/features/filters/components/RuleCategoriesSheet";
import { RuleMessageCard } from "@/features/filters/components/RuleMessageCard";
import { RuleNotice, RuleStateCard } from "@/features/filters/components/RuleNotice";
import { useFilterRules } from "@/features/filters/hooks/useFilterRules";
import { useRuleMessages } from "@/features/filters/hooks/useRuleMessages";
import {
  applicationIdsInPlan,
  filterIntentError,
  filterSaveErrorMessage,
  filterSaveRequest,
  previewFilterCompilation,
  previewFilterOutcomes,
} from "@/features/filters/models/filterPresentation";
import {
  editableRuleFromRevision,
  ruleIntentFromAppsAndSentence,
  ruleNameFromSentence,
  rulePartsError,
} from "@/features/filters/models/ruleBuilder";
import { tryRuleOnMessages } from "@/features/filters/models/ruleTry";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { BentoSheet } from "@/features/inbox/components/bento/BentoSheet";
import { BentoSheetHeader } from "@/features/inbox/components/bento/BentoSheetHeader";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { BentoTextField } from "@/features/inbox/components/bento/BentoTextField";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useArchiveVisuals } from "@/features/inbox/hooks/useArchiveVisuals";
import { categoryTone } from "@/features/inbox/models/archiveInboxPresentation";
import {
  DeviceModelSheet,
  type ModelPrivacyContext,
} from "@/features/privacy/components/DeviceModelSheet";
import { useDeviceModel } from "@/features/privacy/hooks/useDeviceModel";
import { useRuleModelErrors } from "@/features/privacy/hooks/useDeviceModelErrors";
import { modelHostLabel } from "@/features/privacy/models/providerModels";
import { useAuth } from "@/lib/auth-context";
import { openLocalStore, recordDeviceDisclosure } from "@/lib/local-store";
import { logMobileError, reportUnexpectedUiError } from "@/lib/observability";
import { fontFamilies, useRelayTheme } from "@/theme";

type TryState =
  | { status: "idle" }
  | { error?: string | undefined; matched?: ReadonlySet<string> | undefined; status: "done" }
  | { status: "no-model" | "running" };

function Block({ children }: { children: ReactNode }) {
  const theme = useRelayTheme();
  const { bento, borders, radii, spacing } = theme.relay;
  return (
    <View
      style={[
        styles.block,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.sm,
          padding: spacing.md,
        },
      ]}
    >
      {children}
    </View>
  );
}

function BlockLabel({ children }: { children: string }) {
  const theme = useRelayTheme();
  const { bento, spacing } = theme.relay;
  return (
    <AppText
      style={{
        color: bento.muted,
        fontFamily: fontFamilies.bodyStrong,
        marginLeft: spacing.xxs,
      }}
      variant="eyebrow"
    >
      {children}
    </AppText>
  );
}

function FindingMessagesCard({ label }: { label: string }) {
  const theme = useRelayTheme();
  const { bento, borders, radii, spacing } = theme.relay;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[
        styles.stateCard,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          gap: spacing.sm,
          padding: spacing.lg,
        },
      ]}
    >
      <ActivityIndicator color={bento.muted} />
      <AppText style={{ color: bento.muted }} variant="caption">
        {label}
      </AppText>
    </View>
  );
}

export default function RuleEditorScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { seriesId } = useLocalSearchParams<{ seriesId?: string }>();
  const { client, session } = useAuth();
  const mode = useDeviceCaptureMode();
  const captureCapabilities = useDeviceCaptureCapabilities();
  const filters = useFilterRules(client, session?.user.id, session?.access_token);
  const categories = useCategoryManagement(client, session?.user.id);
  const modelErrors = useRuleModelErrors(mode.tenantId);
  const deviceModel = useDeviceModel(mode.tenantId);
  const installed = useSelectableNotificationApps(true);
  const isNew = seriesId === undefined;
  const existing =
    seriesId === undefined ? undefined : filters.rules.find((rule) => rule.seriesId === seriesId);
  const [creationKey] = useState(randomUUID);

  const [seeded, setSeeded] = useState(isNew);
  const [conditionMode, setConditionMode] = useState<"apps" | "text">("apps");
  const [apps, setApps] = useState<string[]>([]);
  const [sentence, setSentence] = useState("");
  const [textIntent, setTextIntent] = useState("");
  const [categoryId, setCategoryId] = useState<string | undefined>();
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [initial, setInitial] = useState({
    apps: [] as string[],
    categoryId: undefined as string | undefined,
    enabled: true,
    mode: "apps" as "apps" | "text",
    name: "",
    sentence: "",
    textIntent: "",
  });
  const [initialIntent, setInitialIntent] = useState("");

  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [tryState, setTryState] = useState<TryState>({ status: "idle" });
  const runCounter = useRef(0);
  const [appsSheetOpen, setAppsSheetOpen] = useState(false);
  const [categoriesSheetOpen, setCategoriesSheetOpen] = useState(false);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();

  useEffect(() => {
    if (isNew || seeded || existing === undefined) return;
    const editable = editableRuleFromRevision(existing);
    setConditionMode(editable.condition.kind);
    setApps(editable.condition.kind === "apps" ? editable.condition.applicationIds : []);
    setSentence(editable.condition.kind === "apps" ? editable.condition.sentence : "");
    setTextIntent(editable.condition.kind === "text" ? editable.condition.intent : "");
    setCategoryId(existing.categoryId);
    setName(existing.name);
    setEnabled(existing.enabled);
    setInitial({
      apps: editable.condition.kind === "apps" ? editable.condition.applicationIds : [],
      categoryId: existing.categoryId,
      enabled: existing.enabled,
      mode: editable.condition.kind,
      name: existing.name,
      sentence: editable.condition.kind === "apps" ? editable.condition.sentence : "",
      textIntent: editable.condition.kind === "text" ? editable.condition.intent : "",
    });
    setInitialIntent(existing.intent);
    setSeeded(true);
  }, [existing, isNew, seeded]);

  const opening = !seeded && filters.isLoading;
  const missing = !isNew && !seeded && !filters.isLoading && existing === undefined;

  const appChoices: RuleAppChoice[] = useMemo(() => {
    const list = installed.apps.map((app) => ({
      label: app.label,
      packageName: app.packageName,
    }));
    const known = new Set(list.map((app) => app.packageName));
    for (const packageName of apps) {
      if (!known.has(packageName)) list.push({ label: packageName, packageName });
    }
    return list;
  }, [apps, installed.apps]);

  const allAppIds = useMemo(() => {
    const ids = new Set<string>();
    for (const app of installed.apps) ids.add(app.packageName);
    for (const id of apps) ids.add(id);
    return [...ids].sort();
  }, [apps, installed.apps]);
  const visuals = useArchiveVisuals(allAppIds);
  const labels = useMemo(() => {
    const next = new Map(visuals.labels);
    for (const app of installed.apps) next.set(app.packageName, app.label);
    return next;
  }, [installed.apps, visuals.labels]);

  const descriptors = useMemo(
    () =>
      categories.activeCustom
        .concat(categories.systemCategories)
        .map((category) => ({ name: category.name, slug: category.slug })),
    [categories.activeCustom, categories.systemCategories],
  );

  const categoryOptions: RuleCategoryOption[] = useMemo(() => {
    const options: RuleCategoryOption[] = categories.activeCustom
      .concat(categories.systemCategories)
      .map((category) => ({ archived: false, id: category.id, name: category.name }));
    if (
      categoryId !== undefined &&
      !options.some((option) => option.id === categoryId) &&
      categories.archivedCustom.some((category) => category.id === categoryId)
    ) {
      const archived = categories.archivedCustom.find((category) => category.id === categoryId);
      if (archived !== undefined) {
        options.push({ archived: true, id: archived.id, name: archived.name });
      }
    }
    return options;
  }, [categories.activeCustom, categories.archivedCustom, categories.systemCategories, categoryId]);
  const selectedCategory = categoryOptions.find((option) => option.id === categoryId);
  const allowNoCategory = existing !== undefined && initial.categoryId === undefined;

  const appsChanged =
    apps.length !== initial.apps.length || apps.some((id, index) => id !== initial.apps[index]);
  const conditionChanged =
    conditionMode !== initial.mode ||
    (conditionMode === "apps"
      ? appsChanged || sentence.trim() !== initial.sentence
      : textIntent.trim() !== initial.textIntent);
  const editedName = renaming && nameDraft.trim().length > 0 ? nameDraft.trim() : name.trim();
  const dirty = isNew
    ? apps.length > 0 || sentence.trim().length > 0 || categoryId !== undefined
    : conditionChanged ||
      sentence.trim() !== initial.sentence ||
      textIntent.trim() !== initial.textIntent ||
      categoryId !== initial.categoryId ||
      enabled !== initial.enabled ||
      editedName !== initial.name;

  const composedIntent = useMemo(() => {
    if (conditionMode === "text") return textIntent.trim();
    if (apps.length === 0 || sentence.trim().length === 0) return "";
    if (!isNew && existing !== undefined && !conditionChanged && initialIntent.length > 0) {
      return initialIntent;
    }
    try {
      return ruleIntentFromAppsAndSentence({ applicationIds: apps, sentence });
    } catch {
      return "";
    }
  }, [apps, conditionChanged, conditionMode, existing, initialIntent, isNew, sentence, textIntent]);

  const preview = previewFilterCompilation(composedIntent, descriptors);
  const plan: FilterPlan | undefined =
    preview.status === "compiled" ? preview.compilation.plan : undefined;
  const textPlanInvalid =
    conditionMode === "text" && textIntent.trim().length > 0 && preview.status !== "compiled";
  const lookupApps =
    conditionMode === "apps" ? apps : plan === undefined ? [] : applicationIdsInPlan(plan);
  const lookupKey = lookupApps.join("\u001f");
  const lookupEnabled =
    conditionMode === "apps"
      ? apps.length > 0 && sentence.trim().length > 0
      : plan !== undefined && lookupApps.length > 0 && textIntent.trim().length > 0;
  const messagesState = useRuleMessages(lookupApps, lookupEnabled);

  useEffect(() => {
    runCounter.current += 1;
    setTryState({ status: "idle" });
  }, [lookupKey, sentence, textIntent]);

  useEffect(() => {
    setTryState((current) => (current.status === "no-model" ? { status: "idle" } : current));
  }, [deviceModel.config?.baseUrl, deviceModel.config?.model]);

  const categoryRequired =
    categoryId === undefined && !(existing !== undefined && initial.categoryId === undefined);
  const nameForSave = existing !== undefined ? editedName : ruleNameFromSentence(sentence);
  const builderError =
    conditionMode === "apps"
      ? (rulePartsError({ applicationIds: apps, sentence }) ??
        (categoryRequired ? "Pick a category." : undefined))
      : (filterIntentError(textIntent) ?? (categoryRequired ? "Pick a category." : undefined));
  const canSave =
    seeded &&
    !opening &&
    !missing &&
    nameForSave.length > 0 &&
    builderError === undefined &&
    !(conditionMode === "text" && textPlanInvalid) &&
    !filters.saving;

  const privacyContext: ModelPrivacyContext | undefined = useMemo(() => {
    if (!privacyOpen) return undefined;
    const outcomes =
      plan === undefined ? undefined : previewFilterOutcomes(plan, messagesState.messages);
    const willSend =
      outcomes === undefined
        ? messagesState.messages
        : messagesState.messages.filter(
            (_message, index) => outcomes[index]?.decision === "undecided",
          );
    return {
      host: deviceModel.config === undefined ? "" : modelHostLabel(deviceModel.config),
      messages: willSend.map((message) => ({
        appLabel: message.appLabel,
        body: message.body,
        sender: message.sender,
        subject: message.subject,
      })),
      rule: conditionMode === "apps" ? sentence.trim() : textIntent.trim(),
    };
  }, [
    conditionMode,
    deviceModel.config,
    messagesState.messages,
    plan,
    privacyOpen,
    sentence,
    textIntent,
  ]);

  const resetTry = useCallback(() => {
    runCounter.current += 1;
    setTryState({ status: "idle" });
  }, []);

  const leaveToRules = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/automations");
  }, [router]);

  const handleBack = useCallback(() => {
    if (dirty) {
      setDiscardOpen(true);
    } else {
      leaveToRules();
    }
  }, [dirty, leaveToRules]);

  useEffect(() => {
    if (Platform.OS === "web") return undefined;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (confirmDeleteOpen) {
        setConfirmDeleteOpen(false);
        return true;
      }
      if (menuOpen) {
        setMenuOpen(false);
        return true;
      }
      if (discardOpen) {
        setDiscardOpen(false);
        return true;
      }
      if (!dirty) return false;
      setDiscardOpen(true);
      return true;
    });
    return () => subscription.remove();
  }, [confirmDeleteOpen, discardOpen, dirty, menuOpen]);

  function toggleApp(packageName: string) {
    filters.clearSaveError();
    setApps((current) =>
      current.includes(packageName)
        ? current.filter((id) => id !== packageName)
        : [...current, packageName],
    );
    resetTry();
  }

  function startRename() {
    setNameDraft(name);
    setRenaming(true);
  }

  function commitRename() {
    const trimmed = nameDraft.trim();
    if (trimmed.length > 0) {
      setName(trimmed);
      filters.clearSaveError();
    }
    setRenaming(false);
  }

  async function runTry() {
    if (!plan || messagesState.messages.length === 0 || tryState.status === "running") return;
    if (plan.semantic !== undefined && deviceModel.config === undefined) {
      setTryState({ status: "no-model" });
      return;
    }
    runCounter.current += 1;
    const nextRun = runCounter.current;
    setTryState({ status: "running" });
    try {
      const tenantId = mode.tenantId;
      let database: Awaited<ReturnType<typeof openLocalStore>> | undefined;
      if (tenantId !== undefined && plan.semantic !== undefined) {
        try {
          database = await openLocalStore();
        } catch (error: unknown) {
          logMobileError("ui.rule_try_disclosure_store_unavailable", error, {
            code: "RULE_TRY_DISCLOSURE_STORE_UNAVAILABLE",
            integration: "expo-sqlite",
            operation: "openLocalStore",
          });
        }
      }
      const ruleId = existing?.id;
      const result = await tryRuleOnMessages(
        plan,
        messagesState.messages,
        deviceModel.config,
        undefined,
        {
          onEvaluated: async (message, evaluated) => {
            if (database === undefined || tenantId === undefined) return;
            await recordDeviceDisclosure(database, tenantId, {
              filterRuleId: ruleId,
              id: randomUUID(),
              result: evaluated,
              sourceItemId: message.archiveId,
            });
          },
        },
      );
      if (runCounter.current !== nextRun) return;
      setTryState({
        error: result.failures.length === 0 ? undefined : result.failures.join(" "),
        matched: result.matchedIds,
        status: "done",
      });
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.rule_try_failed", {
        code: "RULE_TRY_FAILED",
        integration: "device-semantic",
        operation: "tryRuleOnMessages",
      });
      setTryState({ error: "Could not check the messages.", status: "done" });
    }
  }

  async function save() {
    if (!canSave) return;
    const draft = {
      categoryId,
      enabled,
      intent: composedIntent,
      name: nameForSave,
      series:
        existing === undefined
          ? undefined
          : { expectedVersion: existing.version, seriesId: existing.seriesId },
    };
    try {
      await filters.save(filterSaveRequest(draft, isNew ? creationKey : undefined));
      leaveToRules();
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.filter_rule_operation_failed", {
        code: "FILTER_RULE_UI_OPERATION_FAILED",
        integration: "relay-api",
        operation: "saveFilterRule",
      });
      // Save errors stay visible above the Save bar through filters.saveError.
    }
  }

  async function deleteRule() {
    if (existing === undefined) return;
    setDeleteError(undefined);
    try {
      await filters.deleteRule(existing.seriesId);
      setConfirmDeleteOpen(false);
      leaveToRules();
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.filter_rule_delete_failed", {
        code: "FILTER_RULE_DELETE_FAILED",
        integration: "relay-local-store",
        operation: "deleteFilterRule",
      });
      setDeleteError("Could not delete this rule. Try again.");
    }
  }

  const header = (
    <View style={[styles.top, { gap: spacing.sm, paddingTop: spacing.sm }]}>
      <Pressable
        accessibilityLabel="Go back"
        accessibilityRole="button"
        onPress={handleBack}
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
        <Icon color={bento.ink} size={scale(sizes.icon.md + 1)} source="chevron-left" />
      </Pressable>
      <AppText
        accessibilityRole="header"
        style={{ color: bento.ink, flex: 1, minWidth: 0 }}
        variant="display"
      >
        {isNew ? "New rule" : "Edit rule"}
      </AppText>
      {existing !== undefined && filters.canDelete ? (
        <Pressable
          accessibilityLabel="Rule menu"
          accessibilityRole="button"
          onPress={() => {
            filters.clearDeleteError();
            setDeleteError(undefined);
            setMenuOpen(true);
          }}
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
          <Icon color={bento.ink} size={scale(sizes.icon.md + 1)} source="dots-vertical" />
        </Pressable>
      ) : null}
    </View>
  );

  const nameBar =
    existing === undefined ? null : (
      <View style={[styles.nameBar, { gap: spacing.sm }]}>
        <View style={[styles.nameWrap, { gap: spacing.xs }]}>
          {renaming ? (
            <TextInput
              accessibilityLabel="Rule name"
              autoFocus
              maxLength={80}
              onBlur={commitRename}
              onChangeText={setNameDraft}
              onSubmitEditing={commitRename}
              returnKeyType="done"
              selectionColor={bento.blue}
              style={[
                styles.renameInput,
                {
                  backgroundColor: bento.surface,
                  borderColor: bento.blue,
                  borderRadius: radii.md,
                  borderWidth: borders.emphasis,
                  color: bento.ink,
                  fontSize: theme.relay.typography.title.fontSize,
                  height: sizes.compactTouchTarget + spacing.xs,
                  paddingHorizontal: spacing.sm + spacing.xxs,
                },
              ]}
              value={nameDraft}
            />
          ) : (
            <>
              <AppText style={{ color: bento.ink, flexShrink: 1 }} variant="title">
                {name}
              </AppText>
              <Pressable
                accessibilityLabel="Rename rule"
                accessibilityRole="button"
                onPress={startRename}
                style={[
                  styles.pencil,
                  { height: sizes.compactTouchTarget, width: sizes.compactTouchTarget },
                ]}
              >
                <Icon color={bento.muted} size={scale(sizes.icon.sm + 2)} source="pencil-outline" />
              </Pressable>
            </>
          )}
          {enabled ? null : (
            <BentoTag
              tag={{
                icon: "pause-circle-outline",
                key: "paused",
                label: "Paused",
                tone: "neutral",
              }}
            />
          )}
        </View>
        <Switch
          accessibilityLabel={enabled ? "Pause rule" : "Turn rule on"}
          color={bento.blue}
          disabled={filters.saving || existing === undefined}
          onValueChange={setEnabled}
          value={enabled}
        />
      </View>
    );

  if (opening) {
    return (
      <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
        <View style={[styles.content, { gap: spacing.md, paddingHorizontal: spacing.lg }]}>
          {header}
          <FindingMessagesCard label="Opening rule…" />
        </View>
      </View>
    );
  }

  if (missing) {
    return (
      <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
        <ScrollView
          contentContainerStyle={[
            styles.content,
            { gap: spacing.lg, maxWidth: sizes.contentMaxWidth, paddingHorizontal: spacing.lg },
          ]}
        >
          {header}
          <RuleStateCard>
            {filters.loadError == null ? (
              <BentoCenterState
                actions={<BentoButton label="Back to rules" onPress={leaveToRules} tone="ghost" />}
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
                detail="Check your connection and try again."
                icon="alert-outline"
                title="Couldn't open this rule"
                tone="coral"
              />
            )}
          </RuleStateCard>
        </ScrollView>
      </View>
    );
  }

  if (!seeded) return null;

  const resultsMode = tryState.status === "done";
  const matchedIds = resultsMode ? tryState.matched : undefined;
  const showMatchesSection = lookupEnabled;
  const showNoModelCard = tryState.status === "no-model";
  const heading = showNoModelCard
    ? "Matches"
    : resultsMode && matchedIds !== undefined
      ? matchedIds.size === 0
        ? "Matches"
        : matchedIds.size === 1
          ? "1 match"
          : `${String(matchedIds.size)} matches`
      : "Recent messages";
  const showActions = showMatchesSection && !showNoModelCard;
  const existingError = existing === undefined ? undefined : modelErrors.get(existing.id);

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <KeyboardAwareView style={styles.fill}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[
            styles.content,
            {
              gap: spacing.md,
              maxWidth: sizes.contentMaxWidth,
              paddingBottom: spacing.lg,
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.sm,
            },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {header}
          {nameBar}

          {existingError === undefined ? null : (
            <RuleNotice message={existingError} title="Last model error" />
          )}

          <Block>
            <BlockLabel>WHEN</BlockLabel>
            {conditionMode === "apps" ? (
              <>
                <Pressable
                  accessibilityLabel={`Apps, ${
                    apps.length === 0 ? "none chosen" : `${String(apps.length)} chosen`
                  }`}
                  accessibilityRole="button"
                  onPress={() => setAppsSheetOpen(true)}
                  style={({ pressed }) => [
                    styles.fieldRow,
                    {
                      gap: spacing.sm + spacing.xxs,
                      minHeight: sizes.touchTarget + spacing.xs,
                      opacity: pressed ? interaction.pressedOpacity : 1,
                    },
                  ]}
                >
                  <AppText style={{ color: bento.muted }} variant="caption">
                    Apps
                  </AppText>
                  <View style={[styles.fieldValue, { gap: spacing.xs }]}>
                    {apps.length === 0 ? (
                      <AppText style={{ color: bento.muted }} variant="body">
                        Choose apps
                      </AppText>
                    ) : (
                      <RuleAppStack
                        applicationIds={apps}
                        icons={visuals.icons}
                        labels={labels}
                        size={30}
                      />
                    )}
                    <Icon color={bento.muted} size={scale(sizes.icon.sm)} source="chevron-right" />
                  </View>
                </Pressable>
                <TextInput
                  accessibilityLabel="What should match"
                  multiline
                  onChangeText={(value) => {
                    filters.clearSaveError();
                    setSentence(value);
                    resetTry();
                  }}
                  placeholder="Write one sentence…"
                  placeholderTextColor={bento.muted}
                  selectionColor={bento.blue}
                  style={[
                    styles.sentenceInput,
                    {
                      backgroundColor: bento.canvas,
                      borderColor: bento.line,
                      borderRadius: radii.lg,
                      borderWidth: borders.hairline,
                      color: bento.ink,
                      fontSize: theme.relay.typography.body.fontSize + 1,
                      lineHeight: theme.relay.typography.body.lineHeight - 1,
                      minHeight: scale(sizes.touchTarget + spacing.sm),
                      paddingHorizontal: spacing.md + spacing.xxs,
                      paddingVertical: spacing.md,
                    },
                  ]}
                  value={sentence}
                />
              </>
            ) : (
              <BentoTextField
                label="What it should match"
                multiline
                onChangeText={(value) => {
                  filters.clearSaveError();
                  setTextIntent(value);
                  resetTry();
                }}
                placeholder="Rule text"
                value={textIntent}
              />
            )}
          </Block>

          <Block>
            <BlockLabel>THEN</BlockLabel>
            <Pressable
              accessibilityLabel={`Category, ${selectedCategory?.name ?? "none"}`}
              accessibilityRole="button"
              onPress={() => setCategoriesSheetOpen(true)}
              style={({ pressed }) => [
                styles.fieldRow,
                {
                  gap: spacing.sm + spacing.xxs,
                  minHeight: sizes.touchTarget + spacing.xs,
                  opacity: pressed ? interaction.pressedOpacity : 1,
                },
              ]}
            >
              {selectedCategory === undefined ? (
                <AppText style={{ color: bento.muted, flex: 1 }} variant="body">
                  Pick a category
                </AppText>
              ) : (
                <BentoTag
                  tag={{
                    icon: "folder-outline",
                    key: "category",
                    label: selectedCategory.archived
                      ? `${selectedCategory.name} (archived)`
                      : selectedCategory.name,
                    tone: categoryTone({ name: selectedCategory.name }),
                  }}
                />
              )}
              <Icon color={bento.muted} size={scale(sizes.icon.sm)} source="chevron-right" />
            </Pressable>
          </Block>

          {conditionMode === "text" && textPlanInvalid ? (
            <RuleNotice message="Relay could not read that rule." />
          ) : null}

          {showMatchesSection ? (
            <View style={{ gap: spacing.sm }}>
              <View
                style={[
                  styles.matchHead,
                  { gap: spacing.sm, minHeight: sizes.compactTouchTarget + spacing.xs },
                ]}
              >
                <AppText
                  style={{ color: bento.muted, flex: 1, fontFamily: fontFamilies.bodyStrong }}
                  variant="caption"
                >
                  {heading}
                </AppText>
                {showActions ? (
                  <View style={[styles.matchActions, { gap: spacing.xs }]}>
                    {deviceModel.config === undefined ||
                    messagesState.messages.length === 0 ? null : (
                      <Pressable
                        accessibilityLabel="What the model sees"
                        accessibilityRole="button"
                        onPress={() => setPrivacyOpen(true)}
                        style={({ pressed }) => [
                          styles.linkBtn,
                          {
                            gap: spacing.xs,
                            minHeight: sizes.compactTouchTarget,
                            opacity: pressed ? interaction.pressedOpacity : 1,
                            paddingHorizontal: spacing.xs + spacing.xxs,
                          },
                        ]}
                      >
                        <Icon color={bento.ink} size={scale(sizes.icon.sm)} source="eye-outline" />
                        <AppText style={{ color: bento.ink }} variant="caption">
                          What the model sees
                        </AppText>
                      </Pressable>
                    )}
                    <Pressable
                      accessibilityLabel={resultsMode ? "Try again" : "Try"}
                      accessibilityRole="button"
                      accessibilityState={{
                        disabled:
                          messagesState.messages.length === 0 || tryState.status === "running",
                      }}
                      disabled={
                        messagesState.messages.length === 0 || tryState.status === "running"
                      }
                      onPress={() => void runTry()}
                      style={({ pressed }) => [
                        styles.tryBtn,
                        {
                          backgroundColor: resultsMode ? bento.surface : bento.blue,
                          borderColor: resultsMode ? bento.line : bento.blue,
                          borderRadius: radii.pill,
                          borderWidth: borders.hairline,
                          minHeight: sizes.compactTouchTarget,
                          opacity:
                            messagesState.messages.length === 0 || tryState.status === "running"
                              ? interaction.disabledOpacity
                              : pressed
                                ? interaction.pressedOpacity
                                : 1,
                          paddingHorizontal: spacing.md,
                        },
                      ]}
                    >
                      <AppText
                        style={{ color: resultsMode ? bento.ink : bento.blueInk }}
                        variant="caption"
                      >
                        {tryState.status === "running"
                          ? "Checking…"
                          : resultsMode
                            ? "Try again"
                            : "Try"}
                      </AppText>
                    </Pressable>
                  </View>
                ) : null}
              </View>

              {showNoModelCard ? (
                <RuleStateCard>
                  <BentoCenterState
                    actions={
                      <BentoButton
                        label="Add a model"
                        onPress={() => setModelSheetOpen(true)}
                        tone="blue"
                      />
                    }
                    detail=""
                    icon="creation"
                    title="No model set up"
                    tone="neutral"
                  />
                </RuleStateCard>
              ) : messagesState.loading ? (
                <FindingMessagesCard label="Looking for messages…" />
              ) : messagesState.error ? (
                <RuleStateCard>
                  <BentoCenterState
                    actions={
                      <BentoButton label="Try again" onPress={messagesState.retry} tone="ghost" />
                    }
                    detail=""
                    icon="alert-outline"
                    title="Could not read messages"
                    tone="coral"
                  />
                </RuleStateCard>
              ) : messagesState.messages.length === 0 ? (
                <RuleStateCard>
                  <BentoCenterState
                    detail=""
                    icon="message-outline"
                    title="No recent messages"
                    tone="neutral"
                  />
                </RuleStateCard>
              ) : resultsMode ? (
                <>
                  {tryState.error === undefined ? null : <RuleNotice message={tryState.error} />}
                  {matchedIds === undefined || matchedIds.size === 0 ? (
                    <RuleStateCard>
                      <BentoCenterState
                        detail=""
                        icon="magnify"
                        title="No matches"
                        tone="neutral"
                      />
                    </RuleStateCard>
                  ) : (
                    <View style={{ gap: spacing.sm }}>
                      {messagesState.messages
                        .filter((message) => matchedIds.has(message.id))
                        .map((message) => (
                          <RuleMessageCard
                            icons={visuals.icons}
                            key={message.id}
                            labels={labels}
                            matched
                            message={message}
                            smsPackage={visuals.smsPackage}
                          />
                        ))}
                    </View>
                  )}
                </>
              ) : (
                <View style={{ gap: spacing.sm }}>
                  {messagesState.messages.map((message) => (
                    <RuleMessageCard
                      icons={visuals.icons}
                      key={message.id}
                      labels={labels}
                      matched={false}
                      message={message}
                      smsPackage={visuals.smsPackage}
                    />
                  ))}
                </View>
              )}
            </View>
          ) : null}
        </ScrollView>

        <View
          style={[
            styles.saveBar,
            {
              backgroundColor: bento.canvas,
              borderTopColor: bento.line,
              borderTopWidth: borders.hairline,
              gap: spacing.sm,
              paddingBottom: Math.max(spacing.md, insets.bottom),
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.sm,
            },
          ]}
        >
          {filters.saveError === null || filters.saveError === undefined ? null : (
            <RuleNotice message={filterSaveErrorMessage(filters.saveError)} />
          )}
          <BentoButton
            disabled={!canSave}
            fullWidth
            label="Save"
            large
            loading={filters.saving}
            onPress={() => void save()}
            tone="blue"
          />
        </View>
      </KeyboardAwareView>

      <RuleAppsSheet
        apps={appChoices}
        disabled={captureCapabilities.capabilities?.notificationDisabledPackages ?? []}
        error={installed.error !== undefined}
        icons={visuals.icons}
        labels={labels}
        loading={installed.loading}
        onDismiss={() => setAppsSheetOpen(false)}
        onRetry={() => void installed.refresh()}
        onToggle={toggleApp}
        selected={apps}
        visible={appsSheetOpen}
      />

      <RuleCategoriesSheet
        allowNoCategory={allowNoCategory}
        categories={categoryOptions}
        error={categories.loadError != null}
        loading={categories.isLoading}
        onDismiss={() => setCategoriesSheetOpen(false)}
        onRetry={() => void categories.refresh()}
        onSelect={(next) => {
          filters.clearSaveError();
          setCategoryId(next);
        }}
        selectedId={categoryId}
        visible={categoriesSheetOpen}
      />

      <DeviceModelSheet
        model={deviceModel}
        onDismiss={() => setModelSheetOpen(false)}
        visible={modelSheetOpen}
      />

      {privacyContext === undefined ? null : (
        <DeviceModelSheet
          initialPrivacy={privacyContext}
          model={deviceModel}
          onDismiss={() => setPrivacyOpen(false)}
          visible={privacyOpen}
        />
      )}

      <BentoSheet
        accessibilityLabel="Discard changes"
        onDismiss={() => setDiscardOpen(false)}
        visible={discardOpen}
      >
        <BentoSheetHeader onClose={() => setDiscardOpen(false)} title="Discard changes?" />
        <BentoButton
          fullWidth
          label="Discard"
          large
          onPress={() => {
            setDiscardOpen(false);
            leaveToRules();
          }}
          tone="coral"
        />
        <BentoButton
          fullWidth
          label="Keep editing"
          onPress={() => setDiscardOpen(false)}
          tone="ghost"
        />
      </BentoSheet>

      <BentoSheet
        accessibilityLabel="Rule menu"
        onDismiss={() => setMenuOpen(false)}
        visible={menuOpen}
      >
        <BentoSheetHeader onClose={() => setMenuOpen(false)} title="Rule" />
        <Pressable
          accessibilityLabel="Delete rule"
          accessibilityRole="button"
          onPress={() => {
            setMenuOpen(false);
            setConfirmDeleteOpen(true);
          }}
          style={({ pressed }) => [
            styles.menuRow,
            {
              backgroundColor: bento.coral,
              borderRadius: radii.pill,
              gap: spacing.xs,
              minHeight: sizes.touchTarget,
              opacity: pressed ? interaction.pressedOpacity : 1,
              paddingHorizontal: spacing.lg,
            },
          ]}
        >
          <Icon color={bento.coralInk} size={scale(sizes.icon.sm + 2)} source="trash-can-outline" />
          <AppText style={{ color: bento.coralInk }} variant="label">
            Delete rule
          </AppText>
        </Pressable>
        <BentoButton fullWidth label="Cancel" onPress={() => setMenuOpen(false)} tone="ghost" />
      </BentoSheet>

      <BentoSheet
        accessibilityLabel="Delete rule?"
        onDismiss={() => {
          if (!filters.deleting) setConfirmDeleteOpen(false);
        }}
        visible={confirmDeleteOpen}
      >
        <BentoSheetHeader
          onClose={filters.deleting ? undefined : () => setConfirmDeleteOpen(false)}
          title="Delete this rule?"
        />
        <BentoButton
          disabled={filters.deleting}
          fullWidth
          label={filters.deleting ? "Deleting…" : "Delete rule"}
          large
          loading={filters.deleting}
          onPress={() => void deleteRule()}
          tone="coral"
        />
        <BentoButton
          disabled={filters.deleting}
          fullWidth
          label="Cancel"
          onPress={() => setConfirmDeleteOpen(false)}
          tone="ghost"
        />
        {deleteError === undefined ? null : <RuleNotice message={deleteError} />}
      </BentoSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  block: { width: "100%" },
  content: { alignSelf: "center", width: "100%" },
  fieldRow: { alignItems: "center", flexDirection: "row", width: "100%" },
  fieldValue: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-end",
    minWidth: 0,
  },
  fill: { flex: 1 },
  linkBtn: { alignItems: "center", flexDirection: "row" },
  matchActions: { alignItems: "center", flexDirection: "row" },
  matchHead: { alignItems: "center", flexDirection: "row", width: "100%" },
  menuRow: { alignItems: "center", flexDirection: "row", justifyContent: "center", width: "100%" },
  nameBar: { alignItems: "center", flexDirection: "row", width: "100%" },
  nameWrap: { alignItems: "center", flex: 1, flexDirection: "row", flexWrap: "wrap", minWidth: 0 },
  pencil: { alignItems: "center", justifyContent: "center" },
  renameInput: { flex: 1, fontWeight: "800", minWidth: 0 },
  root: { flex: 1 },
  saveBar: { width: "100%" },
  scroll: { flex: 1 },
  sentenceInput: { fontWeight: "600", textAlignVertical: "top", width: "100%" },
  square: { alignItems: "center", justifyContent: "center" },
  stateCard: { alignItems: "center", width: "100%" },
  top: { alignItems: "center", flexDirection: "row", width: "100%" },
  tryBtn: { alignItems: "center", flexDirection: "row", justifyContent: "center" },
});
