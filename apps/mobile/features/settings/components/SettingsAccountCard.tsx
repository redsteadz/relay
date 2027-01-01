import { router } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { useAuth } from "@/lib/auth-context";
import { reportUnexpectedUiError } from "@/lib/observability";
import { useRelayTheme } from "@/theme";

import { SettingsButton } from "./SettingsButton";

/**
 * Account controls for hosted builds only.
 *
 * Local-only, demo and local development builds never show this card, so Settings asks for no
 * sign-in while sign-in and server code still exist for hosted builds.
 */
export function SettingsAccountCard() {
  const theme = useRelayTheme();
  const { bento, borders, radii, spacing } = theme.relay;
  const { session, signOut } = useAuth();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState(false);
  const signedIn = session !== null;

  async function endSession() {
    setSigningOut(true);
    setSignOutError(false);
    try {
      await signOut();
    } catch (error: unknown) {
      reportUnexpectedUiError(error, "ui.sign_out_failed", {
        code: "AUTH_SIGN_OUT_UI_FAILED",
        integration: "supabase-auth",
        operation: "signOut",
      });
      setSignOutError(true);
    } finally {
      setSigningOut(false);
    }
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
          gap: spacing.sm,
          padding: spacing.lg,
        },
      ]}
    >
      <AppText style={{ color: bento.ink }} variant="label">
        Account
      </AppText>
      <AppText style={{ color: bento.muted }} variant="caption">
        {signedIn
          ? "Signing out removes the refreshable session from secure device storage. Nothing on the server is deleted."
          : "Sign in to manage account-backed categories and privacy controls."}
      </AppText>
      {signedIn ? (
        <SettingsButton
          label={signingOut ? "Signing out..." : "Sign out"}
          loading={signingOut}
          onPress={() => void endSession()}
          tone="ghost"
        />
      ) : (
        <SettingsButton
          label="Sign in"
          onPress={() => router.push({ params: { reason: "settings" }, pathname: "/sign-in" })}
          tone="ghost"
        />
      )}
      {signOutError ? (
        <AppText style={{ color: bento.coralInk }} variant="caption">
          Could not clear the local session. Try again.
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { width: "100%" },
});
