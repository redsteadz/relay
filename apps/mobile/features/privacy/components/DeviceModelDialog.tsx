import type { SemanticResponseFormat } from "@relay/contracts";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import {
  BentoChoiceChip,
  BentoField,
  BentoRuleNotice,
} from "@/features/filters/components/BentoRuleForm";
import { SettingsButton } from "@/features/settings/components/SettingsButton";
import { SettingsDialog } from "@/features/settings/components/SettingsDialog";
import type { DeviceModelTestResult } from "@/lib/device-model-test";
import { reportUnexpectedUiError } from "@/lib/observability";
import { useRelayTheme } from "@/theme";

import {
  deviceModelBaseUrlError,
  deviceModelError,
  deviceModelFormError,
  deviceModelKeyError,
  DEVICE_MODEL_PRESETS,
  DEVICE_MODEL_PROTOCOLS,
  type DeviceModelFormValues,
} from "../models/deviceModelPresentation";
import {
  MODEL_TESTING_MESSAGE,
  MODEL_TEST_UNEXPECTED_MESSAGE,
  modelTestOutcome,
} from "../models/modelTestPresentation";

/** A local server widely implements the JSON-object form and widely does not implement the strict one. */
const RESPONSE_FORMATS: readonly { label: string; value: SemanticResponseFormat }[] = [
  { label: "JSON object", value: "json-object" },
  { label: "Strict schema", value: "json-schema" },
  { label: "No hint", value: "none" },
];

type DeviceModelDialogProps = {
  configured: boolean;
  defaults: DeviceModelFormValues;
  errorMessage?: string | undefined;
  onDismiss: () => void;
  onSave: (values: DeviceModelFormValues) => Promise<void>;
  onTest?: (values: DeviceModelFormValues) => Promise<DeviceModelTestResult>;
  saving: boolean;
  visible: boolean;
};

export function DeviceModelDialog({
  configured,
  defaults,
  errorMessage,
  onDismiss,
  onSave,
  onTest,
  saving,
  visible,
}: DeviceModelDialogProps) {
  const theme = useRelayTheme();
  const { spacing } = theme.relay;
  const [values, setValues] = useState<DeviceModelFormValues>(defaults);
  const [attempted, setAttempted] = useState(false);
  const [testPending, setTestPending] = useState(false);
  const [testResult, setTestResult] = useState<DeviceModelTestResult>();
  const [testError, setTestError] = useState<string>();

  useEffect(() => {
    if (visible) {
      setValues(defaults);
      setAttempted(false);
      setTestPending(false);
      setTestResult(undefined);
      setTestError(undefined);
    }
  }, [defaults, visible]);

  const baseUrlError = attempted ? deviceModelBaseUrlError(values.baseUrl) : undefined;
  const modelError = attempted ? deviceModelError(values.model) : undefined;
  const keyError = attempted ? deviceModelKeyError(values.apiKey) : undefined;
  const outcome = testResult === undefined ? undefined : modelTestOutcome(testResult);

  function changeValues(next: DeviceModelFormValues) {
    setValues(next);
    setTestResult(undefined);
    setTestError(undefined);
  }

  async function runTest() {
    if (onTest === undefined || testPending) return;
    setAttempted(true);
    if (deviceModelFormError(values) !== undefined) return;
    setTestPending(true);
    setTestResult(undefined);
    setTestError(undefined);
    try {
      setTestResult(await onTest(values));
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.device_model_test_failed", {
        code: "DEVICE_MODEL_TEST_FAILED",
        integration: "device-semantic",
        operation: "testDeviceSemanticModel",
      });
      setTestError(MODEL_TEST_UNEXPECTED_MESSAGE);
    } finally {
      setTestPending(false);
    }
  }

  async function save() {
    setAttempted(true);
    if (deviceModelFormError(values) !== undefined) return;
    try {
      await onSave(values);
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.device_model_save_failed", {
        code: "DEVICE_MODEL_SAVE_FAILED",
        integration: "device-semantic",
        operation: "writeDeviceSemanticConfig",
      });
    }
  }

  return (
    <SettingsDialog
      actions={
        <>
          {onTest === undefined ? null : (
            <SettingsButton
              disabled={saving || testPending}
              label={testPending ? "Testing..." : "Test"}
              loading={testPending}
              onPress={() => void runTest()}
              tone="ghost"
            />
          )}
          <SettingsButton
            disabled={saving || testPending}
            label="Cancel"
            onPress={onDismiss}
            tone="ghost"
          />
          <SettingsButton
            disabled={saving || testPending}
            label={saving ? "Saving..." : "Save"}
            loading={saving}
            onPress={() => void save()}
            tone="primary"
          />
        </>
      }
      dismissable={!saving && !testPending}
      onDismiss={onDismiss}
      title="Model on this phone"
      visible={visible}
    >
      <View style={{ gap: spacing.sm }}>
        <AppText style={{ color: theme.relay.bento.muted }} variant="caption">
          Relay asks this model directly from your phone. Nothing goes through Relay&apos;s servers,
          and the key stays on this device.
        </AppText>

        <View style={[styles.chips, { gap: spacing.xs }]}>
          {DEVICE_MODEL_PRESETS.map((preset) => (
            <BentoChoiceChip
              key={preset.id}
              label={preset.label}
              onPress={() => {
                changeValues({
                  apiKey: values.apiKey,
                  baseUrl: preset.baseUrl,
                  model: preset.model,
                  protocol: preset.protocol,
                  responseFormat: preset.responseFormat,
                });
              }}
              selected={
                values.baseUrl === preset.baseUrl &&
                values.protocol === preset.protocol &&
                values.model === preset.model
              }
            />
          ))}
        </View>

        {/*
          The kind of model comes before its address, because it decides what the address means: a
          decision engine answers at `/systemone` and a chat model at `/chat/completions`, and the
          same host can serve either.
        */}
        <View style={[styles.chips, { gap: spacing.xs }]}>
          {DEVICE_MODEL_PROTOCOLS.map((protocol) => (
            <BentoChoiceChip
              key={protocol.value}
              label={protocol.label}
              onPress={() => changeValues({ ...values, protocol: protocol.value })}
              selected={values.protocol === protocol.value}
            />
          ))}
        </View>
        <AppText style={{ color: theme.relay.bento.muted }} variant="caption">
          {DEVICE_MODEL_PROTOCOLS.find((entry) => entry.value === values.protocol)?.detail}
        </AppText>

        <BentoField
          autoCapitalize="none"
          error={baseUrlError}
          label="Where it answers"
          onChangeText={(baseUrl) => changeValues({ ...values, baseUrl })}
          placeholder="http://192.168.1.10:11434/v1"
          value={values.baseUrl}
        />
        <BentoField
          autoCapitalize="none"
          error={modelError}
          label="Model"
          onChangeText={(model) => changeValues({ ...values, model })}
          placeholder="llama3.2:3b"
          value={values.model}
        />
        <BentoField
          autoCapitalize="none"
          error={keyError}
          label={configured ? "Key (leave blank to keep the saved one)" : "Key (optional)"}
          onChangeText={(apiKey) => changeValues({ ...values, apiKey })}
          placeholder="No key needed for most local models"
          secureTextEntry
          value={values.apiKey}
        />
        <AppText style={{ color: theme.relay.bento.muted }} variant="caption">
          Most models you run yourself need no key.
        </AppText>

        {/*
          Only a chat model has a response format. A decision engine answers in one forward pass and
          has nothing to shape, so offering the control there would be a setting with no effect.
        */}
        {values.protocol === "system-one" ? null : (
          <View style={[styles.chips, { gap: spacing.xs }]}>
            {RESPONSE_FORMATS.map((format) => (
              <BentoChoiceChip
                key={format.value}
                label={format.label}
                onPress={() => changeValues({ ...values, responseFormat: format.value })}
                selected={values.responseFormat === format.value}
              />
            ))}
          </View>
        )}

        {errorMessage === undefined ? null : (
          <BentoRuleNotice message={errorMessage} title="Not saved" tone="coral" />
        )}
        {testPending ? <BentoRuleNotice message={MODEL_TESTING_MESSAGE} tone="butter" /> : null}
        {outcome === undefined ? null : (
          <BentoRuleNotice
            message={outcome.message}
            tone={outcome.tone === "success" ? "mint" : "coral"}
          />
        )}
        {testError === undefined ? null : <BentoRuleNotice message={testError} tone="coral" />}
      </View>
    </SettingsDialog>
  );
}

const styles = StyleSheet.create({
  chips: { flexDirection: "row", flexWrap: "wrap" },
});
