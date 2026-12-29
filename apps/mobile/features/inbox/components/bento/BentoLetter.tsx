import { useRelayTheme } from "@/theme";

import { AppText } from "@/components/ui";

type BentoLetterProps = { color: string; letter: string; size: number };

/** First letter fallback on an app tile. The tile colour comes from the category or app. */
export function BentoLetter({ color, letter, size }: BentoLetterProps) {
  const theme = useRelayTheme();
  return (
    <AppText
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={{
        color,
        fontFamily: theme.relay.typography.label.fontFamily,
        fontSize: size,
        lineHeight: size,
      }}
    >
      {letter}
    </AppText>
  );
}
