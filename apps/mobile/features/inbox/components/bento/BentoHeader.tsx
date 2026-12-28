import { Pressable, StyleSheet, View } from "react-native";
import { Icon, Menu, TextInput } from "react-native-paper";

import { AppText } from "@/components/ui";
import { fontFamilies, useRelayTheme } from "@/theme";

import { useBentoScale } from "./bentoScale";

type BentoHeaderProps = {
  filterCount: number;
  menuOpen: boolean;
  onChangeSearch: (value: string) => void;
  onDismissMenu: () => void;
  onOpenApplications: () => void;
  onOpenDemo?: (() => void) | undefined;
  onOpenFilter: () => void;
  onOpenRemoved: () => void;
  onToggleMenu: () => void;
  onToggleSearch: () => void;
  searchValue: string;
  searching: boolean;
};

function HeaderSquareButton({
  icon,
  label,
  onPress,
}: {
  icon: string;
  label: string;
  onPress: () => void;
}) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes } = theme.relay;
  const scale = useBentoScale();
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.square,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.lg,
          borderWidth: borders.hairline,
          height: sizes.touchTarget,
          opacity: pressed ? interaction.pressedOpacity : 1,
          width: sizes.touchTarget,
        },
      ]}
    >
      <Icon color={bento.ink} size={scale(sizes.icon.md)} source={icon} />
    </Pressable>
  );
}

function FilterButton({ count, onPress }: { count: number; onPress: () => void }) {
  const theme = useRelayTheme();
  const { bento, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  return (
    <Pressable
      accessibilityLabel={count > 0 ? `Filter, ${String(count)} active` : "Filter"}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.filter,
        {
          backgroundColor: bento.blue,
          borderRadius: radii.pill,
          gap: spacing.xs,
          minHeight: sizes.touchTarget,
          opacity: pressed ? interaction.pressedOpacity : 1,
          paddingHorizontal: spacing.md,
        },
      ]}
    >
      <Icon color={bento.blueInk} size={scale(sizes.icon.sm)} source="filter-variant" />
      <AppText
        style={{ color: bento.blueInk, fontFamily: fontFamilies.bodyStrong }}
        variant="caption"
      >
        Filter
      </AppText>
      {count > 0 ? (
        <View
          style={{
            alignItems: "center",
            backgroundColor: bento.blueInk,
            borderRadius: radii.pill,
            justifyContent: "center",
            minWidth: scale(sizes.icon.sm + spacing.xxs),
            height: scale(sizes.icon.sm + spacing.xxs),
            paddingHorizontal: scale(spacing.xxs),
          }}
        >
          <AppText
            style={{ color: bento.blue, fontFamily: fontFamilies.bodyStrong }}
            variant="caption"
          >
            {String(count)}
          </AppText>
        </View>
      ) : null}
    </Pressable>
  );
}

/** Inbox title, Filter beside search and the menu, plus the search field when it is open. */
export function BentoHeader({
  filterCount,
  menuOpen,
  onChangeSearch,
  onDismissMenu,
  onOpenApplications,
  onOpenDemo,
  onOpenFilter,
  onOpenRemoved,
  onToggleMenu,
  onToggleSearch,
  searchValue,
  searching,
}: BentoHeaderProps) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing, typography } = theme.relay;
  return (
    <View
      style={[
        styles.wrap,
        { gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
      ]}
    >
      <View style={[styles.top, { gap: spacing.sm }]}>
        <AppText
          accessibilityRole="header"
          style={{ color: bento.ink, flexShrink: 1 }}
          variant="display"
        >
          Inbox
        </AppText>
        <View style={[styles.actions, { gap: spacing.xs }]}>
          <FilterButton count={filterCount} onPress={onOpenFilter} />
          <HeaderSquareButton
            icon={searching ? "close" : "magnify"}
            label={searching ? "Close search" : "Search the inbox"}
            onPress={onToggleSearch}
          />
          <Menu
            anchor={
              <HeaderSquareButton
                icon="dots-horizontal"
                label="Inbox menu"
                onPress={onToggleMenu}
              />
            }
            anchorPosition="bottom"
            contentStyle={{
              backgroundColor: bento.surface,
              borderColor: bento.line,
              borderRadius: radii.lg,
            }}
            onDismiss={onDismissMenu}
            visible={menuOpen}
          >
            <Menu.Item
              onPress={() => {
                onDismissMenu();
                onOpenRemoved();
              }}
              title="Removed"
              titleStyle={{ ...typography.label, color: bento.ink }}
            />
            <Menu.Item
              onPress={() => {
                onDismissMenu();
                onOpenApplications();
              }}
              title="Applications"
              titleStyle={{ ...typography.label, color: bento.ink }}
            />
            {onOpenDemo === undefined ? null : (
              <Menu.Item
                onPress={() => {
                  onDismissMenu();
                  onOpenDemo();
                }}
                title="Demo studio"
                titleStyle={{ ...typography.label, color: bento.ink }}
              />
            )}
          </Menu>
        </View>
      </View>
      {searching ? (
        <TextInput
          accessibilityLabel="Search messages"
          activeOutlineColor={bento.blue}
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
          contentStyle={{ ...typography.body, color: bento.ink }}
          left={<TextInput.Icon color={bento.muted} icon="magnify" size={sizes.icon.md} />}
          mode="outlined"
          onChangeText={onChangeSearch}
          outlineColor={bento.line}
          outlineStyle={{ borderRadius: radii.pill }}
          placeholder="Search messages"
          placeholderTextColor={bento.muted}
          selectionColor={bento.blue}
          style={{ backgroundColor: bento.surface, minHeight: sizes.touchTarget }}
          textColor={bento.ink}
          value={searchValue}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { alignItems: "center", flexDirection: "row", flexShrink: 0 },
  filter: { alignItems: "center", flexDirection: "row", justifyContent: "center" },
  square: { alignItems: "center", justifyContent: "center" },
  top: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
  },
  wrap: { width: "100%" },
});
