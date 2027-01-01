import { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { DeviceModelSheet } from "@/features/privacy/components/DeviceModelSheet";
import { useDeviceModel } from "@/features/privacy/hooks/useDeviceModel";
import { useLastModelError } from "@/features/privacy/hooks/useDeviceModelErrors";
import { configTitle } from "@/features/privacy/models/providerModels";
import { fontFamilies, useRelayTheme } from "@/theme";

type SettingsModelCardProps = {
  tenantId: string | undefined;
};

/** The model this phone asks, as one row that opens the model sheet. */
export function SettingsModelCard({ tenantId }: SettingsModelCardProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const model = useDeviceModel(tenantId);
  const lastError = useLastModelError(
    model.config === undefined ? undefined : tenantId,
    model.savedAt,
  );
  const [open, setOpen] = useState(false);
  const subtitle =
    tenantId === undefined
      ? "Not available"
      : model.loading
        ? "Checking..."
        : model.config !== undefined
          ? configTitle(model.config)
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
          onPress={() => setOpen(true)}
          style={({ pressed }) => [
            styles.row,
            {
              gap: spacing.md,
              minHeight: scale(sizes.touchTarget),
              opacity: pressed ? interaction.pressedOpacity : 1,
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
            <Icon color={bento.ink} size={scale(sizes.icon.md)} source="creation" />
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
      </View>

      <DeviceModelSheet model={model} onDismiss={() => setOpen(false)} visible={open} />
    </>
  );
}

const styles = StyleSheet.create({
  card: { width: "100%" },
  row: { alignItems: "center", flexDirection: "row" },
  text: { flex: 1, minWidth: 0 },
  tile: { alignItems: "center", justifyContent: "center" },
});
