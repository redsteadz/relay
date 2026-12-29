import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import type { DeviceStorageStatus } from "@/modules/relay-device-ingress";
import { useRelayTheme } from "@/theme";

import { BentoButton } from "./BentoButton";
import { useBentoScale } from "./bentoScale";

/**
 * The one storage warning the inbox shows above its list.
 *
 * Under the write reserve saves are already failing, so that state outranks the earlier "low space"
 * warning. The banner stays until storage recovers and always pairs its warning icon with words.
 */
export function BentoStorageBanner({
  onOpenStorage,
  storage,
}: {
  onOpenStorage: () => void;
  storage: DeviceStorageStatus | undefined;
}) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  if (storage === undefined) return null;
  const saveFailing =
    storage.writeReserveBytes > 0 && storage.freeBytes <= storage.writeReserveBytes;
  const lowSpace = storage.lowSpace && !saveFailing;
  if (!saveFailing && !lowSpace) return null;
  const title = saveFailing ? "Messages not saving" : "Phone storage is low";
  const detail = saveFailing
    ? "New messages can't be saved. Free up space."
    : "Free up space so new messages can save.";
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityRole="alert"
      style={[
        styles.banner,
        {
          backgroundColor: bento.coral,
          borderRadius: radii.xl,
          gap: spacing.sm,
          padding: spacing.md,
        },
      ]}
    >
      <Icon color={bento.coralInk} size={scale(sizes.icon.lg)} source="alert-outline" />
      <View style={[styles.copy, { gap: spacing.xxs }]}>
        <AppText style={{ color: bento.coralInk }} variant="label">
          {title}
        </AppText>
        <AppText style={{ color: bento.coralInk }} variant="caption">
          {detail}
        </AppText>
        <View style={[styles.action, { marginTop: spacing.xs }]}>
          <BentoButton label="Storage settings" onPress={onOpenStorage} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  action: { alignItems: "flex-start" },
  banner: { alignItems: "flex-start", flexDirection: "row" },
  copy: { flex: 1, minWidth: 0 },
});
