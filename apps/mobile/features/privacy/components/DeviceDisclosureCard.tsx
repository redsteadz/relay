import { StyleSheet, View } from "react-native";
import { Chip, Surface } from "react-native-paper";

import { AppText, StatusMessage } from "@/components/ui";
import { useRelayTheme } from "@/theme";

import type { DeviceDisclosureView } from "../models/deviceDisclosurePresentation";

/** One model request made from this phone, shown without needing an account. */
export function DeviceDisclosureCard({ disclosure }: { disclosure: DeviceDisclosureView }) {
  const theme = useRelayTheme();
  return (
    <Surface
      elevation={theme.relay.elevation.flat}
      style={[
        {
          backgroundColor: theme.relay.colors.surface,
          borderColor: theme.relay.colors.border,
          borderWidth: theme.relay.borders.hairline,
          borderRadius: theme.relay.radii.lg,
          gap: theme.relay.spacing.md,
          padding: theme.relay.spacing.lg,
        },
      ]}
    >
      <View style={[styles.heading, { gap: theme.relay.spacing.sm }]}>
        <View style={styles.copy}>
          <AppText variant="title">{disclosure.purpose}</AppText>
          <AppText tone="muted" variant="caption">
            {disclosure.createdAtLabel}
          </AppText>
        </View>
        <Chip compact>{disclosure.decisionLabel}</Chip>
      </View>
      <AppText tone="muted">Model: {disclosure.model}</AppText>
      <AppText tone="muted" variant="caption">
        {disclosure.hostLabel}
      </AppText>
      {disclosure.fields.length === 0 ? (
        <AppText tone="muted" variant="caption">
          No fields were sent.
        </AppText>
      ) : (
        <View style={[styles.fields, { gap: theme.relay.spacing.sm }]}>
          {disclosure.fields.map((field) => (
            <Chip compact key={field}>
              {field}
            </Chip>
          ))}
        </View>
      )}
      {disclosure.redactionLabels.map((label) => (
        <AppText key={label} tone="muted" variant="caption">
          {label}
        </AppText>
      ))}
      {disclosure.failureMessage === undefined ? null : (
        <StatusMessage tone="warning">{disclosure.failureMessage}</StatusMessage>
      )}
      <AppText tone="muted" variant="caption">
        Relay records field names and the endpoint only. It never stores the prompt or source
        content.
      </AppText>
    </Surface>
  );
}

const styles = StyleSheet.create({
  copy: { flex: 1 },
  fields: { flexDirection: "row", flexWrap: "wrap" },
  heading: { alignItems: "flex-start", flexDirection: "row" },
});
