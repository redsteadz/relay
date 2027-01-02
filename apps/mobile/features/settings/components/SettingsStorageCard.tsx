import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { openStorageSettings } from "@/lib/storage-settings";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress, { type DeviceStorageStatus } from "@/modules/relay-device-ingress";
import { useRelayTheme } from "@/theme";

import { deleteAllLocalData } from "../api/deleteLocalData";
import {
  canConfirmDeleteAll,
  DELETE_ALL_PHRASE,
  formatStorageBytes,
  relayUsageLine,
} from "../models/settingsPresentation";
import { SettingsButton } from "./SettingsButton";
import { SettingsDialog } from "./SettingsDialog";

type SettingsStorageCardProps = {
  cleanupTenantId: string | undefined;
  tenantId: string | undefined;
};

/** Free space, Relay's own use of it, and the one control that removes everything on this phone. */
export function SettingsStorageCard({ cleanupTenantId, tenantId }: SettingsStorageCardProps) {
  const theme = useRelayTheme();
  const { bento, borders, interaction, radii, sizes, spacing, typography } = theme.relay;
  const scale = useBentoScale();
  const [status, setStatus] = useState<DeviceStorageStatus>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>();
  const [deleted, setDeleted] = useState(false);

  const loadStorage = useCallback(() => {
    let active = true;
    setFailed(false);
    void RelayDeviceIngress.getStorageStatus()
      .then((next) => {
        if (!active) return;
        setStatus(next);
        setLoading(false);
      })
      .catch((error: unknown) => {
        logMobileError("ui.settings_storage_status_failed", error, {
          code: "SETTINGS_STORAGE_STATUS_FAILED",
          integration: "relay-device-ingress",
          operation: "getStorageStatus",
        });
        if (!active) return;
        setFailed(true);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      const cleanup = loadStorage();
      return cleanup;
    }, [attempt, loadStorage]),
  );

  function retryStorage() {
    setLoading(true);
    setAttempt((value) => value + 1);
  }

  function openDelete() {
    setPhrase("");
    setDeleteError(undefined);
    setConfirming(true);
  }

  async function confirmDelete() {
    if (tenantId === undefined || deleting || !canConfirmDeleteAll(phrase)) return;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      await deleteAllLocalData({ cleanupTenantId, tenantId });
      setConfirming(false);
      setDeleted(true);
      setAttempt((value) => value + 1);
    } catch (error: unknown) {
      logMobileError("ui.settings_delete_all_failed", error, {
        code: "SETTINGS_DELETE_ALL_FAILED",
        integration: "relay-device-ingress",
        operation: "clearCaptureQueue",
      });
      setDeleteError("Could not delete everything. Try again.");
    } finally {
      setDeleting(false);
    }
  }

  const canDelete = tenantId !== undefined;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: bento.line,
          borderRadius: radii.xl,
          borderWidth: borders.hairline,
          padding: spacing.lg,
        },
      ]}
    >
      <Pressable
        accessibilityHint="Opens Android's storage settings for Relay"
        accessibilityLabel="Storage and data"
        accessibilityRole="button"
        onPress={openStorageSettings}
        style={({ pressed }) => [
          styles.head,
          {
            gap: spacing.sm,
            opacity: pressed ? interaction.pressedOpacity : 1,
          },
        ]}
      >
        <AppText style={{ color: bento.ink, flex: 1 }} variant="label">
          Storage &amp; data
        </AppText>
        <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
      </Pressable>

      {loading ? (
        <View
          accessibilityLiveRegion="polite"
          style={[styles.loading, { gap: spacing.sm, paddingVertical: spacing.md }]}
        >
          <ActivityIndicator color={bento.muted} size="small" />
          <AppText style={{ color: bento.muted }} variant="caption">
            Checking phone storage...
          </AppText>
        </View>
      ) : failed ? (
        <View style={[styles.error, { gap: spacing.sm, paddingVertical: spacing.md }]}>
          <AppText style={{ color: bento.ink }} variant="body">
            Couldn't read phone storage.
          </AppText>
          <SettingsButton label="Try again" onPress={retryStorage} tone="ghost" />
        </View>
      ) : status !== undefined ? (
        <>
          <View style={[styles.bigRow, { gap: spacing.xs, marginTop: spacing.sm }]}>
            <AppText style={{ color: bento.ink }} variant="display">
              {formatStorageBytes(status.freeBytes)}
            </AppText>
            <AppText style={{ color: bento.muted, paddingBottom: spacing.xs }} variant="label">
              free
            </AppText>
          </View>
          <AppText style={{ color: bento.muted, marginTop: spacing.xs }} variant="caption">
            {relayUsageLine(status.relayBytes)}
          </AppText>
          {status.lowSpace ? (
            <View
              style={[
                styles.warning,
                {
                  backgroundColor: bento.coral,
                  borderRadius: radii.lg,
                  gap: spacing.sm,
                  marginTop: spacing.sm,
                  padding: spacing.sm,
                },
              ]}
            >
              <Icon color={bento.coralInk} size={scale(sizes.icon.sm)} source="alert-outline" />
              <AppText style={{ color: bento.coralInk, flex: 1 }} variant="caption">
                Phone storage is low. Free up space so new messages can save.
              </AppText>
            </View>
          ) : null}
        </>
      ) : null}

      {deleted ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.success,
            {
              backgroundColor: bento.mint,
              borderRadius: radii.lg,
              gap: spacing.sm,
              marginTop: spacing.md,
              padding: spacing.sm,
            },
          ]}
        >
          <Icon color={bento.mintInk} size={scale(sizes.icon.sm)} source="check-circle-outline" />
          <AppText style={{ color: bento.mintInk, flex: 1 }} variant="caption">
            Deleted everything Relay saved on this phone. Your app choices were kept.
          </AppText>
        </View>
      ) : null}

      <View
        style={[
          styles.divider,
          {
            backgroundColor: bento.line,
            height: borders.hairline,
            marginVertical: spacing.md,
          },
        ]}
      />

      <Pressable
        accessibilityHint="Asks you to type DELETE before removing everything Relay saved on this phone"
        accessibilityLabel="Delete all data on this phone"
        accessibilityRole="button"
        accessibilityState={{ disabled: !canDelete }}
        disabled={!canDelete}
        onPress={openDelete}
        style={({ pressed }) => [
          styles.deleteRow,
          {
            gap: spacing.sm,
            minHeight: scale(sizes.touchTarget),
            opacity: pressed ? interaction.pressedOpacity : 1,
          },
        ]}
      >
        <View
          style={[
            styles.deleteTile,
            {
              backgroundColor: bento.surfaceSoft,
              borderRadius: radii.md,
              height: scale(sizes.tileCompact),
              width: scale(sizes.tileCompact),
            },
          ]}
        >
          <Icon color={bento.ink} size={scale(sizes.icon.sm)} source="trash-can-outline" />
        </View>
        <View style={styles.deleteText}>
          <AppText style={{ color: bento.ink }} variant="label">
            Delete all data on this phone
          </AppText>
          <AppText style={{ color: bento.muted }} variant="caption">
            Asks you to type DELETE first
          </AppText>
        </View>
        <Icon color={bento.muted} size={scale(sizes.icon.md)} source="chevron-right" />
      </Pressable>

      <SettingsDialog
        actions={
          <>
            <SettingsButton
              disabled={deleting}
              label="Cancel"
              onPress={() => setConfirming(false)}
              tone="ghost"
            />
            <SettingsButton
              disabled={!canConfirmDeleteAll(phrase)}
              label="Delete everything"
              loading={deleting}
              onPress={() => void confirmDelete()}
              tone="danger"
            />
          </>
        }
        dismissable={!deleting}
        onDismiss={() => setConfirming(false)}
        title="Delete all data on this phone?"
        visible={confirming}
      >
        <AppText style={{ color: bento.ink }} variant="body">
          This removes every message, category, rule, model setting, quiet authorization and SMS
          contact list Relay holds on this phone, across every profile. Your app choices stay, and
          new notifications keep being saved unless saving is paused. SMS capture stops until you
          choose contacts again. It cannot be undone.
        </AppText>
        <TextInput
          accessibilityLabel={`Type ${DELETE_ALL_PHRASE} to confirm`}
          autoCapitalize="characters"
          autoCorrect={false}
          editable={!deleting}
          onChangeText={setPhrase}
          placeholder={`Type ${DELETE_ALL_PHRASE} to confirm`}
          placeholderTextColor={bento.muted}
          style={[
            typography.body,
            {
              backgroundColor: bento.canvas,
              borderColor: bento.line,
              borderRadius: radii.lg,
              borderWidth: borders.hairline,
              color: bento.ink,
              minHeight: scale(sizes.touchTarget),
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
          value={phrase}
        />
        {deleteError === undefined ? null : (
          <AppText
            accessibilityLiveRegion="polite"
            style={{ color: bento.coralInk }}
            variant="caption"
          >
            {deleteError}
          </AppText>
        )}
      </SettingsDialog>
    </View>
  );
}

const styles = StyleSheet.create({
  bigRow: { alignItems: "baseline", flexDirection: "row", flexWrap: "wrap" },
  card: { width: "100%" },
  deleteRow: { alignItems: "center", flexDirection: "row" },
  deleteText: { flex: 1 },
  deleteTile: { alignItems: "center", justifyContent: "center" },
  divider: { width: "100%" },
  error: { alignItems: "flex-start" },
  head: { alignItems: "center", flexDirection: "row" },
  loading: { alignItems: "center", flexDirection: "row" },
  success: { alignItems: "center", flexDirection: "row" },
  warning: { alignItems: "flex-start", flexDirection: "row" },
});
