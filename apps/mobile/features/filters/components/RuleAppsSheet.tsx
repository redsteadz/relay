import { useMemo, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, TextInput, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoAppIcon } from "@/features/inbox/components/bento/BentoAppIcon";
import { BentoSheet } from "@/features/inbox/components/bento/BentoSheet";
import { BentoSheetHeader } from "@/features/inbox/components/bento/BentoSheetHeader";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

import { ruleAppIdentity } from "../models/rulePresentation";

export type RuleAppChoice = {
  label: string;
  packageName: string;
};

type RuleAppsSheetProps = {
  apps: readonly RuleAppChoice[];
  disabled: readonly string[];
  error: boolean;
  icons: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
  loading: boolean;
  onDismiss: () => void;
  onRetry: () => void;
  onToggle: (packageName: string) => void;
  selected: readonly string[];
  visible: boolean;
};

/** The app picker bottom sheet: searchable two-column app tiles, multi-select. */
export function RuleAppsSheet({
  apps,
  disabled,
  error,
  icons,
  labels,
  loading,
  onDismiss,
  onRetry,
  onToggle,
  selected,
  visible,
}: RuleAppsSheetProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing, typography } = theme.relay;
  const scale = useBentoScale();
  const [query, setQuery] = useState("");
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const disabledSet = useMemo(() => new Set(disabled), [disabled]);
  const labelMap = useMemo(() => {
    const next = new Map(labels);
    for (const app of apps) next.set(app.packageName, app.label);
    for (const packageName of selected) {
      if (!next.has(packageName)) next.set(packageName, packageName);
    }
    return next;
  }, [apps, labels, selected]);
  const allApps = useMemo(() => {
    const known = new Set(apps.map((app) => app.packageName));
    const extras = selected
      .filter((packageName) => !known.has(packageName))
      .map((packageName) => ({ label: labelMap.get(packageName) ?? packageName, packageName }));
    return [...apps, ...extras];
  }, [apps, labelMap, selected]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return allApps;
    return allApps.filter((app) =>
      `${app.label} ${app.packageName}`.toLowerCase().includes(needle),
    );
  }, [allApps, query]);

  return (
    <BentoSheet accessibilityLabel="Apps" onDismiss={onDismiss} visible={visible}>
      <BentoSheetHeader onClose={onDismiss} title="Apps" />
      <View
        style={[
          styles.search,
          {
            backgroundColor: bento.surface,
            borderColor: bento.line,
            borderRadius: radii.pill,
            borderWidth: borders.hairline,
            gap: spacing.xs,
            height: sizes.touchTarget,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        <Icon color={bento.muted} size={scale(sizes.icon.sm)} source="magnify" />
        <TextInput
          accessibilityLabel="Search apps"
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setQuery}
          placeholder="Search apps"
          placeholderTextColor={bento.muted}
          style={[styles.input, { color: bento.ink, fontSize: typography.body.fontSize }]}
          value={query}
        />
      </View>
      {loading ? (
        <View style={[styles.center, { gap: spacing.sm, padding: spacing.xl }]}>
          <ActivityIndicator color={bento.muted} />
          <AppText style={{ color: bento.muted }} variant="caption">
            Loading apps…
          </AppText>
        </View>
      ) : error ? (
        <View style={[styles.center, { gap: spacing.sm, padding: spacing.xl }]}>
          <AppText style={{ color: bento.ink }} variant="label">
            Could not load apps
          </AppText>
          <Pressable accessibilityRole="button" onPress={onRetry}>
            <AppText style={{ color: bento.blue }} variant="label">
              Try again
            </AppText>
          </Pressable>
        </View>
      ) : filtered.length === 0 ? (
        <AppText
          style={{ color: bento.muted, paddingVertical: spacing.lg, textAlign: "center" }}
          variant="caption"
        >
          No apps found
        </AppText>
      ) : (
        <FlatList
          columnWrapperStyle={{ gap: spacing.sm }}
          contentContainerStyle={{ gap: spacing.sm, paddingBottom: spacing.sm }}
          data={filtered}
          keyboardShouldPersistTaps="handled"
          keyExtractor={(item) => item.packageName}
          numColumns={2}
          style={{ maxHeight: sizes.touchTarget * 8 }}
          renderItem={({ item }) => {
            const on = selectedSet.has(item.packageName);
            const off = disabledSet.has(item.packageName);
            return (
              <Pressable
                accessibilityLabel={`${item.label}${off ? ", off" : ""}`}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                onPress={() => onToggle(item.packageName)}
                style={({ pressed }) => [
                  styles.option,
                  {
                    backgroundColor: on ? bento.surfaceSoft : bento.surface,
                    borderColor: on ? bento.blue : bento.line,
                    borderRadius: radii.lg,
                    borderWidth: borders.hairline,
                    gap: spacing.xs,
                    minHeight: sizes.touchTarget + spacing.xs + spacing.xxs,
                    opacity: pressed ? interaction.pressedOpacity : 1,
                    paddingHorizontal: spacing.sm,
                    paddingVertical: spacing.xs + 2,
                  },
                ]}
              >
                <BentoAppIcon
                  compact
                  icons={icons}
                  identity={ruleAppIdentity(item.packageName, labelMap)}
                  size={scale(30)}
                />
                <View style={{ flex: 1, gap: spacing.xxs, minWidth: 0 }}>
                  <AppText
                    numberOfLines={2}
                    style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
                    variant="caption"
                  >
                    {labelMap.get(item.packageName) ?? item.label}
                  </AppText>
                  {off ? (
                    <View style={{ alignItems: "flex-start" }}>
                      <BentoTag
                        tag={{
                          icon: "bell-off-outline",
                          key: "off",
                          label: "Off",
                          tone: "butter",
                        }}
                      />
                    </View>
                  ) : null}
                </View>
                {on ? (
                  <View
                    style={[
                      styles.check,
                      {
                        backgroundColor: bento.blue,
                        borderRadius: radii.pill,
                        height: scale(sizes.icon.md),
                        width: scale(sizes.icon.md),
                      },
                    ]}
                  >
                    <Icon color={bento.blueInk} size={scale(12)} source="check" />
                  </View>
                ) : null}
              </Pressable>
            );
          }}
        />
      )}
      <Pressable
        accessibilityLabel="Done"
        accessibilityRole="button"
        onPress={onDismiss}
        style={({ pressed }) => [
          styles.done,
          {
            backgroundColor: bento.blue,
            borderRadius: radii.pill,
            minHeight: scale(sizes.touchTarget + spacing.xs),
            opacity: pressed ? interaction.pressedOpacity : 1,
            paddingHorizontal: spacing.lg,
          },
        ]}
      >
        <AppText style={{ color: bento.blueInk }} variant="label">
          Done
        </AppText>
      </Pressable>
    </BentoSheet>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center" },
  check: { alignItems: "center", justifyContent: "center" },
  done: { alignItems: "center", justifyContent: "center", width: "100%" },
  input: { flex: 1, fontWeight: "600", paddingVertical: 0 },
  option: { alignItems: "center", flex: 1, flexDirection: "row" },
  search: { alignItems: "center", flexDirection: "row" },
});
