import type { FilterRuleVersion } from "@relay/contracts";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon, Switch } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { categoryTone, type BentoRowTag } from "@/features/inbox/models/archiveInboxPresentation";
import { fontFamilies, useRelayTheme } from "@/theme";

import { RuleAppStack } from "./RuleAppStack";

type BentoRuleRowProps = {
  applicationIds: readonly string[];
  busy: boolean;
  categoryName: string | undefined;
  icons: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
  modelError: string | undefined;
  onOpen: () => void;
  onToggleEnabled: () => void;
  revision: FilterRuleVersion;
};

/** One rule: its apps, its name, where it files, a pause switch and the way in. */
export function BentoRuleRow({
  applicationIds,
  busy,
  categoryName,
  icons,
  labels,
  modelError,
  onOpen,
  onToggleEnabled,
  revision,
}: BentoRuleRowProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const tags: BentoRowTag[] = [
    categoryName === undefined
      ? { icon: "folder-outline", key: "category", label: "No category", tone: "neutral" }
      : {
          icon: "folder-outline",
          key: "category",
          label: categoryName,
          tone: categoryTone({ name: categoryName }),
        },
  ];
  if (!revision.enabled) {
    tags.push({ icon: "pause-circle-outline", key: "paused", label: "Paused", tone: "neutral" });
  }

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
        },
      ]}
    >
      <Pressable
        accessibilityHint="Opens this rule to edit it"
        accessibilityLabel={`${revision.name}, ${revision.enabled ? "on" : "paused"}`}
        accessibilityRole="button"
        onPress={onOpen}
        style={({ pressed }) => [
          styles.body,
          {
            gap: spacing.sm + 2,
            opacity: pressed ? interaction.pressedOpacity : 1,
            padding: spacing.md,
          },
        ]}
      >
        <RuleAppStack
          applicationIds={applicationIds}
          icons={icons}
          labels={labels}
          size={sizes.bentoTile + 2}
        />
        <View style={{ flex: 1, gap: spacing.xxs, minWidth: 0 }}>
          <AppText
            numberOfLines={2}
            style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
            variant="label"
          >
            {revision.name}
          </AppText>
          <View style={[styles.tags, { gap: spacing.xs, marginTop: spacing.xxs }]}>
            {tags.map((tag) => (
              <BentoTag key={tag.key} tag={tag} />
            ))}
          </View>
        </View>
        <View style={[styles.switchWrap, { minHeight: sizes.compactTouchTarget }]}>
          <Switch
            accessibilityLabel={revision.enabled ? "Pause rule" : "Turn rule on"}
            color={bento.blue}
            disabled={busy}
            onValueChange={onToggleEnabled}
            value={revision.enabled}
          />
        </View>
        <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
      </Pressable>
      {modelError === undefined ? null : (
        <View
          accessibilityLiveRegion="polite"
          style={{
            backgroundColor: bento.coral,
            marginHorizontal: spacing.md,
            marginBottom: spacing.md,
            borderRadius: radii.md,
            paddingHorizontal: spacing.sm,
            paddingVertical: spacing.xs,
          }}
        >
          <AppText style={{ color: bento.coralInk }} variant="caption">
            {modelError}
          </AppText>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { alignItems: "center", flexDirection: "row", width: "100%" },
  card: { overflow: "hidden", width: "100%" },
  switchWrap: { justifyContent: "center" },
  tags: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
});
