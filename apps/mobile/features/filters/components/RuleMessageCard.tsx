import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoAppIcon } from "@/features/inbox/components/bento/BentoAppIcon";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { archiveAppIdentity } from "@/features/inbox/models/archiveInboxPresentation";
import { fontFamilies, useRelayTheme } from "@/theme";

import type { RulePreviewMessage } from "../api/ruleMessages";

type RuleMessageCardProps = {
  icons: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
  matched: boolean;
  message: RulePreviewMessage;
  smsPackage: string | undefined;
};

/** One recent archived message under the sentence, with a tick when Try matched it. */
export function RuleMessageCard({
  icons,
  labels,
  matched,
  message,
  smsPackage,
}: RuleMessageCardProps) {
  const theme = useRelayTheme();
  const { bento, borders, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const identity = archiveAppIdentity(
    {
      appLabel: message.appLabel,
      applicationId: message.applicationId,
      category: null,
      sourceKind: message.sourceKind,
    },
    labels,
    smsPackage,
  );
  const heading = message.sender ?? message.subject ?? message.title;
  const secondary =
    message.subject !== undefined && message.subject.length > 0 && message.subject !== heading
      ? message.subject
      : undefined;
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: bento.surface,
          borderColor: matched ? bento.mint : bento.line,
          borderRadius: radii.lg,
          borderWidth: borders.hairline,
          gap: spacing.sm,
          padding: spacing.sm + spacing.xxs,
        },
      ]}
    >
      <BentoAppIcon compact icons={icons} identity={identity} size={scale(30)} />
      <View style={[styles.copy, { gap: spacing.xxs }]}>
        <AppText
          style={{ color: bento.ink, fontFamily: fontFamilies.bodyStrong }}
          variant="caption"
        >
          {heading}
          {secondary === undefined ? null : (
            <AppText style={{ color: bento.muted }} variant="caption">
              {` · ${secondary}`}
            </AppText>
          )}
        </AppText>
        {message.body === undefined ? null : (
          <AppText numberOfLines={3} style={{ color: bento.muted }} variant="caption">
            {message.body}
          </AppText>
        )}
      </View>
      {matched ? (
        <View
          accessibilityLabel="Matches"
          style={[
            styles.check,
            {
              backgroundColor: bento.mint,
              borderRadius: radii.pill,
              height: scale(sizes.icon.lg),
              width: scale(sizes.icon.lg),
            },
          ]}
        >
          <Icon color={bento.mintInk} size={scale(sizes.icon.xs + 2)} source="check" />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignItems: "flex-start", flexDirection: "row" },
  check: { alignItems: "center", justifyContent: "center", marginLeft: "auto" },
  copy: { flex: 1, minWidth: 0 },
});
