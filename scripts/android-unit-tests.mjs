/**
 * Runs the Relay Android module's JUnit/Robolectric tests.
 *
 * Expo CNG owns the native project, so this generates `apps/mobile/android` with `expo prebuild`
 * (about a second, a few hundred KB) and runs the module's unit-test task. The task only compiles
 * the module and its JVM dependencies; it does not build the app's native libraries. Expo's
 * generated app module still checks for an NDK version, so this points Gradle at a minimal stub
 * (`source.properties` only) instead of downloading it.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mobileRoot = join(root, "apps/mobile");
const androidRoot = join(mobileRoot, "android");

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function writable(path) {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const environment = { ...process.env, CI: process.env.CI ?? "1" };
delete environment.EXPO_PUBLIC_RELAY_DEMO;
delete environment.EXPO_PUBLIC_RELAY_LOCAL_DIAGNOSTICS;
environment.RELAY_BUILD_VARIANT = process.env.RELAY_BUILD_VARIANT ?? "development";

// Workstations with a read-only home keep shared caches under ~/.bloks/shared-caches. CI and
// ordinary developer machines use their writable home as usual.
const home = process.env.HOME ?? "";
if (home !== "") {
  const shared = join(home, ".bloks/shared-caches");
  if (!writable(home) && existsSync(join(shared, "gradle"))) {
    environment.GRADLE_USER_HOME ??= join(shared, "gradle");
  }
  const mavenRepository = join(shared, "m2/repository");
  const mavenRepoLocal = "-Dmaven.repo.local=";
  if (
    !environment.JAVA_TOOL_OPTIONS?.includes(mavenRepoLocal) &&
    !writable(join(home, ".m2")) &&
    existsSync(mavenRepository)
  ) {
    environment.JAVA_TOOL_OPTIONS = [
      environment.JAVA_TOOL_OPTIONS,
      `${mavenRepoLocal}${mavenRepository}`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (!environment.ANDROID_HOME && !environment.ANDROID_SDK_ROOT) {
    for (const candidate of [join(home, ".bloks/relay-emulator/sdk"), join(home, "Android/Sdk")]) {
      if (existsSync(join(candidate, "platforms"))) {
        environment.ANDROID_HOME = candidate;
        break;
      }
    }
  }
}

const mobileRequire = createRequire(join(mobileRoot, "package.json"));
const expoCli = mobileRequire.resolve("expo/bin/cli");
run(process.execPath, [expoCli, "prebuild", "--platform", "android", "--clean", "--no-install"], {
  cwd: mobileRoot,
  env: environment,
});

// A real NDK is roughly 2 GB. The unit-test task never compiles native code, so a directory that
// only identifies itself is enough for Gradle's configuration check; any task that does need the
// NDK still fails with a clear native-build error.
const ndkStub = join(androidRoot, ".relay-ndk-stub");
mkdirSync(ndkStub, { recursive: true });
writeFileSync(
  join(ndkStub, "source.properties"),
  "Pkg.Desc = Android NDK\nPkg.Revision = 27.1.12297006\n",
);
const localPropertiesPath = join(androidRoot, "local.properties");
const existingProperties = existsSync(localPropertiesPath)
  ? readFileSync(localPropertiesPath, "utf8")
  : "";
const propertyLines = existingProperties
  .split(/\r?\n/)
  .filter((line) => line !== "" && !line.startsWith("ndk.dir="));
propertyLines.push(`ndk.dir=${ndkStub.replaceAll("\\", "/")}`);
writeFileSync(localPropertiesPath, `${propertyLines.join("\n")}\n`);

const gradlew = join(androidRoot, process.platform === "win32" ? "gradlew.bat" : "gradlew");
run(gradlew, [":relay-device-ingress:testDebugUnitTest", "--console=plain", "--no-daemon"], {
  cwd: androidRoot,
  env: environment,
  shell: process.platform === "win32",
});
