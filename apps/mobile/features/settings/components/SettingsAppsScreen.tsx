import { useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, TextInput, View } from "react-native";
import { Icon, Switch } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "@/components/ui";
import { useDeviceCaptureCapabilities } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { useSelectableNotificationApps } from "@/features/device-capture/hooks/useSelectableNotificationApps";
import { BentoAppIcon } from "@/features/inbox/components/bento/BentoAppIcon";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { BentoCenterState } from "@/features/inbox/components/bento/BentoCenterState";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useArchiveVisuals } from "@/features/inbox/hooks/useArchiveVisuals";
import { archiveAppIdentity } from "@/features/inbox/models/archiveInboxPresentation";
import {
  filterNotificationAppChoices,
  isValidNotificationDisabledPackages,
} from "@/lib/notification-capture";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress, { type SelectableNotificationApp } from "@/modules/relay-device-ingress";
import { fontFamilies, useRelayTheme } from "@/theme";

import {
  notificationAppChoices,
  notificationAppsCountLabel,
  setAppCaptureEnabled,
} from "../models/captureSettingsPresentation";
import { SettingsCard, SettingsDivider, SettingsNotice } from "./SettingsRows";

function AppsLoadingRows() {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const tile = scale(sizes.bentoTile + spacing.xxs);
  return (
    <View accessibilityLabel="Loading apps" accessibilityRole="progressbar">
      {[0, 1, 2, 3].map((index) => (
        <View
          key={index}
          style={{
            alignItems: "center",
            flexDirection: "row",
            gap: spacing.md,
            minHeight: scale(sizes.touchTarget + spacing.lg),
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
          }}
        >
          <View
            style={{
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.md,
              height: tile,
              width: tile,
            }}
          />
          <View
            style={{
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.xs,
              flex: 1,
              height: spacing.md,
              opacity: index === 3 ? 0.7 : 1,
            }}
          />
        </View>
      ))}
    </View>
  );
}

type AppToggleRowProps = {
  app: SelectableNotificationApp;
  busy: boolean;
  disabled: boolean;
  icons: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
  off: boolean;
  onToggle: (nextEnabled: boolean) => void;
};

function AppToggleRow({ app, busy, disabled, icons, labels, off, onToggle }: AppToggleRowProps) {
  const theme = useRelayTheme();
  const { bento, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const identity = archiveAppIdentity(
    {
      appLabel: app.label,
      applicationId: app.packageName,
      category: null,
      sourceKind: "notification",
    },
    labels,
    undefined,
  );
  return (
    <View
      style={[
        styles.row,
        {
          gap: spacing.md,
          minHeight: scale(sizes.touchTarget + spacing.lg),
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.sm,
        },
      ]}
    >
      <BentoAppIcon icons={icons} identity={identity} size={scale(sizes.bentoTile + spacing.xxs)} />
      <AppText
        numberOfLines={2}
        style={{ color: bento.ink, flex: 1, fontFamily: fontFamilies.bodyStrong, minWidth: 0 }}
        variant="label"
      >
        {app.label}
      </AppText>
      <View style={[styles.switchWrap, { minHeight: sizes.touchTarget }]}>
        <Switch
          accessibilityLabel={`${app.label} notifications`}
          color={bento.blue}
          disabled={disabled || busy}
          onValueChange={onToggle}
          value={!off}
        />
      </View>
    </View>
  );
}

/**
 * Apps, all on unless turned off.
 *
 * Every launchable app is listed with one switch that turns its notifications on or off. A change
 * saves the whole turned-off list immediately, preserving whether capture is paused, so the app
 * list and the Settings count agree as soon as the row settles. The full installed-app list stays
 * on this phone; nothing here uploads it.
 */
export function SettingsAppsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const capture = useDeviceCaptureCapabilities();
  const appList = useSelectableNotificationApps(true);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [appsRequested, setAppsRequested] = useState(false);

  useEffect(() => {
    if (appList.loading) setAppsRequested(true);
  }, [appList.loading]);

  const capabilities = capture.capabilities;
  const disabled = useMemo(
    () => capabilities?.notificationDisabledPackages ?? [],
    [capabilities?.notificationDisabledPackages],
  );
  const disabledSet = useMemo(() => new Set(disabled), [disabled]);
  const choices = useMemo(
    () => notificationAppChoices(appList.apps, disabled),
    [appList.apps, disabled],
  );
  const labels = useMemo(
    () => new Map(choices.map((app) => [app.packageName, app.label])),
    [choices],
  );
  const visuals = useArchiveVisuals(choices.map((app) => app.packageName));
  const filtered = useMemo(() => filterNotificationAppChoices(choices, query), [choices, query]);

  const appsLoading =
    appList.loading || (!appsRequested && appList.error === undefined && appList.apps.length === 0);
  const capabilitiesLoading = capabilities === undefined && capture.error === undefined;
  const loading = appsLoading || capabilitiesLoading;
  const loadFailed =
    (!loading && capabilities === undefined && capture.error !== undefined) ||
    appList.error !== undefined;
  const unsupported =
    !loading && !loadFailed && capabilities !== undefined && capabilities.platform !== "android";
  const countLabel = notificationAppsCountLabel(
    loading || unsupported ? undefined : choices.length,
    disabledSet.size,
    loadFailed,
  );
  const notice =
    saveError ??
    (!loading && capabilities !== undefined && capture.error !== undefined
      ? "Could not read capture settings."
      : undefined);

  function goBack() {
    if (router.canGoBack()) router.back();
    else router.replace("/settings");
  }

  function retry() {
    setSaveError(undefined);
    void capture.refresh();
    void appList.refresh();
  }

  async function toggleApp(packageName: string, nextEnabled: boolean) {
    if (saving !== undefined || capabilities === undefined) return;
    const tenantId = capture.mode.tenantId;
    if (tenantId === undefined) {
      setSaveError("Could not save which apps are turned off.");
      return;
    }
    const nextDisabled = setAppCaptureEnabled(disabled, packageName, nextEnabled);
    if (!isValidNotificationDisabledPackages(nextDisabled)) {
      setSaveError("Could not save which apps are turned off.");
      return;
    }
    setSaving(packageName);
    setSaveError(undefined);
    try {
      await RelayDeviceIngress.configureNotificationCapture(
        tenantId,
        nextDisabled,
        capabilities.notificationCapturePaused,
      );
      await capture.refresh();
    } catch (error: unknown) {
      logMobileError("ui.notification_app_toggle_failed", error, {
        code: "NOTIFICATION_APP_TOGGLE_FAILED",
        integration: "relay-device-ingress",
        operation: "configureNotificationCapture",
      });
      setSaveError("Could not save which apps are turned off.");
    } finally {
      setSaving(undefined);
    }
  }

  return (
    <View style={[styles.root, { backgroundColor: bento.canvas, paddingTop: insets.top }]}>
      <View
        style={{
          gap: spacing.sm,
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.sm,
        }}
      >
        <View style={[styles.headerRow, { gap: spacing.sm }]}>
          <Pressable
            accessibilityLabel="Back"
            accessibilityRole="button"
            onPress={goBack}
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
            <Icon color={bento.ink} size={scale(sizes.icon.md + 1)} source="chevron-left" />
          </Pressable>
          <View style={styles.headerText}>
            <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="display">
              Apps
            </AppText>
            <AppText style={{ color: bento.muted }} variant="caption">
              {countLabel}
            </AppText>
          </View>
        </View>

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
          <Icon color={bento.muted} size={scale(sizes.icon.sm + 2)} source="magnify" />
          <TextInput
            accessibilityLabel="Search apps"
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setQuery}
            placeholder="Search apps"
            placeholderTextColor={bento.muted}
            style={[
              styles.input,
              { color: bento.ink, fontSize: theme.relay.typography.body.fontSize },
            ]}
            value={query}
          />
        </View>
      </View>

      {notice === undefined ? null : (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <SettingsNotice message={notice} />
        </View>
      )}

      <View
        style={{
          flex: 1,
          paddingBottom: Math.max(spacing.xl, insets.bottom),
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.md,
        }}
      >
        {loading ? (
          <SettingsCard>
            <AppsLoadingRows />
          </SettingsCard>
        ) : loadFailed ? (
          <SettingsCard>
            <BentoCenterState
              actions={<BentoButton label="Try again" onPress={retry} tone="ghost" />}
              detail="Check your phone and try again."
              icon="alert-outline"
              title="Couldn't load apps"
              tone="coral"
            />
          </SettingsCard>
        ) : unsupported ? (
          <SettingsCard>
            <BentoCenterState
              detail="This device cannot capture notifications."
              icon="cellphone-off"
              title="Apps are unavailable"
              tone="neutral"
            />
          </SettingsCard>
        ) : filtered.length === 0 ? (
          <SettingsCard>
            <BentoCenterState
              detail={
                query.trim().length > 0
                  ? "Try a different name."
                  : "Relay could not find any launchable apps."
              }
              icon={query.trim().length > 0 ? "magnify" : "view-grid-outline"}
              title={query.trim().length > 0 ? "No apps found" : "No apps on this phone"}
              tone="neutral"
            />
          </SettingsCard>
        ) : (
          <FlatList
            contentContainerStyle={[
              styles.listCard,
              {
                backgroundColor: bento.surface,
                borderColor: bento.line,
                borderRadius: radii.xl,
                borderWidth: borders.hairline,
                paddingBottom: spacing.xs,
              },
            ]}
            data={filtered}
            ItemSeparatorComponent={SettingsDivider}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            keyExtractor={(item) => item.packageName}
            renderItem={({ item }) => (
              <AppToggleRow
                app={item}
                busy={saving === item.packageName}
                disabled={saving !== undefined || capabilities === undefined}
                icons={visuals.icons}
                labels={labels}
                off={disabledSet.has(item.packageName)}
                onToggle={(nextEnabled) => void toggleApp(item.packageName, nextEnabled)}
              />
            )}
            showsVerticalScrollIndicator={false}
            style={styles.fill}
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  headerRow: { alignItems: "center", flexDirection: "row" },
  headerText: { flex: 1, minWidth: 0 },
  input: { flex: 1, fontWeight: "600", paddingVertical: 0 },
  listCard: { overflow: "hidden", width: "100%" },
  root: { flex: 1 },
  row: { alignItems: "center", flexDirection: "row", width: "100%" },
  search: { alignItems: "center", flexDirection: "row" },
  square: { alignItems: "center", justifyContent: "center" },
  switchWrap: { justifyContent: "center" },
});
