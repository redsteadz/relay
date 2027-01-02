import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppText, RelayMark } from "@/components/ui";
import { BentoButton } from "@/features/inbox/components/bento/BentoButton";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { useRelayTheme } from "@/theme";

import { SignalIllustration } from "./SignalIllustration";

/**
 * The one screen before setup.
 *
 * It used to be three screens of prose. The picture carries what the prose was explaining, so a
 * single heading and one sentence are enough to say what Relay is before it asks for anything.
 */
export function WelcomeStep({ onStart }: { onStart: () => void }) {
  const theme = useRelayTheme();
  const { bento, layout, sizes, spacing } = theme.relay;
  const scale = useBentoScale();

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: bento.canvas }]}>
      <View
        style={[
          styles.frame,
          {
            gap: spacing.xl,
            maxWidth: sizes.readingWidth,
            padding: layout.compactGutter,
            paddingBottom: spacing.xl,
          },
        ]}
      >
        <RelayMark
          accentColor={bento.blue}
          inkColor={bento.ink}
          size={scale(sizes.icon.lg + spacing.md)}
        />

        <View style={styles.stage}>
          <SignalIllustration />
        </View>

        <View style={{ gap: spacing.md }}>
          <AppText accessibilityRole="header" style={{ color: bento.ink }} variant="hero">
            {"Many signals in.\nOne out."}
          </AppText>
          <AppText style={{ color: bento.muted }}>
            Relay sorts what your phone receives and keeps only what matters.
          </AppText>
        </View>

        <BentoButton fullWidth label="Get started" large onPress={onStart} />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  frame: { alignSelf: "center", flex: 1, width: "100%" },
  safeArea: { flex: 1 },
  stage: { flexGrow: 1, justifyContent: "center", width: "100%" },
});
