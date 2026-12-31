import { Tabs, usePathname, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText, RelayIcon, type RelayIconName } from "@/components/ui";
import { localOnlyBuildEnabled, localOnlyOpensOnInbox } from "@/lib/development-access";
import { fontFamilies, useRelayTheme } from "@/theme";

/**
 * The five places a person can be.
 *
 * Relay's own icon set rather than the Material family, because the tab bar is the most-seen surface
 * in the app and the tray, the rule graph and the mark all belong to one hand.
 *
 * Selection is now stated with a filled pill behind the glyph as well as with the accent. Colour
 * alone was legible in isolation and not in use: at a glance down a dark bar, one orange line
 * drawing among five grey ones is a weaker signal than one lit shape, and it was the only thing
 * saying which of five screens a person was on.
 */
const symbols: Record<string, RelayIconName> = {
  automations: "rules",
  connections: "sources",
  inbox: "inbox",
  index: "activity",
  settings: "settings",
};

const titles: Record<string, string> = {
  automations: "Rules",
  connections: "Sources",
  inbox: "Inbox",
  index: "Today",
  settings: "Settings",
};

export default function TabsLayout() {
  const theme = useRelayTheme();
  const router = useRouter();
  const pathname = usePathname();
  const launchChecked = useRef(false);
  const { bento, radii, sizes, spacing } = theme.relay;
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (launchChecked.current) return;
    launchChecked.current = true;
    if (localOnlyOpensOnInbox(localOnlyBuildEnabled(), pathname)) router.replace("/inbox");
  }, [pathname, router]);

  return (
    <Tabs
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarActiveTintColor: bento.ink,
        tabBarInactiveTintColor: bento.muted,
        tabBarLabel: ({ color, focused }) => (
          <AppText
            style={{
              color,
              fontFamily: focused ? fontFamilies.bodyStrong : fontFamilies.bodyMedium,
              textAlign: "center",
            }}
            variant="caption"
          >
            {titles[route.name] ?? ""}
          </AppText>
        ),
        tabBarStyle: {
          backgroundColor: bento.canvas,
          borderTopColor: bento.line,
          borderTopWidth: theme.relay.borders.hairline,
          elevation: theme.relay.elevation.flat,
          height: sizes.navigationBar + insets.bottom,
          paddingBottom: Math.max(spacing.sm, insets.bottom),
          paddingTop: spacing.sm,
        },
        tabBarIcon: ({ focused }) => (
          <View
            style={[
              styles.indicator,
              {
                backgroundColor: focused ? bento.blue : "transparent",
                borderRadius: radii.md,
                paddingHorizontal: spacing.sm,
                paddingVertical: spacing.xxs,
              },
            ]}
          >
            <RelayIcon
              color={focused ? bento.blueInk : bento.muted}
              name={symbols[route.name] ?? "inbox"}
              size={sizes.icon.lg}
            />
          </View>
        ),
      })}
    >
      <Tabs.Screen name="index" options={{ title: "Today" }} />
      <Tabs.Screen name="inbox" options={{ title: "Inbox" }} />
      <Tabs.Screen name="automations" options={{ title: "Rules" }} />
      <Tabs.Screen name="connections" options={{ title: "Sources" }} />
      <Tabs.Screen name="settings" options={{ title: "Settings" }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  indicator: { alignItems: "center", justifyContent: "center" },
});
