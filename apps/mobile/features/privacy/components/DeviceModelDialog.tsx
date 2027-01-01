import type { SemanticResponseFormat } from "@relay/contracts";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Chip } from "react-native-paper";

import { AppButton, AppDialog, AppText, AppTextInput, StatusMessage } from "@/components/ui";
import type { DeviceModelTestResult } from "@/lib/device-model-test";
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
    } catch {
      setTestError(MODEL_TEST_UNEXPECTED_MESSAGE);
    } finally {
      setTestPending(false);
    }
  }

  return (
    <AppDialog
      actions={
        <>
          {onTest === undefined ? null : (
            <AppButton
              disabled={saving || testPending}
              label={testPending ? "Testing..." : "Test"}
              loading={testPending}
              onPress={() => void runTest()}
              tone="secondary"
            />
          )}
          <AppButton
            disabled={saving || testPending}
            label="Cancel"
            onPress={onDismiss}
            tone="secondary"
          />
          <AppButton
            disabled={saving || testPending}
            label={saving ? "Saving..." : "Save"}
            loading={saving}
            onPress={() => {
              setAttempted(true);
              if (deviceModelFormError(values) !== undefined) return;
              void onSave(values);
            }}
          />
        </>
      }
      icon="brain"
      onDismiss={onDismiss}
      title="Model on this phone"
      visible={visible}
    >
      <View style={[styles.form, { gap: theme.relay.spacing.sm }]}>
        <AppText tone="muted" variant="caption">
          Relay asks this model directly from your phone. Nothing goes through Relay&apos;s servers,
          and the key stays on this device.
        </AppText>

        <View style={[styles.presets, { gap: theme.relay.spacing.xxs }]}>
          {DEVICE_MODEL_PRESETS.map((preset) => (
            <Chip
              compact
              key={preset.id}
              onPress={() => {
                changeValues({
                  apiKey: values.apiKey,
                  baseUrl: preset.baseUrl,
                  model: preset.model,
                  protocol: preset.protocol,
                  responseFormat: preset.responseFormat,
                });
              }}
            >
              {preset.label}
            </Chip>
          ))}
        </View>

        {/*
          The kind of model comes before its address, because it decides what the address means: a
          decision engine answers at `/systemone` and a chat model at `/chat/completions`, and the
          same host can serve either.
        */}
        <View style={[styles.presets, { gap: theme.relay.spacing.xxs }]}>
          {DEVICE_MODEL_PROTOCOLS.map((protocol) => (
            <Chip
              compact
              key={protocol.value}
              onPress={() => changeValues({ ...values, protocol: protocol.value })}
              selected={values.protocol === protocol.value}
            >
              {protocol.label}
            </Chip>
          ))}
        </View>
        <AppText tone="muted" variant="caption">
          {DEVICE_MODEL_PROTOCOLS.find((entry) => entry.value === values.protocol)?.detail}
        </AppText>

        <AppTextInput
          autoCapitalize="none"
          errorMessage={baseUrlError}
          label="Where it answers"
          onChangeText={(baseUrl) => changeValues({ ...values, baseUrl })}
          placeholder="http://192.168.1.10:11434/v1"
          value={values.baseUrl}
        />
        <AppTextInput
          autoCapitalize="none"
          errorMessage={modelError}
          label="Model"
          onChangeText={(model) => changeValues({ ...values, model })}
          placeholder="llama3.2:3b"
          value={values.model}
        />
        <AppTextInput
          autoCapitalize="none"
          errorMessage={keyError}
          label={configured ? "Key (leave blank to keep the saved one)" : "Key (optional)"}
          onChangeText={(apiKey) => changeValues({ ...values, apiKey })}
          secureTextEntry
          value={values.apiKey}
        />
        <AppText tone="muted" variant="caption">
          Most models you run yourself need no key.
        </AppText>

        {/*
          Only a chat model has a response format. A decision engine answers in one forward pass and
          has nothing to shape, so offering the control there would be a setting with no effect.
        */}
        {values.protocol === "system-one" ? null : (
          <View style={[styles.presets, { gap: theme.relay.spacing.xxs }]}>
            {RESPONSE_FORMATS.map((format) => (
              <Chip
                compact
                key={format.value}
                onPress={() => changeValues({ ...values, responseFormat: format.value })}
                selected={values.responseFormat === format.value}
              >
                {format.label}
              </Chip>
            ))}
          </View>
        )}

        {errorMessage === undefined ? null : (
          <StatusMessage tone="error">{errorMessage}</StatusMessage>
        )}
        {testPending ? (
          <AppText accessibilityLiveRegion="polite" tone="muted" variant="caption">
            {MODEL_TESTING_MESSAGE}
          </AppText>
        ) : null}
        {outcome === undefined ? null : (
          <StatusMessage tone={outcome.tone}>{outcome.message}</StatusMessage>
        )}
        {testError === undefined ? null : <StatusMessage tone="error">{testError}</StatusMessage>}
      </View>
    </AppDialog>
  );
}

const styles = StyleSheet.create({
  form: { width: "100%" },
  presets: { flexDirection: "row", flexWrap: "wrap" },
});
