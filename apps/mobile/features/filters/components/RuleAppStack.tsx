import { StyleSheet, View } from "react-native";

import { AppText } from "@/components/ui";
import { BentoAppIcon } from "@/features/inbox/components/bento/BentoAppIcon";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import { fontFamilies, useRelayTheme } from "@/theme";

import { ruleAppIdentity } from "../models/rulePresentation";

type RuleAppStackProps = {
  applicationIds: readonly string[];
  icons: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
  size?: number;
};

/** Up to three real app icons, overlapped, with the rest counted. */
export function RuleAppStack({ applicationIds, icons, labels, size }: RuleAppStackProps) {
  const theme = useRelayTheme();
  const { bento, elevation } = theme.relay;
  const scale = useBentoScale();
  const tile = scale(size ?? 30);
  const shown = applicationIds.slice(0, 3);
  const more = applicationIds.length - shown.length;
  if (shown.length === 0) return null;
  return (
    <View style={styles.row}>
      {shown.map((packageName, index) => (
        <View
          key={packageName}
          style={[
            styles.tile,
            {
              borderRadius: tile / 3,
              elevation: elevation.raised,
              height: tile,
              marginLeft: index === 0 ? 0 : -Math.round(tile * 0.28),
              width: tile,
            },
          ]}
        >
          <BentoAppIcon
            compact
            icons={icons}
            identity={ruleAppIdentity(packageName, labels)}
            size={tile}
          />
        </View>
      ))}
      {more > 0 ? (
        <AppText
          style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong, marginLeft: 5 }}
          variant="caption"
        >
          {`+${String(more)}`}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { alignItems: "center", flexDirection: "row", flexShrink: 0 },
  tile: {},
});
