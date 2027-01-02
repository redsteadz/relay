import type { ExpoConfig } from "expo/config";
import { AndroidConfig, withAndroidManifest, type ConfigPlugin } from "expo/config-plugins";

import buildConstants from "./config/build.constants.json";
import palette from "./theme/palette.json";

const { app, backgroundRun, buildVariants, sms } = buildConstants;
type AndroidComponent = { $: { "android:name": string }; [key: string]: unknown };

function withoutComponent(
  components: AndroidComponent[] | undefined,
  componentName: string,
): AndroidComponent[] {
  return (components ?? []).filter((component) => component.$["android:name"] !== componentName);
}

const withRelaySms: ConfigPlugin<{ enabled: boolean }> = (config, { enabled }) =>
  withAndroidManifest(config, (manifestConfig) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifestConfig.modResults);
    application.receiver = withoutComponent(application.receiver, sms.receiverClass);
    application.service = withoutComponent(application.service, sms.syncServiceClass);

    if (enabled) {
      application.receiver.push({
        $: {
          "android:enabled": "true",
          "android:exported": "true",
          "android:name": sms.receiverClass,
          "android:permission": sms.broadcastPermission,
        },
        "intent-filter": [
          {
            action: [{ $: { "android:name": sms.receivedAction } }],
          },
        ],
      } as unknown as (typeof application.receiver)[number]);
      application.service.push({
        $: {
          "android:exported": "false",
          "android:name": sms.syncServiceClass,
          "android:permission": sms.jobServicePermission,
        },
      });
    }
    return manifestConfig;
  });

/**
 * A model server on the reader's own network almost never has a certificate, and Android blocks
 * cleartext traffic app-wide by default from targetSdk 28. Allow plain HTTP at the transport layer
 * so Relay's own address check can decide which hosts may use it.
 *
 * This opens the transport, not the destination: `parseSemanticBaseUrl` with
 * `{ allowLocalNetwork: true }` still refuses plain HTTP to every public host and permits it only
 * for the private ranges a self-hosted model runs on (ADR-0019).
 */
const withRelayLocalModelHttp: ConfigPlugin = (config) =>
  withAndroidManifest(config, (manifestConfig) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifestConfig.modResults);
    application.$["android:usesCleartextTraffic"] = "true";
    return manifestConfig;
  });

/**
 * The native side of the local-only build flag.
 *
 * `EXPO_PUBLIC_RELAY_LOCAL_ONLY` is read by JavaScript at build time, and the notification listener
 * runs with no JavaScript runtime, so ImmediateDelivery needs the same fact in the manifest. Missing
 * meta-data is the hosted behaviour. Written only for a local-only build; a hosted build keeps
 * hosted constraints and request coalescing.
 */
const RELAY_LOCAL_ONLY_META_DATA = "com.redsteadz.relay.localOnly";

const withRelayLocalOnlyManifest: ConfigPlugin<{ localOnly: boolean }> = (config, { localOnly }) =>
  withAndroidManifest(config, (manifestConfig) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifestConfig.modResults);
    const existing = (application["meta-data"] ?? []) as AndroidComponent[];
    const remaining = existing.filter(
      (entry) => entry.$["android:name"] !== RELAY_LOCAL_ONLY_META_DATA,
    );
    if (localOnly) {
      remaining.push({
        $: {
          "android:name": RELAY_LOCAL_ONLY_META_DATA,
          "android:value": "true",
        },
      } as AndroidComponent);
    }
    application["meta-data"] = remaining;
    return manifestConfig;
  });

const buildVariant = process.env.RELAY_BUILD_VARIANT ?? buildVariants.development;
if (!Object.values(buildVariants).includes(buildVariant)) {
  throw new Error(`RELAY_BUILD_VARIANT must be ${Object.values(buildVariants).join(" or ")}`);
}

const isSideload = buildVariant === buildVariants.sideload;

/**
 * A demo build says so on the home screen.
 *
 * Same application id, so it replaces rather than sits beside a real install, but a distinct name
 * because the account inside it is synthetic and nobody should have to open it to find that out.
 */
const isDemo = process.env.EXPO_PUBLIC_RELAY_DEMO === "enabled";

const isLocalOnly = process.env.EXPO_PUBLIC_RELAY_LOCAL_ONLY === "enabled";

if (isLocalOnly) {
  const configuredServerAddresses = (
    [
      ["EXPO_PUBLIC_SUPABASE_URL", process.env.EXPO_PUBLIC_SUPABASE_URL],
      ["EXPO_PUBLIC_API_URL", process.env.EXPO_PUBLIC_API_URL],
    ] as const
  )
    .filter(([, value]) => value !== undefined && value.trim().length > 0)
    .map(([name]) => name);
  if (configuredServerAddresses.length > 0) {
    throw new Error(
      `Local-only builds must not set a Supabase or API address (${configuredServerAddresses.join(", ")})`,
    );
  }
}

const config: ExpoConfig = {
  name: isDemo ? `${app.name} Demo` : app.name,
  slug: app.slug,
  owner: app.owner,
  scheme: app.scheme,
  version: "0.1.0",
  /**
   * The mark, shared with the landing site's `apps/web/public/icon.svg` so one Relay is one Relay.
   *
   * Opaque and full-bleed: iOS rejects an icon with an alpha channel, and both platforms apply their
   * own corner mask, so the artwork carries no radius of its own. Android draws the adaptive layers
   * below in preference to this; this remains the iOS icon and the Android legacy fallback.
   */
  icon: "./assets/icon.png",
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  plugins: ["expo-router", "expo-secure-store"],
  experiments: {
    typedRoutes: true,
  },
  android: {
    package: app.androidApplicationId,
    // Plain preferences hold the allowed SMS contacts, the captured applications and compiled quiet
    // rules. A backup would carry them off the phone, and the Keystore keys the rest needs never
    // leave it, so nothing a backup restores would be usable.
    allowBackup: false,
    // Android restricts SMS to sideload builds. The battery-exemption permission is a normal
    // permission every build declares so the "Run in background" switch can open Android's prompt
    // (ADR-0029); declining the prompt never gates capture or rule saves.
    ...(isSideload
      ? { permissions: [...sms.permissions, backgroundRun.permission] }
      : { permissions: [backgroundRun.permission], blockedPermissions: sms.permissions }),
    adaptiveIcon: {
      backgroundColor: palette.dark.background,
      foregroundImage: "./assets/adaptive-icon.png",
      // Android 13 and later recolour this to the wallpaper. Supplying one is what keeps Relay from
      // being the icon that stays fully coloured on a themed home screen.
      monochromeImage: "./assets/monochrome-icon.png",
    },
  },
  extra: {
    relayBuildVariant: buildVariant,
    relayLocalOnly: isLocalOnly,
    eas: {
      projectId: app.projectId,
    },
  },
  ios: {
    bundleIdentifier: app.iosBundleIdentifier,
    supportsTablet: true,
  },
  web: {
    bundler: "metro",
    output: "static",
  },
};

export default withRelayLocalModelHttp(
  withRelayLocalOnlyManifest(withRelaySms(config, { enabled: isSideload }), {
    localOnly: isLocalOnly,
  }),
);
