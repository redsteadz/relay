import type { DeviceSemanticConfig } from "@relay/contracts";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { Icon, Switch } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { bentoToneColors } from "@/features/inbox/components/bento/bentoColors";
import { BentoSheet } from "@/features/inbox/components/bento/BentoSheet";
import { BentoSheetHeader } from "@/features/inbox/components/bento/BentoSheetHeader";
import { BentoTextField } from "@/features/inbox/components/bento/BentoTextField";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { testDeviceSemanticModel, type DeviceModelTestResult } from "@/lib/device-model-test";
import { reportUnexpectedUiError } from "@/lib/observability";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { useDeviceModel } from "../hooks/useDeviceModel";
import {
  deviceModelBaseUrlError,
  deviceModelError,
  deviceModelKeyError,
} from "../models/deviceModelPresentation";
import {
  configKind,
  configTitle,
  configWithReplacedKey,
  connectFailureMessage,
  DEVICE_MODEL_PROVIDERS,
  emptyProviderForm,
  loadProviderModels,
  modelHostLabel,
  modelKindLabel,
  normalizeLocalBaseUrl,
  providerById,
  providerConfigFromForm,
  providerForConfig,
  providerModelsErrorMessage,
  type DeviceModelOption,
  type DeviceModelProvider,
  type DeviceModelProviderId,
  type ProviderFormValues,
} from "../models/providerModels";
import { WhatModelSeesContent, type WhatModelSeesMessage } from "./WhatModelSees";

type DeviceModelController = ReturnType<typeof useDeviceModel>;

type View_ = "connected" | "confirm" | "form" | "key" | "models" | "privacy" | "providers";

type FieldError = { field: "address" | "key" | "model"; message: string };

type Busy = "changing" | "connecting" | "loading-models" | "none";

export type ModelPrivacyContext = {
  host?: string;
  messages: readonly WhatModelSeesMessage[];
  rule: string;
};

type DeviceModelSheetProps = {
  initialPrivacy?: ModelPrivacyContext | undefined;
  model: DeviceModelController;
  onDismiss: () => void;
  visible: boolean;
};

function ProviderTile({
  provider,
  small = false,
}: {
  provider: DeviceModelProvider;
  small?: boolean;
}) {
  const theme = useRelayTheme();
  const { bento, radii } = theme.relay;
  const scale = useBentoScale();
  const tone = bentoToneColors(bento, provider.tone);
  const size = scale(small ? 30 : 40);
  return (
    <View
      style={{
        alignItems: "center",
        backgroundColor: tone.background,
        borderRadius: small ? radii.md : radii.lg,
        height: size,
        justifyContent: "center",
        width: size,
      }}
    >
      <AppText
        style={{
          color: tone.foreground,
          fontFamily: fontFamilies.bodyStrong,
          fontSize: provider.glyph.length > 1 ? scale(11) : scale(17),
        }}
        variant="caption"
      >
        {provider.glyph}
      </AppText>
    </View>
  );
}

function Segmented({
  onChange,
  options,
  value,
}: {
  onChange: (value: string) => void;
  options: readonly { label: string; value: string }[];
  value: string;
}) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  return (
    <View style={[styles.wrapRow, { gap: spacing.xs + 2 }]}>
      {options.map((option) => {
        const on = option.value === value;
        return (
          <Pressable
            accessibilityLabel={option.label}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            key={option.value}
            onPress={() => onChange(option.value)}
            style={({ pressed }) => [
              styles.segment,
              {
                backgroundColor: on ? bento.blue : bento.surface,
                borderColor: on ? bento.blue : bento.line,
                borderRadius: radii.pill,
                borderWidth: borders.hairline,
                minHeight: sizes.compactTouchTarget + spacing.xxs,
                opacity: pressed ? theme.relay.interaction.pressedOpacity : 1,
                paddingHorizontal: spacing.md,
              },
            ]}
          >
            <AppText
              style={{ color: on ? bento.blueInk : bento.ink, fontFamily: fontFamilies.bodyStrong }}
              variant="caption"
            >
              {option.label}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}

function Notice({ message, tone = "coral" }: { message: string; tone?: "coral" | "butter" }) {
  const theme = useRelayTheme();
  const { bento, radii, spacing } = theme.relay;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        backgroundColor: tone === "coral" ? bento.coral : bento.butter,
        borderRadius: radii.md,
        paddingHorizontal: spacing.sm,
        paddingVertical: spacing.sm,
      }}
    >
      <AppText
        style={{ color: tone === "coral" ? bento.coralInk : bento.butterInk }}
        variant="caption"
      >
        {message}
      </AppText>
    </View>
  );
}

function ChoiceRow({
  label,
  onPress,
  sub,
  value,
}: {
  label: string;
  onPress: () => void;
  sub: string;
  value: string;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <Pressable
      accessibilityLabel={sub.length > 0 ? `${label}: ${value}, ${sub}` : `${label}: ${value}`}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.fieldRow,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.lg,
          borderWidth: borders.hairline,
          gap: spacing.sm,
          minHeight: scale(sizes.touchTarget + spacing.sm),
          opacity: pressed ? interaction.pressedOpacity : 1,
          paddingHorizontal: spacing.md,
        },
      ]}
    >
      <AppText
        style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
        variant="caption"
      >
        {label}
      </AppText>
      <View style={{ alignItems: "flex-end", flex: 1, minWidth: 0 }}>
        <AppText
          style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong, textAlign: "right" }}
          variant="label"
        >
          {value}
        </AppText>
        {sub.length > 0 ? (
          <AppText style={{ color: bento.muted, textAlign: "right" }} variant="caption">
            {sub}
          </AppText>
        ) : null}
      </View>
      <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
    </Pressable>
  );
}

function ModelsList({
  from,
  models,
  onBack,
  onPick,
  onRetry,
  providerName,
  query,
  selectedId,
  setQuery,
  status,
}: {
  from: "connected" | "form";
  models: readonly DeviceModelOption[];
  onBack: () => void;
  onPick: (option: DeviceModelOption) => void;
  onRetry: () => void;
  providerName: string;
  query: string;
  selectedId: string;
  setQuery: (value: string) => void;
  status: "error" | "loading" | "ready";
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing, typography } = theme.relay;
  const scale = useBentoScale();
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return models;
    return models.filter((option) =>
      `${option.name} ${option.id} ${modelKindLabel(option.kind)}`.toLowerCase().includes(needle),
    );
  }, [models, query]);
  return (
    <>
      <BentoSheetHeader
        onBack={onBack}
        onClose={from === "form" ? undefined : onBack}
        title="Choose model"
      />
      <View
        style={[
          styles.searchWrap,
          {
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.pill,
            borderWidth: borders.hairline,
            gap: spacing.sm,
            height: sizes.touchTarget,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        <Icon color={bento.muted} size={scale(sizes.icon.sm)} source="magnify" />
        <TextInput
          accessibilityLabel={`Search ${providerName} models`}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setQuery}
          placeholder="Search models"
          placeholderTextColor={bento.muted}
          style={[styles.searchInput, { color: bento.ink, fontSize: typography.body.fontSize }]}
          value={query}
        />
      </View>
      {status === "loading" ? (
        <View style={[styles.center, { gap: spacing.sm, padding: spacing.xl }]}>
          <ActivityIndicator color={bento.muted} />
          <AppText style={{ color: bento.muted }} variant="caption">
            Loading models…
          </AppText>
        </View>
      ) : status === "error" ? (
        <View style={[styles.center, { gap: spacing.sm, padding: spacing.xl }]}>
          <AppText style={{ color: bento.ink }} variant="label">
            Could not load models
          </AppText>
          <BentoButton label="Try again" onPress={onRetry} tone="blue" />
        </View>
      ) : (
        <>
          {filtered.length === 0 ? (
            <AppText
              style={{ color: bento.muted, paddingVertical: spacing.lg, textAlign: "center" }}
              variant="caption"
            >
              No models found
            </AppText>
          ) : null}
          <FlatList
            data={filtered}
            keyboardShouldPersistTaps="handled"
            keyExtractor={(item) => item.id}
            style={{ maxHeight: sizes.touchTarget * 7 + spacing.xl }}
            renderItem={({ item }) => {
              const selected = item.id === selectedId;
              return (
                <Pressable
                  accessibilityLabel={`${item.name}, ${item.id}, ${modelKindLabel(item.kind)}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => onPick(item)}
                  style={({ pressed }) => [
                    styles.optionRow,
                    {
                      backgroundColor: selected ? bento.surfaceSoft : bento.surface,
                      borderColor: selected ? bento.blue : bento.line,
                      borderRadius: radii.lg,
                      borderWidth: borders.hairline,
                      gap: spacing.sm,
                      minHeight: sizes.touchTarget + spacing.sm,
                      opacity: pressed ? interaction.pressedOpacity : 1,
                      paddingHorizontal: spacing.md,
                      paddingVertical: spacing.sm,
                    },
                  ]}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <AppText
                      style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
                      variant="label"
                    >
                      {item.name}
                    </AppText>
                    <AppText style={{ color: bento.muted }} variant="caption">
                      {`${item.id} · ${modelKindLabel(item.kind)}`}
                    </AppText>
                  </View>
                  {selected ? (
                    <View
                      style={{
                        alignItems: "center",
                        backgroundColor: bento.blue,
                        borderRadius: radii.pill,
                        height: sizes.icon.xs + spacing.sm + spacing.xxs,
                        justifyContent: "center",
                        width: sizes.icon.xs + spacing.sm + spacing.xxs,
                      }}
                    >
                      <Icon color={bento.blueInk} size={13} source="check" />
                    </View>
                  ) : null}
                </Pressable>
              );
            }}
          />
        </>
      )}
    </>
  );
}

export function DeviceModelSheet({
  initialPrivacy,
  model,
  onDismiss,
  visible,
}: DeviceModelSheetProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const [view, setView] = useState<View_>("providers");
  const [providerId, setProviderId] = useState<DeviceModelProviderId>("openrouter");
  const [stage, setStage] = useState<"credentials" | "model">("credentials");
  const [form, setForm] = useState<ProviderFormValues>(emptyProviderForm);
  const [models, setModels] = useState<DeviceModelOption[]>([]);
  const [modelsStatus, setModelsStatus] = useState<"error" | "loading" | "ready">("ready");
  const [modelsFrom, setModelsFrom] = useState<"connected" | "form">("form");
  const [query, setQuery] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [fieldError, setFieldError] = useState<FieldError>();
  const [busy, setBusy] = useState<Busy>("none");
  const [notice, setNotice] = useState<string>();
  const [privacyReturn, setPrivacyReturn] = useState<View_>("connected");

  const config = model.config;
  const provider = providerById(providerId);

  useEffect(() => {
    if (!visible) return;
    setFieldError(undefined);
    setNotice(undefined);
    setBusy("none");
    setShowKey(false);
    setKeyDraft("");
    setQuery("");
    setModels([]);
    setModelsStatus("ready");
    setForm(emptyProviderForm());
    setStage("credentials");
    if (initialPrivacy !== undefined) {
      setView("privacy");
      setPrivacyReturn("providers");
    } else if (model.config === undefined) {
      setView("providers");
    } else {
      setView("connected");
    }
    // Opening resets the sheet; a config change caused by setup or removal picks the matching view.
  }, [initialPrivacy, model.config, visible]);

  const activeContext = useMemo(() => {
    if (config === undefined) return undefined;
    if (view === "connected" || view === "confirm" || view === "models") {
      return providerForConfig(config);
    }
    if (view === "form") return provider;
    return undefined;
  }, [config, provider, view]);

  const host = config === undefined ? "" : modelHostLabel(config);
  const connectedProvider = config === undefined ? undefined : providerForConfig(config);
  const busyNow = busy !== "none" || model.saving;
  const modelSelected = models.find((option) => option.id === form.modelId);
  const privacyHost = initialPrivacy?.host ?? host;

  function backToProviders() {
    setFieldError(undefined);
    setNotice(undefined);
    setShowKey(false);
    setBusy("none");
    setView("providers");
  }

  function selectProvider(next: DeviceModelProvider) {
    setProviderId(next.id);
    setForm(emptyProviderForm());
    setFieldError(undefined);
    setNotice(undefined);
    setShowKey(false);
    setBusy("none");
    setStage("credentials");
    setModels([]);
    setView("form");
  }

  function validateCredentials(
    nextProvider: DeviceModelProvider,
    values: ProviderFormValues,
  ): FieldError | undefined {
    if (nextProvider.field === "key") {
      if (values.apiKey.trim().length === 0) {
        return { field: "key", message: "Add a key to connect." };
      }
      const keyError = deviceModelKeyError(values.apiKey);
      if (keyError !== undefined) return { field: "key", message: keyError };
      return undefined;
    }
    if (values.address.trim().length === 0) {
      return { field: "address", message: "Add an address to connect." };
    }
    const valid = normalizeLocalBaseUrl(values.address) !== undefined;
    if (!valid) {
      const message = deviceModelBaseUrlError(values.address) ?? "That address cannot be used.";
      return { field: "address", message };
    }
    return undefined;
  }

  async function loadModelsForForm(nextProvider: DeviceModelProvider, values: ProviderFormValues) {
    setBusy("loading-models");
    setFieldError(undefined);
    try {
      const loaded = await loadProviderModels(nextProvider.id, values.address);
      setModels(loaded);
      const preferred =
        loaded.find((option) => option.kind === "decision" && /jev/iu.test(option.id)) ??
        loaded.find((option) => option.kind === "decision") ??
        (loaded.length === 1 ? loaded[0] : undefined);
      setForm((previous) => ({
        ...previous,
        modelId: preferred?.id ?? previous.modelId,
      }));
      setStage("model");
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.device_model_list_failed", {
        code: "DEVICE_MODEL_LIST_FAILED",
        integration: "device-semantic",
        operation: "loadProviderModels",
      });
      const mapped = providerModelsErrorMessage(error, nextProvider.id);
      setFieldError({ field: mapped.field, message: mapped.message });
    } finally {
      setBusy("none");
    }
  }

  async function connect() {
    if (busyNow) return;
    setNotice(undefined);
    setFieldError(undefined);

    if (provider.field === "other") {
      if (form.address.trim().length === 0) {
        setFieldError({ field: "address", message: "Add an address to connect." });
        return;
      }
      const addressError = deviceModelBaseUrlError(form.address);
      if (addressError !== undefined) {
        setFieldError({ field: "address", message: addressError });
        return;
      }
      const modelError = deviceModelError(form.modelText);
      if (modelError !== undefined) {
        setFieldError({ field: "model", message: modelError });
        return;
      }
      const keyError = deviceModelKeyError(form.apiKey);
      if (keyError !== undefined) {
        setFieldError({ field: "key", message: keyError });
        return;
      }
      try {
        const next = providerConfigFromForm("other", form);
        await testAndSave("other", next);
      } catch (error: unknown) {
        reportUnexpectedUiError(error, "ui.device_model_form_failed", {
          code: "DEVICE_MODEL_FORM_FAILED",
          integration: "device-semantic",
          operation: "providerConfigFromForm",
        });
        setFieldError({ field: "address", message: "Check the fields and try again." });
      }
      return;
    }

    if (stage === "credentials") {
      const credentialsError = validateCredentials(provider, form);
      if (credentialsError !== undefined) {
        setFieldError(credentialsError);
        return;
      }
      await loadModelsForForm(provider, form);
      return;
    }

    if (form.modelId.length === 0 || modelSelected === undefined) {
      setFieldError({ field: "model", message: "Choose a model to connect." });
      return;
    }
    let next: DeviceSemanticConfig;
    try {
      next = providerConfigFromForm(provider.id, form, modelSelected);
    } catch (error: unknown) {
      setFieldError({
        field: "model",
        message: error instanceof RangeError ? error.message : "Check the fields and try again.",
      });
      return;
    }
    await testAndSave(provider.id, next);
  }

  async function testAndSave(
    testedProvider: DeviceModelProviderId,
    next: DeviceSemanticConfig,
  ): Promise<void> {
    setBusy("connecting");
    try {
      let result: DeviceModelTestResult;
      try {
        result = await testDeviceSemanticModel(next);
      } catch (error: unknown) {
        reportUnexpectedUiError(error, "ui.device_model_test_failed", {
          code: "DEVICE_MODEL_TEST_FAILED",
          integration: "device-semantic",
          operation: "testDeviceSemanticModel",
        });
        setFieldError({
          field: "model",
          message: "The model test could not run. Check each field.",
        });
        return;
      }
      if (result.status !== "ready") {
        const mapped = connectFailureMessage(result.reason, testedProvider);
        setFieldError({ field: mapped.field, message: mapped.message });
        return;
      }
      const saved = await model.saveConfig(next);
      if (!saved) {
        setNotice("That could not be saved on this phone.");
        return;
      }
      setFieldError(undefined);
      setNotice(undefined);
      setStage("credentials");
      setView("connected");
    } finally {
      setBusy("none");
    }
  }

  function openReplaceKey() {
    if (config === undefined) return;
    setKeyDraft("");
    setFieldError(undefined);
    setNotice(undefined);
    setShowKey(false);
    setView("key");
  }

  async function saveReplacedKey() {
    if (config === undefined || busyNow) return;
    const nextKey = keyDraft.trim();
    if (nextKey.length === 0) {
      setFieldError({ field: "key", message: "Add a key to connect." });
      return;
    }
    const keyError = deviceModelKeyError(nextKey);
    if (keyError !== undefined) {
      setFieldError({ field: "key", message: keyError });
      return;
    }
    setFieldError(undefined);
    setNotice(undefined);
    const currentProvider = providerForConfig(config) ?? providerById("other");
    await testAndSave(currentProvider.id, configWithReplacedKey(config, nextKey));
  }

  async function openConnectedModels() {
    if (config === undefined || busyNow) return;
    const currentProvider = providerForConfig(config);
    if (currentProvider === undefined) return;
    setProviderId(currentProvider.id);
    setFieldError(undefined);
    setNotice(undefined);
    setQuery("");
    setModelsFrom("connected");
    setModels([]);
    if (currentProvider.id === "other") {
      setForm({
        address: config.baseUrl,
        apiKey: config.apiKey ?? "",
        format:
          config.protocol === "system-one"
            ? "jev"
            : config.responseFormat === "json-schema"
              ? "openai"
              : "ollama",
        modelId: "",
        modelText: config.model,
        type: configKind(config),
      });
      setStage("model");
      setShowKey(false);
      setView("form");
      return;
    }
    setView("models");
    await loadModelsForConnected(currentProvider);
  }

  async function loadModelsForConnected(currentProvider: DeviceModelProvider) {
    if (config === undefined) return;
    setModelsStatus("loading");
    try {
      const loaded = await loadProviderModels(currentProvider.id, config.baseUrl);
      setModels(loaded);
      setModelsStatus("ready");
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.device_model_list_failed", {
        code: "DEVICE_MODEL_LIST_FAILED",
        integration: "device-semantic",
        operation: "loadProviderModels",
      });
      if (error instanceof RangeError) {
        setModelsStatus("error");
        return;
      }
      setModelsStatus("error");
    }
  }

  async function pickConnectedModel(option: DeviceModelOption) {
    if (config === undefined || busyNow) return;
    const currentProvider = providerForConfig(config);
    if (currentProvider === undefined) return;
    const next: DeviceSemanticConfig = {
      ...config,
      model: option.id,
      protocol:
        currentProvider.id === "openrouter" || currentProvider.id === "jev"
          ? option.kind === "decision"
            ? "system-one"
            : "openai"
          : "openai",
    };
    setFieldError(undefined);
    setNotice(undefined);
    setBusy("changing");
    try {
      let result: DeviceModelTestResult;
      try {
        result = await testDeviceSemanticModel(next);
      } catch (error: unknown) {
        reportUnexpectedUiError(error, "ui.device_model_test_failed", {
          code: "DEVICE_MODEL_TEST_FAILED",
          integration: "device-semantic",
          operation: "testDeviceSemanticModel",
        });
        setNotice("The model test could not run. Check each field.");
        setView("connected");
        return;
      }
      if (result.status !== "ready") {
        const mapped = connectFailureMessage(result.reason, currentProvider.id);
        setNotice(mapped.message);
        setView("connected");
        return;
      }
      const saved = await model.saveConfig(next);
      if (!saved) {
        setNotice("That could not be saved on this phone.");
      }
      setView("connected");
    } finally {
      setBusy("none");
    }
  }

  function openPrivacy(returnTo: View_) {
    setPrivacyReturn(returnTo);
    setView("privacy");
  }

  async function removeModel() {
    if (busyNow) return;
    const removed = await model.remove();
    if (removed) {
      setFieldError(undefined);
      setNotice(undefined);
      setView("providers");
    }
  }

  return (
    <BentoSheet
      accessibilityLabel={view === "privacy" ? "What the model sees" : "Model"}
      dismissable={!busyNow && !model.saving}
      onDismiss={onDismiss}
      visible={visible}
    >
      {view === "privacy" ? (
        <>
          <BentoSheetHeader
            onBack={() => {
              if (initialPrivacy !== undefined) {
                onDismiss();
                return;
              }
              setView(privacyReturn);
            }}
            title="What the model sees"
          />
          <WhatModelSeesContent
            host={privacyHost}
            messages={initialPrivacy?.messages}
            rule={initialPrivacy?.rule}
          />
        </>
      ) : null}

      {view === "providers" ? (
        <>
          <BentoSheetHeader onClose={onDismiss} title="Add a model" />
          <ScrollView contentContainerStyle={{ gap: spacing.sm }}>
            {DEVICE_MODEL_PROVIDERS.map((item) => (
              <Pressable
                accessibilityLabel={`Add ${item.name}`}
                accessibilityRole="button"
                key={item.id}
                onPress={() => selectProvider(item)}
                style={({ pressed }) => [
                  styles.optionRow,
                  {
                    backgroundColor: bento.surface,
                    borderColor: bento.line,
                    borderRadius: radii.lg,
                    borderWidth: borders.hairline,
                    gap: spacing.sm,
                    minHeight: sizes.touchTarget + spacing.sm,
                    opacity: pressed ? theme.relay.interaction.pressedOpacity : 1,
                    paddingHorizontal: spacing.md,
                    paddingVertical: spacing.sm,
                  },
                ]}
              >
                <ProviderTile provider={item} />
                <AppText
                  style={{ color: bento.ink, flex: 1, fontFamily: fontFamilies.bodyStrong }}
                  variant="label"
                >
                  {item.name}
                </AppText>
                <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
              </Pressable>
            ))}
          </ScrollView>
        </>
      ) : null}

      {view === "form" ? (
        <>
          <BentoSheetHeader
            onBack={() => {
              setFieldError(undefined);
              if (stage === "model" && provider.field !== "other") {
                setStage("credentials");
                return;
              }
              backToProviders();
            }}
            onClose={onDismiss}
            title={provider.name}
          />
          <ScrollView
            contentContainerStyle={{ gap: spacing.md }}
            keyboardShouldPersistTaps="handled"
          >
            {provider.field === "other" ? (
              <>
                <BentoTextField
                  autoCapitalize="none"
                  error={fieldError?.field === "address" ? fieldError.message : undefined}
                  label="Address"
                  onChangeText={(address) => {
                    setForm((previous) => ({ ...previous, address }));
                    setFieldError(undefined);
                  }}
                  placeholder="https://…"
                  value={form.address}
                />
                <View style={{ gap: spacing.xs }}>
                  <AppText style={{ color: bento.muted }} variant="caption">
                    Type
                  </AppText>
                  <Segmented
                    onChange={(value) => {
                      setForm((previous) => ({ ...previous, type: value as "chat" | "decision" }));
                      setFieldError(undefined);
                    }}
                    options={[
                      { label: "Decision engine", value: "decision" },
                      { label: "Chat model", value: "chat" },
                    ]}
                    value={form.type}
                  />
                </View>
                <View style={{ gap: spacing.xs }}>
                  <AppText style={{ color: bento.muted }} variant="caption">
                    Format
                  </AppText>
                  <Segmented
                    onChange={(value) => {
                      setForm((previous) => ({
                        ...previous,
                        format: value as ProviderFormValues["format"],
                      }));
                      setFieldError(undefined);
                    }}
                    options={[
                      { label: "OpenAI", value: "openai" },
                      { label: "Jev", value: "jev" },
                      { label: "Ollama", value: "ollama" },
                    ]}
                    value={form.format}
                  />
                </View>
                <BentoTextField
                  autoCapitalize="none"
                  error={fieldError?.field === "model" ? fieldError.message : undefined}
                  label="Model"
                  onChangeText={(modelText) => {
                    setForm((previous) => ({ ...previous, modelText }));
                    setFieldError(undefined);
                  }}
                  placeholder="Model name"
                  value={form.modelText}
                />
              </>
            ) : provider.field === "key" ? (
              <BentoTextField
                autoCapitalize="none"
                error={fieldError?.field === "key" ? fieldError.message : undefined}
                label="API key"
                onChangeText={(apiKey) => {
                  setForm((previous) => ({ ...previous, apiKey }));
                  setFieldError(undefined);
                }}
                onToggleSecure={() => setShowKey((value) => !value)}
                placeholder={provider.id === "openrouter" ? "sk-or-…" : "Jev API key"}
                secureTextEntry={!showKey}
                value={form.apiKey}
              />
            ) : (
              <BentoTextField
                autoCapitalize="none"
                error={fieldError?.field === "address" ? fieldError.message : undefined}
                label="Address"
                onChangeText={(address) => {
                  setForm((previous) => ({ ...previous, address }));
                  setFieldError(undefined);
                }}
                placeholder={
                  provider.id === "ollama"
                    ? "http://192.168.1.20:11434"
                    : "http://192.168.1.20:1234"
                }
                value={form.address}
              />
            )}

            {provider.field !== "other" && stage === "model" ? (
              <>
                <ChoiceRow
                  label="Model"
                  onPress={() => {
                    setQuery("");
                    setModelsFrom("form");
                    setFieldError(undefined);
                    setView("models");
                  }}
                  sub={modelSelected === undefined ? "" : modelKindLabel(modelSelected.kind)}
                  value={modelSelected?.name ?? "Choose model"}
                />
                {fieldError?.field === "model" ? <Notice message={fieldError.message} /> : null}
              </>
            ) : null}

            {provider.field === "other" ? (
              <BentoTextField
                autoCapitalize="none"
                error={fieldError?.field === "key" ? fieldError.message : undefined}
                label="API key"
                onChangeText={(apiKey) => {
                  setForm((previous) => ({ ...previous, apiKey }));
                  setFieldError(undefined);
                }}
                onToggleSecure={() => setShowKey((value) => !value)}
                placeholder="Optional"
                secureTextEntry={!showKey}
                value={form.apiKey}
              />
            ) : null}

            {notice === undefined ? null : <Notice message={notice} tone="butter" />}
          </ScrollView>
          <BentoButton
            disabled={busyNow}
            fullWidth
            label={busy === "none" ? "Connect" : "Checking…"}
            large
            loading={busy !== "none"}
            onPress={() => void connect()}
            tone="blue"
          />
        </>
      ) : null}

      {view === "models" ? (
        <ModelsList
          from={modelsFrom}
          models={models}
          onBack={() => {
            setQuery("");
            setView(modelsFrom === "connected" ? "connected" : "form");
          }}
          onPick={(option) => {
            if (modelsFrom === "form") {
              setForm((previous) => ({ ...previous, modelId: option.id }));
              setFieldError(undefined);
              setView("form");
              return;
            }
            void pickConnectedModel(option);
          }}
          onRetry={() => {
            if (modelsFrom === "connected" && activeContext !== undefined) {
              void loadModelsForConnected(activeContext);
            }
          }}
          providerName={activeContext?.name ?? provider.name}
          query={query}
          selectedId={
            modelsFrom === "form"
              ? form.modelId
              : config !== undefined && activeContext?.id === providerForConfig(config)?.id
                ? config.model
                : ""
          }
          setQuery={setQuery}
          status={modelsStatus}
        />
      ) : null}

      {view === "key" ? (
        <>
          <BentoSheetHeader
            onBack={() => {
              setFieldError(undefined);
              setNotice(undefined);
              setKeyDraft("");
              setShowKey(false);
              setView("connected");
            }}
            title="API key"
          />
          <ScrollView
            contentContainerStyle={{ gap: spacing.md }}
            keyboardShouldPersistTaps="handled"
          >
            <BentoTextField
              autoCapitalize="none"
              error={fieldError?.field === "key" ? fieldError.message : undefined}
              label="API key"
              onChangeText={(apiKey) => {
                setKeyDraft(apiKey);
                setFieldError(undefined);
              }}
              onToggleSecure={() => setShowKey((value) => !value)}
              placeholder={
                connectedProvider?.id === "jev"
                  ? "Jev API key"
                  : connectedProvider?.id === "other"
                    ? "Optional"
                    : "sk-or-…"
              }
              secureTextEntry={!showKey}
              value={keyDraft}
            />
            {fieldError !== undefined && fieldError.field !== "key" ? (
              <Notice message={fieldError.message} />
            ) : null}
            {notice === undefined ? null : <Notice message={notice} tone="butter" />}
            {model.saveError === null ? null : (
              <Notice message="That could not be saved on this phone." />
            )}
          </ScrollView>
          <BentoButton
            disabled={busyNow}
            fullWidth
            label={busy === "connecting" ? "Checking…" : "Save key"}
            large
            loading={busy === "connecting"}
            onPress={() => void saveReplacedKey()}
            tone="blue"
          />
        </>
      ) : null}

      {view === "connected" && config !== undefined ? (
        <>
          <BentoSheetHeader onClose={onDismiss} title="Model" />
          <ScrollView contentContainerStyle={{ gap: spacing.sm }}>
            <View
              style={[
                styles.connectedCard,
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
              <ProviderTile provider={providerForConfig(config) ?? providerById("other")} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <AppText
                  style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
                  variant="label"
                >
                  {configTitle(config)}
                </AppText>
                <AppText style={{ color: bento.muted }} variant="caption">
                  {host}
                </AppText>
              </View>
              {busy === "changing" ? (
                <View
                  style={[
                    styles.tagPill,
                    {
                      backgroundColor: bento.surfaceSoft,
                      borderRadius: radii.pill,
                      gap: spacing.xs,
                    },
                  ]}
                >
                  <ActivityIndicator color={bento.muted} size="small" />
                  <AppText style={{ color: bento.ink }} variant="caption">
                    Checking…
                  </AppText>
                </View>
              ) : (
                <View
                  style={[
                    styles.tagPill,
                    {
                      backgroundColor: bento.mint,
                      borderRadius: radii.pill,
                      gap: spacing.xs,
                      paddingHorizontal: spacing.sm,
                      paddingVertical: spacing.xs,
                    },
                  ]}
                >
                  <Icon color={bento.mintInk} size={scale(sizes.icon.xs)} source="check" />
                  <AppText style={{ color: bento.mintInk }} variant="caption">
                    Connected
                  </AppText>
                </View>
              )}
            </View>

            <ChoiceRow
              label="Model"
              onPress={() => void openConnectedModels()}
              sub={configKind(config) === "decision" ? "Decision engine" : "Chat model"}
              value={config.model}
            />

            {connectedProvider?.field === "address" ? null : (
              <ChoiceRow
                label="API key"
                onPress={openReplaceKey}
                sub=""
                value={config.apiKey === undefined ? "Not set" : "Replace"}
              />
            )}

            <Pressable
              accessibilityLabel="What the model sees"
              accessibilityRole="button"
              onPress={() => openPrivacy("connected")}
              style={({ pressed }) => [
                styles.fieldRow,
                {
                  backgroundColor: bento.surface,
                  borderColor: bento.line,
                  borderRadius: radii.lg,
                  borderWidth: borders.hairline,
                  gap: spacing.sm,
                  minHeight: sizes.touchTarget + spacing.sm,
                  opacity: pressed ? theme.relay.interaction.pressedOpacity : 1,
                  paddingHorizontal: spacing.md,
                },
              ]}
            >
              <Icon color={bento.ink} size={scale(sizes.icon.md)} source="eye-outline" />
              <AppText
                style={{ color: bento.ink, flex: 1, fontFamily: fontFamilies.bodyStrong }}
                variant="label"
              >
                What the model sees
              </AppText>
              <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
            </Pressable>

            <View
              style={[
                styles.fieldRow,
                {
                  backgroundColor: bento.surface,
                  borderColor: bento.line,
                  borderRadius: radii.lg,
                  borderWidth: borders.hairline,
                  gap: spacing.sm,
                  minHeight: sizes.touchTarget + spacing.sm,
                  paddingHorizontal: spacing.md,
                },
              ]}
            >
              <AppText
                style={{ color: bento.ink, flex: 1, fontFamily: fontFamilies.bodyStrong }}
                variant="label"
              >
                Check older messages
              </AppText>
              <Switch
                accessibilityLabel="Check older messages"
                color={bento.blue}
                disabled={busyNow || model.saving}
                onValueChange={(value) => {
                  void model.setExistingAgreement(value);
                }}
                value={config.allowExisting === true}
              />
            </View>

            {model.agreementError === null ? null : (
              <Notice message="Could not save that choice. Try again." />
            )}
            {fieldError !== undefined ? <Notice message={fieldError.message} /> : null}
            {notice === undefined ? null : <Notice message={notice} />}
            {model.saveError === null ? null : (
              <Notice message="That could not be saved on this phone." />
            )}

            <BentoButton
              disabled={busyNow}
              fullWidth
              label="Remove model"
              large
              onPress={() => {
                model.clearRemoveError();
                setNotice(undefined);
                setView("confirm");
              }}
              tone="coral"
            />
          </ScrollView>
        </>
      ) : null}

      {view === "confirm" ? (
        <>
          <BentoSheetHeader onClose={() => setView("connected")} title="Remove model?" />
          <BentoButton
            disabled={busyNow}
            fullWidth
            label={model.saving ? "Removing…" : "Remove"}
            large
            loading={model.saving}
            onPress={() => void removeModel()}
            tone="coral"
          />
          <BentoButton
            disabled={busyNow}
            fullWidth
            label="Cancel"
            onPress={() => setView("connected")}
            tone="ghost"
          />
          {model.removeError === undefined ? null : <Notice message={model.removeError} />}
        </>
      ) : null}
    </BentoSheet>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center" },
  connectedCard: { alignItems: "center", flexDirection: "row" },
  fieldRow: { alignItems: "center", flexDirection: "row" },
  optionRow: { alignItems: "center", flexDirection: "row" },
  searchInput: { flex: 1, fontWeight: "600", paddingVertical: 0 },
  searchWrap: { alignItems: "center", flexDirection: "row" },
  segment: { alignItems: "center", justifyContent: "center" },
  tagPill: { alignItems: "center", flexDirection: "row" },
  wrapRow: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
});
