import type { PrivacyDisclosure } from "@relay/contracts";
import { router } from "expo-router";
import { FlatList, RefreshControl, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ReceiptScreen } from "@/components/ReceiptScreen";
import {
  ActionRow,
  AppButton,
  AppText,
  EmptyState,
  FeedbackState,
  LoadingState,
  StatusMessage,
} from "@/components/ui";
import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { DeviceDisclosureCard } from "@/features/privacy/components/DeviceDisclosureCard";
import { DisclosureCard } from "@/features/privacy/components/DisclosureCard";
import { useDeviceDisclosures } from "@/features/privacy/hooks/useDeviceDisclosures";
import { useDisclosureHistory } from "@/features/privacy/hooks/usePrivacySettings";
import type { DeviceDisclosureView } from "@/features/privacy/models/deviceDisclosurePresentation";
import { privacyErrorMessage } from "@/features/privacy/models/privacyPresentation";
import { useAuth } from "@/lib/auth-context";
import { localStoreSupported } from "@/lib/local-store";
import { useRelayTheme } from "@/theme";

export default function DisclosuresScreen() {
  const theme = useRelayTheme();
  const insets = useSafeAreaInsets();
  const { session } = useAuth();
  const mode = useDeviceCaptureMode();
  const disclosures = useDisclosureHistory(session?.user.id, session?.access_token);
  // Without an account, the device's own history is the only one there is. Hosted builds signed out
  // still have no local tenant, so they keep the sign-in state rather than pretending it is empty.
  const deviceHistory =
    session?.access_token === undefined && mode.tenantId !== undefined && localStoreSupported();
  const device = useDeviceDisclosures(deviceHistory ? mode.tenantId : undefined);

  const rows: (DeviceDisclosureView | PrivacyDisclosure)[] = deviceHistory
    ? device.rows
    : (disclosures.data ?? []);
  const loading = deviceHistory ? device.loading : disclosures.isPending;
  const refreshing = deviceHistory ? device.refreshing : disclosures.isRefetching;
  const error = deviceHistory ? device.error : disclosures.error !== null;

  return (
    <ReceiptScreen onBack={() => router.back()} scroll={false} title="Disclosure history">
      <FlatList
        ListEmptyComponent={
          session === null && !deviceHistory ? (
            <FeedbackState
              detail="An authenticated Relay session is required to inspect disclosure history."
              kind="permission"
              title="Sign in required"
            />
          ) : loading ? (
            <LoadingState label="Checking disclosure history..." />
          ) : (
            <EmptyState
              detail={
                deviceHistory
                  ? "When a rule on this phone asks your model, the field names, endpoint and result appear here."
                  : "When Relay sends allowlisted fields to an AI provider, the metadata appears here."
              }
              title="No AI disclosures"
            />
          )
        }
        ListHeaderComponent={
          <View style={{ gap: theme.relay.spacing.lg, marginBottom: theme.relay.spacing.sm }}>
            <AppText tone="muted" variant="caption">
              {deviceHistory
                ? "What rules on this phone sent to your model, and what came back. Field names and the endpoint only; prompts and source content are never stored here."
                : "Which field names were disclosed, to which model, and why. Raw prompts and source content are never shown or retained here."}
            </AppText>
            {error ? (
              <View style={{ gap: theme.relay.spacing.sm }}>
                <StatusMessage tone="error">
                  {deviceHistory
                    ? "Could not read disclosure history from this phone. Try again."
                    : privacyErrorMessage(disclosures.error)}
                </StatusMessage>
                <ActionRow>
                  <AppButton
                    label="Retry disclosure history"
                    onPress={() => {
                      if (deviceHistory) void device.refresh();
                      else void disclosures.refetch();
                    }}
                    tone="secondary"
                  />
                </ActionRow>
              </View>
            ) : null}
          </View>
        }
        contentContainerStyle={{
          gap: theme.relay.spacing.md,
          paddingBottom: theme.relay.layout.screenBottom + insets.bottom,
        }}
        data={rows}
        keyExtractor={(item) => item.id}
        showsVerticalScrollIndicator={false}
        style={{
          alignSelf: "center",
          maxWidth: theme.relay.sizes.contentMaxWidth,
          width: "100%",
        }}
        refreshControl={
          <RefreshControl
            onRefresh={() => {
              if (deviceHistory) void device.refresh();
              else void disclosures.refetch();
            }}
            refreshing={refreshing}
            tintColor={theme.relay.colors.accent}
          />
        }
        renderItem={({ item }) =>
          deviceHistory ? (
            <DeviceDisclosureCard disclosure={item as DeviceDisclosureView} />
          ) : (
            <DisclosureCard disclosure={item as PrivacyDisclosure} />
          )
        }
      />
    </ReceiptScreen>
  );
}
