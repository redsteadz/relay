import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(appRoot, "../..");
const expoCli = resolve(appRoot, "node_modules/expo/bin/cli");
const buildConstants = JSON.parse(
  readFileSync(resolve(appRoot, "config/build.constants.json"), "utf8"),
);
const { app, backgroundRun, buildVariants, sms } = buildConstants;

function expoConfigResult(buildVariant, type = "public", options = {}) {
  const environment = {
    ...process.env,
    RELAY_BUILD_VARIANT: buildVariant,
    ...(options.env ?? {}),
  };
  for (const name of options.unset ?? []) delete environment[name];
  return spawnSync(process.execPath, [expoCli, "config", "--type", type, "--json"], {
    cwd: appRoot,
    encoding: "utf8",
    env: environment,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function expoConfig(buildVariant, type = "public", options = {}) {
  const result = expoConfigResult(buildVariant, type, options);
  if (result.status !== 0) {
    throw new Error(`Expo config failed for ${buildVariant}: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout);
}

const development = expoConfig(buildVariants.development);
const sideload = expoConfig(buildVariants.sideload);
function introspectedManifest(buildVariant) {
  return expoConfig(buildVariant, "introspect")._internal.modResults.android.manifest.manifest;
}

const sideloadManifest = introspectedManifest(buildVariants.sideload);
const developmentManifest = introspectedManifest(buildVariants.development);
const eas = JSON.parse(readFileSync(resolve(appRoot, "eas.json"), "utf8"));
const packageJson = JSON.parse(readFileSync(resolve(appRoot, "package.json"), "utf8"));
const gitignore = readFileSync(resolve(repositoryRoot, ".gitignore"), "utf8");
const moduleManifest = readFileSync(
  resolve(appRoot, "modules/relay-device-ingress/android/src/main/AndroidManifest.xml"),
  "utf8",
);

assert.equal(development.android.package, app.androidApplicationId);
assert.equal(development.owner, app.owner);
assert.deepEqual(development.android.blockedPermissions, sms.permissions);
assert.deepEqual(development.android.permissions, [backgroundRun.permission]);
assert.equal(development.extra.relayBuildVariant, buildVariants.development);
assert.equal(development.extra.relayLocalOnly, false);
assert.equal(development.extra.eas.projectId, app.projectId);
assert.equal(development.android.allowBackup, false);

assert.equal(sideload.android.package, app.androidApplicationId);
assert.equal(sideload.owner, app.owner);
assert.deepEqual(sideload.android.permissions, [...sms.permissions, backgroundRun.permission]);
assert.equal(sideload.android.blockedPermissions, undefined);
assert.equal(sideload.extra.relayBuildVariant, buildVariants.sideload);
assert.equal(sideload.extra.relayLocalOnly, false);
assert.equal(sideload.extra.eas.projectId, app.projectId);
assert.equal(sideload.android.allowBackup, false);

// Local-only release builds turn on the existing local mode without a server. The build must fail
// when either server address is set and produce an ordinary sideload APK when both are absent.
const localOnlySideload = expoConfig(buildVariants.sideload, "public", {
  env: { EXPO_PUBLIC_RELAY_LOCAL_ONLY: "enabled" },
  unset: ["EXPO_PUBLIC_SUPABASE_URL", "EXPO_PUBLIC_API_URL", "EXPO_PUBLIC_SUPABASE_ANON_KEY"],
});
assert.equal(localOnlySideload.extra.relayLocalOnly, true);
assert.deepEqual(localOnlySideload.android.permissions, [
  ...sms.permissions,
  backgroundRun.permission,
]);
assert.equal(localOnlySideload.android.blockedPermissions, undefined);

/** The native listener reads this meta-data; missing means hosted behaviour. */
const LOCAL_ONLY_META_DATA = "com.redsteadz.relay.localOnly";
function metaData(application, name) {
  return (application["meta-data"] ?? []).find((entry) => entry.$["android:name"] === name);
}
const localOnlyManifest = expoConfig(buildVariants.sideload, "introspect", {
  env: { EXPO_PUBLIC_RELAY_LOCAL_ONLY: "enabled" },
  unset: ["EXPO_PUBLIC_SUPABASE_URL", "EXPO_PUBLIC_API_URL", "EXPO_PUBLIC_SUPABASE_ANON_KEY"],
})._internal.modResults.android.manifest.manifest;
const localOnlyApplication = mainApplication(localOnlyManifest);
assert.equal(metaData(localOnlyApplication, LOCAL_ONLY_META_DATA)?.$["android:value"], "true");

for (const serverVariable of ["EXPO_PUBLIC_SUPABASE_URL", "EXPO_PUBLIC_API_URL"]) {
  const otherServerVariable =
    serverVariable === "EXPO_PUBLIC_SUPABASE_URL"
      ? "EXPO_PUBLIC_API_URL"
      : "EXPO_PUBLIC_SUPABASE_URL";
  const rejected = expoConfigResult(buildVariants.sideload, "public", {
    env: {
      EXPO_PUBLIC_RELAY_LOCAL_ONLY: "enabled",
      [serverVariable]: "https://relay.invalid",
    },
    unset: [otherServerVariable, "EXPO_PUBLIC_SUPABASE_ANON_KEY"],
  });
  assert.notEqual(rejected.status, 0);
  assert.match(
    `${rejected.stdout}\n${rejected.stderr}`,
    /Local-only builds must not set a Supabase or API address/u,
  );
}

function permissionNames(manifest) {
  return new Set(
    (manifest["uses-permission"] ?? [])
      // Expo writes blockedPermissions as tools:node="remove"; those are not declared.
      .filter((entry) => entry.$["tools:node"] !== "remove")
      .map((entry) => entry.$["android:name"]),
  );
}

function mainApplication(manifest) {
  assert.equal(manifest.application.length, 1);
  return manifest.application[0];
}

function component(application, kind, className) {
  return (application[kind] ?? []).find((entry) => entry.$["android:name"] === className);
}

const sideloadPermissions = permissionNames(sideloadManifest);
const sideloadApplication = mainApplication(sideloadManifest);
for (const permission of sms.permissions) {
  assert.equal(sideloadPermissions.has(permission), true);
}
assert.equal(sideloadPermissions.has(backgroundRun.permission), true);
assert.equal(sideloadPermissions.has("android.permission.READ_CONTACTS"), false);

const smsReceiver = component(sideloadApplication, "receiver", sms.receiverClass);
assert.notEqual(smsReceiver, undefined);
assert.equal(smsReceiver.$["android:enabled"], "true");
assert.equal(smsReceiver.$["android:exported"], "true");
assert.equal(smsReceiver.$["android:permission"], sms.broadcastPermission);
assert.deepEqual(smsReceiver["intent-filter"], [
  { action: [{ $: { "android:name": sms.receivedAction } }] },
]);

const smsSyncService = component(sideloadApplication, "service", sms.syncServiceClass);
assert.notEqual(smsSyncService, undefined);
assert.equal(smsSyncService.$["android:exported"], "false");
assert.equal(smsSyncService.$["android:permission"], sms.jobServicePermission);

// `app.config.ts` is the sole flavor boundary, so the SMS-free profile a later Play-safe build
// would extend must carry none of the sideload components. The battery-exemption permission is
// declared in both profiles because the "Run in background" switch is offered in both (ADR-0029).
const developmentApplication = mainApplication(developmentManifest);
assert.equal(component(developmentApplication, "receiver", sms.receiverClass), undefined);
assert.equal(component(developmentApplication, "service", sms.syncServiceClass), undefined);
const developmentPermissions = permissionNames(developmentManifest);
assert.equal(developmentPermissions.has(backgroundRun.permission), true);
for (const permission of sms.permissions) {
  assert.equal(developmentPermissions.has(permission), false);
}

// The generated manifest is what Android reads, so check the attribute there as well as in config.
for (const application of [sideloadApplication, developmentApplication]) {
  assert.equal(metaData(application, LOCAL_ONLY_META_DATA), undefined);
  assert.equal(application.$["android:allowBackup"], "false");
  // Local model servers are plain HTTP; Relay's address check (parseSemanticBaseUrl with
  // allowLocalNetwork) is what keeps public hosts on HTTPS. Without this attribute Android blocks
  // every local model preset before Relay's check even runs.
  assert.equal(application.$["android:usesCleartextTraffic"], "true");
}

assert.deepEqual(eas, {
  cli: {
    version: "22.3.0",
    requireCommit: true,
    appVersionSource: "remote",
  },
  build: {
    base: {
      node: "22.23.2",
      pnpm: "11.23.0",
      environment: "development",
    },
    [buildVariants.development]: {
      extends: "base",
      developmentClient: true,
      distribution: "internal",
      env: { RELAY_BUILD_VARIANT: buildVariants.development },
      android: { buildType: "apk" },
    },
    [buildVariants.sideload]: {
      extends: "base",
      distribution: "internal",
      environment: "preview",
      env: { RELAY_BUILD_VARIANT: buildVariants.sideload },
      android: { buildType: "apk" },
    },
    diagnostic: {
      extends: "base",
      developmentClient: true,
      distribution: "internal",
      environment: "preview",
      env: {
        RELAY_BUILD_VARIANT: buildVariants.sideload,
        EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS: "disabled",
      },
      android: { buildType: "apk" },
    },
  },
});

// The diagnostic profile exists to reproduce sideload capture against the hosted
// runtime with debug logging, so it must keep the sideload manifest and never
// fall back to the emulator-local base environment.
assert.equal(eas.build.diagnostic.env.RELAY_BUILD_VARIANT, buildVariants.sideload);
assert.equal(eas.build.diagnostic.developmentClient, true);
// Diagnostic builds must never enter unauthenticated local capture, which prepares the synthetic
// tenant and clears the signed-in tenant's queue. They reproduce the release runtime exactly.
assert.equal(eas.build.diagnostic.env.EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS, "disabled");
assert.notEqual(eas.build.diagnostic.environment, eas.build.base.environment);

// Sideload APKs run on physical devices, so they must not inherit the base
// environment that points development builds at the emulator loopback host.
const sideloadEnvironment =
  eas.build[buildVariants.sideload].environment ?? eas.build.base.environment;
assert.notEqual(sideloadEnvironment, eas.build.base.environment);

assert.equal(packageJson.dependencies["expo-dev-client"], "57.0.15");
// The expo-background-task patch only applies when Android builds that module from the patched
// package source instead of the published AAR.
assert.equal(
  packageJson.expo?.autolinking?.android?.buildFromSource?.includes("expo-background-task"),
  true,
);
const easPostInstall = packageJson.scripts["eas-build-post-install"];
const workspaceDependencies = Object.entries(packageJson.dependencies)
  .filter(([, range]) => range.startsWith("workspace:"))
  .map(([name]) => name);
const builtWorkspaceDependencies = workspaceDependencies.filter((name) => {
  const manifest = JSON.parse(
    readFileSync(
      resolve(repositoryRoot, "packages", name.replace("@relay/", ""), "package.json"),
      "utf8",
    ),
  );
  return typeof manifest.scripts?.build === "string";
});

// EAS uploads only committed files, so every workspace dependency that resolves
// its entry point to a gitignored dist/ must be built by the post-install hook.
// A dependency-closure filter covers them all; any narrower filter must name each.
assert.ok(builtWorkspaceDependencies.length > 0);
if (!easPostInstall.includes(`${packageJson.name}^...`)) {
  for (const name of builtWorkspaceDependencies) {
    assert.match(easPostInstall, new RegExp(`${name.replace("/", "\\/")}`, "u"));
  }
}
assert.match(gitignore, /^apps\/mobile\/android\/$/mu);
assert.match(gitignore, /^apps\/mobile\/ios\/$/mu);
for (const permission of sms.permissions) assert.equal(moduleManifest.includes(permission), false);
assert.equal(moduleManifest.includes(backgroundRun.permission), false);
assert.equal(moduleManifest.includes(sms.receivedAction), false);
// Nothing in the reusable module manifest may bind a notification assistant. The pre-posting hook is
// `@SystemApi` and unavailable to a sideloaded app, so a declaration here could only be a mistake --
// and it would reach every profile built from this module, including a future Play-safe one.
assert.equal(moduleManifest.includes("NotificationAssistantService"), false);
assert.equal(
  moduleManifest.includes("android.permission.BIND_NOTIFICATION_ASSISTANT_SERVICE"),
  false,
);

globalThis.console.log("Mobile development and sideload build profiles are valid.");
