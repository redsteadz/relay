import { ScrollView, StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { BentoSheet } from "@/features/inbox/components/bento/BentoSheet";
import { BentoSheetHeader } from "@/features/inbox/components/bento/BentoSheetHeader";
import { fontFamilies, useRelayTheme } from "@/theme";

export type WhatModelSeesMessage = {
  appLabel?: string | undefined;
  body?: string | undefined;
  sender?: string | undefined;
  subject?: string | undefined;
};

function ValueRow({ first, label, value }: { first: boolean; label: string; value: string }) {
  const theme = useRelayTheme();
  const { bento, borders, spacing } = theme.relay;
  return (
    <View
      style={[
        styles.row,
        {
          borderTopColor: bento.line,
          borderTopWidth: first ? 0 : borders.hairline,
          gap: spacing.md,
          paddingVertical: spacing.sm + spacing.xxs,
        },
      ]}
    >
      <AppText
        style={{
          color: bento.muted,
          fontFamily: fontFamilies.bodyStrong,
          width: spacing.xxxl + spacing.xl + spacing.xxs,
        }}
        variant="caption"
      >
        {label}
      </AppText>
      <AppText style={{ color: bento.ink, flex: 1 }} variant="label">
        {value}
      </AppText>
    </View>
  );
}

/** Every field and every message that tapping Try sends to the configured host. */
export function WhatModelSeesContent({
  host,
  messages,
  rule,
}: {
  host: string;
  messages?: readonly WhatModelSeesMessage[] | undefined;
  rule?: string | undefined;
}) {
  const theme = useRelayTheme();
  const { bento, borders, radii, spacing } = theme.relay;
  const card = {
    backgroundColor: bento.surface,
    borderColor: bento.line,
    borderRadius: radii.xl,
    borderWidth: borders.hairline,
  };
  return (
    <ScrollView contentContainerStyle={{ gap: spacing.sm, paddingBottom: spacing.sm }}>
      <View style={[card, { paddingHorizontal: spacing.md }]}>
        <ValueRow first label="Sent to" value={host} />
        {rule === undefined ? null : <ValueRow first={false} label="Rule" value={rule} />}
        {messages === undefined ? (
          <ValueRow first={false} label="Fields" value="Sender · Subject · Message" />
        ) : null}
        {messages !== undefined && messages.length === 0 ? (
          <ValueRow first={false} label="Messages" value="None" />
        ) : null}
      </View>
      {messages === undefined
        ? null
        : messages.map((message, index) => (
            <View
              key={`${String(index)}-${message.sender ?? ""}-${message.subject ?? ""}`}
              style={[card, { paddingHorizontal: spacing.md }]}
            >
              {messages.length === 1 ? null : (
                <AppText
                  style={{
                    color: bento.muted,
                    fontFamily: fontFamilies.bodyStrong,
                    paddingTop: spacing.sm,
                  }}
                  variant="caption"
                >
                  {message.appLabel ?? `Message ${String(index + 1)}`}
                </AppText>
              )}
              <ValueRow
                first={messages.length !== 1 && index === 0 && message.appLabel === undefined}
                label="Sender"
                value={message.sender ?? "None"}
              />
              <ValueRow first={false} label="Subject" value={message.subject ?? "None"} />
              <ValueRow first={false} label="Message" value={message.body ?? "None"} />
            </View>
          ))}
    </ScrollView>
  );
}

/** The privacy drawer opened from a rule or the model sheet. */
export function WhatModelSeesSheet({
  host,
  messages,
  onDismiss,
  rule,
  visible,
}: {
  host: string;
  messages?: readonly WhatModelSeesMessage[] | undefined;
  onDismiss: () => void;
  rule?: string | undefined;
  visible: boolean;
}) {
  const theme = useRelayTheme();
  const { spacing } = theme.relay;
  return (
    <BentoSheet accessibilityLabel="What the model sees" onDismiss={onDismiss} visible={visible}>
      <BentoSheetHeader onBack={onDismiss} title="What the model sees" />
      <View style={{ gap: spacing.sm, minHeight: 0 }}>
        <WhatModelSeesContent host={host} messages={messages} rule={rule} />
      </View>
    </BentoSheet>
  );
}

const styles = StyleSheet.create({
  row: { alignItems: "flex-start", flexDirection: "row" },
});
