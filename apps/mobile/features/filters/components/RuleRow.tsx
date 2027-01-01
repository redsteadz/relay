import type { FilterRuleVersion } from "@relay/contracts";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon, Switch } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { categoryTone, type BentoRowTag } from "@/features/inbox/models/archiveInboxPresentation";
import { fontFamilies, useRelayTheme } from "@/theme";

import { filterRuleSentence } from "../models/filterPresentation";

/**
 * One rule in Lagoon: its compiled sentence, where it files, and its pause switch.
 *
 * The sentence is built from the compiled plan rather than the author's intent, so what is read is
 * what runs. Pausing and the last model error sit on the card because both are answers to "why has
 * this rule not filed anything?" and neither should require opening the editor.
 */
export function RuleRow({
  busy,
  categoryName,
  categorySlug,
  history,
  modelError,
  onOpen,
  onToggleEnabled,
  revision,
}: {
  busy: boolean;
  /** Where a matching capture is filed, when the screen could resolve the name. */
  categoryName?: string | undefined;
  categorySlug?: string | undefined;
  history: readonly FilterRuleVersion[];
  /** The last failed model attempt for this rule, when there has been one. */
  modelError?: string | undefined;
  onOpen: () => void;
  onToggleEnabled: () => void;
  revision: FilterRuleVersion;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const prior = history.filter((entry) => entry.version !== revision.version);
  const sentence = filterRuleSentence(revision.plan);
  const outcome =
    categoryName === undefined ? "file it without a category" : `file it as ${categoryName}`;

  const tags: BentoRowTag[] = [
    categoryName === undefined
      ? { icon: "folder-outline", key: "category", label: "No category", tone: "neutral" }
      : {
          icon: "folder-outline",
          key: "category",
          label: categoryName,
          tone: categoryTone({ name: categoryName, slug: categorySlug ?? "" }),
        },
  ];
  if (!revision.enabled) {
    tags.push({
      icon: "pause-circle-outline",
      key: "paused",
      label: "Paused",
      tone: "neutral",
    });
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
        accessibilityHint="Opens the rule, its compiled plan, and a dry run"
        accessibilityLabel={`${revision.name}, version ${String(revision.version)}, ${
          revision.enabled ? "enabled" : "paused"
        }`}
        accessibilityRole="button"
        onPress={onOpen}
        style={({ pressed }) => [
          styles.body,
          {
            gap: spacing.sm,
            opacity: pressed ? interaction.pressedOpacity : 1,
            padding: spacing.md,
          },
        ]}
      >
        <View style={[styles.titleRow, { gap: spacing.sm }]}>
          <View style={{ flex: 1, gap: spacing.xxs, minWidth: 0 }}>
            <AppText style={{ color: bento.ink }} variant="title">
              {revision.name}
            </AppText>
            <View style={[styles.tagRow, { gap: spacing.xs }]}>
              {tags.map((tag) => (
                <BentoTag key={tag.key} tag={tag} />
              ))}
            </View>
          </View>
          <View
            // The switch owns its own gesture inside a pressable card, so it is announced and
            // toggled separately without opening the rule.
            style={[styles.switch, { minHeight: sizes.compactTouchTarget }]}
          >
            <Switch
              accessibilityLabel={revision.enabled ? "Enabled" : "Paused"}
              color={bento.blue}
              disabled={busy}
              onValueChange={onToggleEnabled}
              value={revision.enabled}
            />
          </View>
        </View>

        <AppText style={{ color: bento.ink }} variant="body">
          <AppText style={{ color: bento.muted }} variant="body">
            If{" "}
          </AppText>
          {sentence.condition}
          <AppText style={{ color: bento.muted }} variant="body">
            , then{" "}
          </AppText>
          {outcome}.
        </AppText>

        {sentence.semantic === undefined ? null : (
          <AppText numberOfLines={2} style={{ color: bento.muted }} variant="caption">
            {sentence.semantic}
          </AppText>
        )}

        {modelError === undefined ? null : (
          <View
            accessibilityLiveRegion="polite"
            style={{
              backgroundColor: bento.coral,
              borderRadius: radii.md,
              gap: spacing.xxs,
              paddingHorizontal: spacing.sm,
              paddingVertical: spacing.xs,
            }}
          >
            <AppText
              style={{ color: bento.coralInk, fontFamily: fontFamilies.bodyStrong }}
              variant="caption"
            >
              Model error
            </AppText>
            <AppText style={{ color: bento.coralInk }} variant="caption">
              {modelError}
            </AppText>
          </View>
        )}

        <View style={[styles.footer, { gap: spacing.sm }]}>
          <AppText style={{ color: bento.muted, flexShrink: 1 }} variant="caption">
            {prior.length === 0
              ? `v${String(revision.version)}`
              : `v${String(revision.version)} · ${String(prior.length)} earlier ${
                  prior.length === 1 ? "version" : "versions"
                } kept`}
          </AppText>
          <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { width: "100%" },
  card: { overflow: "hidden", width: "100%" },
  footer: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    width: "100%",
  },
  switch: { justifyContent: "center" },
  tagRow: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
  titleRow: { alignItems: "flex-start", flexDirection: "row", width: "100%" },
});
