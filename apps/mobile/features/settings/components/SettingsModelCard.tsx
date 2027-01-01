import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { DeviceModelDialog } from "@/features/privacy/components/DeviceModelDialog";
import { useDeviceModel } from "@/features/privacy/hooks/useDeviceModel";
import { useLastModelError } from "@/features/privacy/hooks/useDeviceModelErrors";
import { deviceModelFormDefaults } from "@/features/privacy/models/deviceModelPresentation";
import { reportUnexpectedUiError } from "@/lib/observability";
import { fontFamilies, useRelayTheme } from "@/theme";

import { SettingsButton } from "./SettingsButton";
import { SettingsDialog } from "./SettingsDialog";

type SettingsModelCardProps = {
  tenantId: string | undefined;
};

/** The model this phone asks, as one row that opens the existing setup dialog. */
export function SettingsModelCard({ tenantId }: SettingsModelCardProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const model = useDeviceModel(tenantId);
  const lastError = useLastModelError(
    model.config === undefined ? undefined : tenantId,
    model.config?.activeSince,
  );
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [agreeing, setAgreeing] = useState(false);
  const configured = model.config !== undefined;
  const checksOlder = model.config?.allowExisting === true;
  const subtitle =
    tenantId === undefined
      ? "Not available"
      : model.loading
        ? "Checking..."
        : configured
          ? "On this phone"
          : "Not set up";
  const openable = tenantId !== undefined && !model.loading;

  return (
    <>
      <View
        style={[
          styles.card,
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
        <Pressable
          accessibilityHint="Opens the model setup for this phone"
          accessibilityLabel={`Model on this phone, ${subtitle}`}
          accessibilityRole="button"
          accessibilityState={{ disabled: !openable }}
          disabled={!openable}
          onPress={() => setEditing(true)}
          style={({ pressed }) => [
            styles.row,
            {
              gap: spacing.md,
              minHeight: scale(sizes.touchTarget),
              opacity: pressed ? interaction.pressedOpacity : 1,
              paddingHorizontal: spacing.xs,
            },
          ]}
        >
          <View
            style={[
              styles.tile,
              {
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.md,
                height: scale(sizes.bentoTile),
                width: scale(sizes.bentoTile),
              },
            ]}
          >
            <Icon color={bento.ink} size={scale(sizes.icon.md)} source="cpu-64-bit" />
          </View>
          <View style={styles.text}>
            <AppText style={{ color: bento.ink }} variant="label">
              Model on this phone
            </AppText>
            <AppText style={{ color: bento.muted }} variant="caption">
              {subtitle}
            </AppText>
          </View>
          {model.loading ? (
            <ActivityIndicator color={bento.muted} size="small" />
          ) : (
            <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
          )}
        </Pressable>
        {lastError === undefined ? null : (
          <View
            accessibilityLiveRegion="polite"
            style={{
              backgroundColor: bento.coral,
              borderRadius: radii.lg,
              gap: spacing.xxs,
              padding: spacing.sm,
            }}
          >
            <AppText
              style={{ color: bento.coralInk, fontFamily: fontFamilies.bodyStrong }}
              variant="caption"
            >
              Last model error
            </AppText>
            <AppText style={{ color: bento.coralInk }} variant="caption">
              {lastError}
            </AppText>
          </View>
        )}
        {configured ? (
          <View style={{ gap: spacing.sm, paddingHorizontal: spacing.xs }}>
            <AppText style={{ color: bento.muted }} variant="caption">
              {checksOlder
                ? "Messages saved before this model was set up can be checked too."
                : "Only new messages are checked. Older ones stay waiting for a model."}
            </AppText>
            <View style={[styles.actions, { gap: spacing.sm }]}>
              <SettingsButton
                label={checksOlder ? "Stop checking older messages" : "Also check older messages"}
                onPress={() => setAgreeing(true)}
                tone="ghost"
              />
              <SettingsButton
                label="Remove from this phone"
                onPress={() => setRemoving(true)}
                tone="ghost"
              />
            </View>
          </View>
        ) : null}
      </View>

      <DeviceModelDialog
        configured={configured}
        defaults={deviceModelFormDefaults(model.config)}
        {...(model.saveError === null
          ? {}
          : { errorMessage: "That could not be saved on this phone." })}
        onDismiss={() => setEditing(false)}
        onSave={async (values) => {
          await model.save(values);
          setEditing(false);
        }}
        onTest={model.test}
        saving={model.saving}
        visible={editing}
      />

      <SettingsDialog
        actions={
          <>
            <SettingsButton
              disabled={model.saving}
              label="Cancel"
              onPress={() => setAgreeing(false)}
              tone="ghost"
            />
            <SettingsButton
              label={checksOlder ? "Stop checking" : "Check older messages"}
              loading={model.saving}
              onPress={() => {
                void model.setExistingAgreement(!checksOlder).then((saved) => {
                  if (saved) setAgreeing(false);
                });
              }}
              tone={checksOlder ? "ghost" : "primary"}
            />
          </>
        }
        dismissable={!model.saving}
        onDismiss={() => setAgreeing(false)}
        title={checksOlder ? "Stop checking older messages?" : "Check older messages too?"}
        visible={agreeing}
      >
        <AppText style={{ color: bento.muted }} variant="body">
          {checksOlder
            ? "Messages saved before now will no longer be sent to your model. New messages keep being checked."
            : "Messages already saved on this phone will also be sent to your model, one rule at a time. Only the fields each rule allows leave this phone. You can stop this at any time."}
        </AppText>
        {model.agreementError === null ? null : (
          <AppText
            accessibilityLiveRegion="assertive"
            style={{ color: theme.relay.colors.danger }}
            variant="caption"
          >
            That could not be saved on this phone.
          </AppText>
        )}
      </SettingsDialog>

      <SettingsDialog
        actions={
          <>
            <SettingsButton
              disabled={model.saving}
              label="Cancel"
              onPress={() => setRemoving(false)}
              tone="ghost"
            />
            <SettingsButton
              label="Remove"
              loading={model.saving}
              onPress={() => {
                void model
                  .remove()
                  .then(() => setRemoving(false))
                  .catch((error: unknown) =>
                    reportUnexpectedUiError(error, "ui.device_model_remove_failed", {
                      code: "DEVICE_MODEL_REMOVE_FAILED",
                      integration: "device-semantic",
                      operation: "clearDeviceSemanticConfig",
                    }),
                  );
              }}
              tone="danger"
            />
          </>
        }
        dismissable={!model.saving}
        onDismiss={() => setRemoving(false)}
        title="Remove this phone's model?"
        visible={removing}
      >
        <AppText style={{ color: bento.muted }} variant="body">
          Rules that ask a model will wait for one again. Only the address and key stored on this
          phone are removed.
        </AppText>
      </SettingsDialog>
    </>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap" },
  card: { width: "100%" },
  row: { alignItems: "center", flexDirection: "row" },
  text: { flex: 1 },
  tile: { alignItems: "center", justifyContent: "center" },
});
