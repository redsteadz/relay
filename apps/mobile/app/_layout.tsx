import "react-native-gesture-handler";

import { Inter_400Regular } from "@expo-google-fonts/inter/400Regular";
import { Inter_500Medium } from "@expo-google-fonts/inter/500Medium";
import { Inter_700Bold } from "@expo-google-fonts/inter/700Bold";
import { JetBrainsMono_500Medium } from "@expo-google-fonts/jetbrains-mono/500Medium";
import { JetBrainsMono_600SemiBold } from "@expo-google-fonts/jetbrains-mono/600SemiBold";
import { SpaceGrotesk_600SemiBold } from "@expo-google-fonts/space-grotesk/600SemiBold";
import { SpaceGrotesk_700Bold } from "@expo-google-fonts/space-grotesk/700Bold";
import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import Constants from "expo-constants";
import { useFonts } from "expo-font";
import { Stack } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { AppState, Platform, StyleSheet } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { ActionRow, AppButton, FeedbackState, LoadingState } from "@/components/ui";
import { resolvePendingSilencesForTenant } from "@/features/silence/api/silenceResolution";
import { publishSilenceOnForeground } from "@/features/silence/api/silenceSnapshot";
import { SubscriptionProvider } from "@/features/subscription/context/subscription-context";
import { importAccountToLocalIfNeeded } from "@/lib/account-import";
import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { restoreBackgroundSyncRegistration } from "@/lib/background-capture-sync";
import {
  canEnterApp,
  canEnterSignIn,
  localDevelopmentAccessEnabled,
  localDiagnosticsDisabled,
  localOnlyBuildEnabled,
  notificationCaptureMode,
} from "@/lib/development-access";
import { syncDeviceCaptures, syncLocalDeviceCaptures } from "@/lib/device-capture-sync";
import { deriveArchivedCaptures } from "@/lib/device-derivation";
import { runLocalFilingPass } from "@/lib/local-filing";
import { openLocalStoreForLaunch } from "@/lib/local-store";
import { openStorageSettings } from "@/lib/storage-settings";
import { OnboardingProvider, useOnboarding } from "@/lib/onboarding-context";
import { logMobileError, runInBackground } from "@/lib/observability";
import RelayDeviceIngress, { isStorageFullError } from "@/modules/relay-device-ingress";
import { RelayThemeProvider, useRelayTheme } from "@/theme";

runInBackground(SplashScreen.preventAutoHideAsync(), "ui.splash_prevent_auto_hide_failed", {
  code: "SPLASH_PREVENT_AUTO_HIDE_FAILED",
  integration: "expo-splash-screen",
  operation: "preventAutoHideAsync",
});

function AuthenticatedStack() {
  const { initialized, session } = useAuth();
  const queryClient = useQueryClient();
  const onboarding = useOnboarding();
  const localDevelopmentAccess = localDevelopmentAccessEnabled(
    __DEV__,
    Constants.expoConfig?.extra?.relayBuildVariant,
    localDiagnosticsDisabled(),
    localOnlyBuildEnabled(),
  );
  const captureMode = notificationCaptureMode(
    session?.user.id,
    localDevelopmentAccess,
    Platform.OS,
  );
  const localCaptureTenantId = captureMode.developmentLocal ? captureMode.tenantId : undefined;
  const [preparedStateKey, setPreparedStateKey] = useState<string>();
  const [preparationFailure, setPreparationFailure] = useState<
    "storage-full" | "other" | undefined
  >();
  const [preparationAttempt, setPreparationAttempt] = useState(0);
  const preparationGenerationRef = useRef(0);
  const previousUserIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const userId = session?.user.id;
    if (previousUserIdRef.current !== userId) {
      queryClient.removeQueries({
        predicate: (query) => query.queryKey[0] === "categories" || query.queryKey[0] === "privacy",
      });
      previousUserIdRef.current = userId;
    }
  }, [queryClient, session?.user.id]);

  useEffect(() => {
    if (!initialized) return;
    let active = true;
    const generation = Math.max(Date.now(), preparationGenerationRef.current + 1);
    preparationGenerationRef.current = generation;
    setPreparedStateKey(undefined);
    setPreparationFailure(undefined);
    void (async () => {
      await RelayDeviceIngress.prepareNotificationCaptureState(
        captureMode.tenantId,
        captureMode.cleanupTenantId,
        generation,
      );
      // Runs the local-store v3 migration once at launch, before the app shell appears, so derived
      // rows are linked to the archive even when no session is present. A failure is logged and the
      // app still opens because the permanent archive is in its own database.
      await openLocalStoreForLaunch(captureMode.tenantId);
      if (active) setPreparedStateKey(captureMode.stateKey);
    })().catch((error: unknown) => {
      logMobileError("background.capture_state_preparation_failed", error, {
        code: "CAPTURE_STATE_PREPARATION_FAILED",
        integration: "relay-device-ingress",
        operation: "prepareNotificationCaptureState",
      });
      if (active) {
        setPreparationFailure(isStorageFullError(error) ? "storage-full" : "other");
      }
    });
    return () => {
      active = false;
    };
  }, [
    captureMode.cleanupTenantId,
    captureMode.stateKey,
    captureMode.tenantId,
    initialized,
    preparationAttempt,
  ]);

  // `seen` is undefined only while the local read is in flight. Holding the existing splash for it
  // is what stops a returning user seeing one frame of the introduction.
  if (!initialized || onboarding.seen === undefined || preparedStateKey !== captureMode.stateKey) {
    if (preparationFailure === "storage-full") {
      return (
        <FeedbackState
          action={
            <ActionRow>
              <AppButton
                label="Try again"
                onPress={() => setPreparationAttempt((attempt) => attempt + 1)}
                tone="primary"
              />
              <AppButton label="Storage settings" onPress={openStorageSettings} tone="secondary" />
            </ActionRow>
          }
          detail="Free up space to finish setting up Relay. Messages already saved are safe."
          kind="error"
          title="Phone storage is full"
        />
      );
    }
    if (preparationFailure !== "other") {
      return (
        <LoadingState
          label={initialized ? "Preparing secure device capture..." : "Restoring secure session..."}
        />
      );
    }
    return (
      <FeedbackState
        detail="Restart Relay to retry the encrypted device boundary."
        kind="error"
        title="Could not prepare secure device capture"
      />
    );
  }

  const appAccessAllowed = canEnterApp(session !== null, localDevelopmentAccess);
  // The introduction runs before sign-in: it explains what Relay would capture, which is what a
  // person needs in order to decide whether to create an account at all.
  const introduced = onboarding.seen === true;

  return (
    <>
      <DeviceCaptureSync localCaptureTenantId={localCaptureTenantId} />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Protected guard={!introduced}>
          <Stack.Screen name="onboarding" />
        </Stack.Protected>
        <Stack.Protected guard={introduced && appAccessAllowed}>
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="inbox/[id]" />
          <Stack.Screen name="inbox/hidden" />
          <Stack.Screen name="inbox/apps" />
          <Stack.Screen name="inbox/app/[applicationId]" />
          <Stack.Screen name="inbox/category/[slug]" />
          <Stack.Screen name="rules/editor" />
          <Stack.Screen name="settings/apps" />
          <Stack.Screen name="sources" />
          <Stack.Screen name="categories" />
          <Stack.Screen name="categories/edit" />
          <Stack.Screen name="categories/archived" />
          <Stack.Screen name="activity" />
          <Stack.Screen name="demo" />
          <Stack.Screen name="disclosures" />
          <Stack.Screen name="your-data" />
          <Stack.Screen name="quiet" />
        </Stack.Protected>
        <Stack.Protected guard={introduced && canEnterSignIn(session !== null)}>
          <Stack.Screen name="sign-in" />
        </Stack.Protected>
        <Stack.Protected guard={session === null}>
          <Stack.Screen name="auth/callback" />
        </Stack.Protected>
      </Stack>
    </>
  );
}

/**
 * The device work that belongs to no screen.
 *
 * Deliberately mounted here rather than in a feature hook. Both passes below are about what the
 * phone holds, not about what is on screen, and the quiet pass in particular must not be reachable
 * from the inbox: `features/inbox/models/dismissalBoundary.test.ts` asserts structurally that no
 * inbox surface can reach the capability that acts on a notification, and putting this in `useInbox`
 * would have been one edit away from a swipe cancelling a notification.
 */
/**
 * How long a capture waits for its neighbours before a sync pass runs.
 *
 * Notifications arrive in bursts and one pass delivers everything queued, so this is the difference
 * between one upload and ten. Short enough that a reader watching the inbox sees the row appear
 * rather than wait for it.
 */
const CAPTURE_SYNC_COALESCE_MS = 1_200;

function DeviceCaptureSync({ localCaptureTenantId }: { localCaptureTenantId: string | undefined }) {
  const { client, session } = useAuth();

  useEffect(() => {
    const tenantId = session?.user.id;
    const sync = () => {
      if (session === null) {
        // Reading and deriving do not need an account: the archive spans every profile on the
        // phone. In local mode, also check the SMS inbox for messages that arrived while Relay
        // was stopped. The signed-in path below derives inside syncDeviceCaptures before uploading.
        const localMode = localCaptureTenantId !== undefined;
        runInBackground(
          (localMode ? syncLocalDeviceCaptures(localCaptureTenantId) : deriveArchivedCaptures())
            .finally(() => runLocalFilingPass())
            .finally(() => notifyArchiveChanged("newer")),
          localMode
            ? "background.local_device_capture_sync_failed"
            : "background.capture_derivation_failed",
          localMode
            ? {
                code: "LOCAL_DEVICE_CAPTURE_SYNC_FAILED",
                integration: "relay-device-ingress",
                operation: "syncLocalDeviceCaptures",
              }
            : {
                code: "CAPTURE_DERIVATION_FAILED",
                integration: "relay-device-ingress",
                operation: "deriveArchivedCaptures",
              },
        );
        return;
      }
      runInBackground(
        syncDeviceCaptures(session)
          .finally(() => runLocalFilingPass())
          .finally(() => notifyArchiveChanged("newer")),
        "background.device_capture_sync_failed",
        {
          code: "DEVICE_CAPTURE_SYNC_FAILED",
          integration: "relay-device-ingress",
          operation: "syncDeviceCaptures",
        },
      );
      // One-time copy of the signed-in account's categories, rules and current filing onto the
      // phone. Runs alongside capture sync so an offline or slow account never delays opening the
      // inbox; a failed attempt leaves no marker and retries on the next foreground.
      if (client !== undefined && tenantId !== undefined) {
        runInBackground(
          importAccountToLocalIfNeeded(client, tenantId),
          "sync.account_import_failed",
          {
            code: "ACCOUNT_IMPORT_FAILED",
            integration: "supabase-postgrest",
            operation: "importAccountToLocalIfNeeded",
          },
        );
      }
      // Finishes the quiet decisions the notification listener could not make. The listener runs in
      // a system-bound process with no session and cannot reach a model, so a rule carrying a
      // semantic clause records a candidate and leaves the notification alone; this pass and the
      // background delivery task are the only two that come back for it (ADR-0019).
      //
      // Separate from filing, because a candidate exists whether or not anything needs filing, and
      // a pass that only ran alongside a classification write would leave notifications waiting.
      if (client !== undefined && tenantId !== undefined) {
        runInBackground(
          resolvePendingSilencesForTenant(client, tenantId).finally(() =>
            notifyArchiveChanged("all"),
          ),
          "silence.resolution_pass_failed",
          {
            code: "SILENCE_RESOLUTION_PASS_FAILED",
            integration: "relay-device-ingress",
            operation: "resolvePendingSilencesForTenant",
          },
        );
      }
    };
    sync();

    /*
      A capture arriving is the signal; a timer was only ever standing in for it. The listener
      enqueues the moment Android posts, so with the app open the runtime that can deliver it is
      already running -- waiting for the next resume or the fifteen-minute task was latency with no
      cause behind it.

      Coalesced, because notifications arrive in bursts and one sync pass delivers everything queued.
      The delay is what turns ten arrivals into one upload rather than ten.
    */
    let pending: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = RelayDeviceIngress.addCaptureListener(() => {
      if (pending !== undefined) clearTimeout(pending);
      pending = setTimeout(() => {
        pending = undefined;
        sync();
      }, CAPTURE_SYNC_COALESCE_MS);
    });
    // The scheduled work and the stored preference can fall out of step -- a reinstall, a restore to
    // a new device, or a system that dropped the job -- so the choice a person last made is
    // re-applied on launch rather than assumed to still be in force.
    runInBackground(
      restoreBackgroundSyncRegistration(),
      "background.capture_sync_registration_failed",
      {
        code: "BACKGROUND_CAPTURE_SYNC_REGISTRATION_FAILED",
        integration: "relay-device-ingress",
        operation: "restoreBackgroundSyncRegistration",
      },
    );
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") sync();
    });
    // The listener acts on its own copy of the quiet rules. Refreshing it here, rather than only
    // from Quiet, is what stops a rule paused on another device without anyone opening that screen.
    // Not on each capture: a burst of notifications says nothing about whether the rules changed.
    const stopQuietSync =
      client === undefined || tenantId === undefined
        ? undefined
        : publishSilenceOnForeground(client, tenantId);
    return () => {
      subscription.remove();
      unsubscribe();
      stopQuietSync?.();
      if (pending !== undefined) clearTimeout(pending);
    };
  }, [client, localCaptureTenantId, session]);

  return null;
}

function ThemedRoot() {
  const theme = useRelayTheme();
  return (
    <AuthProvider>
      <StatusBar style={theme.dark ? "light" : "dark"} />
      <OnboardingProvider>
        <AuthenticatedStack />
      </OnboardingProvider>
    </AuthProvider>
  );
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({
    ...MaterialCommunityIcons.font,
    Inter_400Regular,
    Inter_500Medium,
    Inter_700Bold,
    JetBrainsMono_500Medium,
    JetBrainsMono_600SemiBold,
    SpaceGrotesk_600SemiBold,
    SpaceGrotesk_700Bold,
  });
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: 1, staleTime: 30_000 },
          mutations: { retry: false },
        },
      }),
  );

  useEffect(() => {
    if (fontsLoaded || fontError !== null) {
      runInBackground(SplashScreen.hideAsync(), "ui.splash_hide_failed", {
        code: "SPLASH_HIDE_FAILED",
        integration: "expo-splash-screen",
        operation: "hideAsync",
      });
    }
  }, [fontError, fontsLoaded]);

  if (!fontsLoaded && fontError === null) return null;

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <RelayThemeProvider>
          <QueryClientProvider client={queryClient}>
            <SubscriptionProvider>
              <ThemedRoot />
            </SubscriptionProvider>
          </QueryClientProvider>
        </RelayThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
