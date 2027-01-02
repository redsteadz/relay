import { describe, expect, it, vi } from "vitest";

/**
 * The slice of `node:fs` this test uses. The mobile project carries no Node types, so the module is
 * loaded through a specifier held in a variable, like the other mobile source tests.
 */
type FileSystem = { readFileSync: (path: string, encoding: "utf8") => string };
const fileSystemSpecifier = "node:fs";
const fileSystem = (await import(fileSystemSpecifier)) as FileSystem;

/**
 * Android starts Relay headless for `relay.background-capture-sync` without rendering a screen, so
 * the task must be defined by the entry file itself. Mocking the router entry records when it is
 * evaluated without mounting anything; the task definition has to come first.
 */
const dependencies = vi.hoisted(() => ({
  events: [] as string[],
  task: undefined as (() => Promise<number>) | undefined,
  taskName: undefined as string | undefined,
}));

vi.mock("@expo/metro-runtime", () => {
  dependencies.events.push("metro-runtime");
  return {};
});

vi.mock("expo-router/entry", () => {
  dependencies.events.push("router-entry");
  return {};
});

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));

vi.mock("expo-background-task", () => ({
  BackgroundTaskResult: { Failed: 2, Success: 1 },
  BackgroundTaskStatus: { Available: 2, Restricted: 1 },
  getStatusAsync: vi.fn(),
  registerTaskAsync: vi.fn(),
  unregisterTaskAsync: vi.fn(),
}));

vi.mock("expo-task-manager", () => ({
  defineTask: (name: string, task: () => Promise<number>) => {
    dependencies.taskName = name;
    dependencies.task = task;
    dependencies.events.push(`define-task:${name}`);
  },
  isTaskRegisteredAsync: vi.fn(),
}));

vi.mock("@/features/silence/api/silenceResolution", () => ({
  resolvePendingSilencesForTenant: vi.fn(),
}));

vi.mock("./lib/auth-configuration", () => ({ createConfiguredClient: vi.fn() }));
vi.mock("./lib/demo/mode", () => ({ demoModeEnabled: () => false }));
vi.mock("./lib/development-access", () => ({
  localOnlyBuildEnabled: () => true,
  notificationCaptureMode: () => ({ tenantId: undefined }),
}));
vi.mock("./lib/device-capture-sync", () => ({ syncDeviceCaptures: vi.fn() }));
vi.mock("./lib/device-derivation", () => ({
  deriveArchivedCaptures: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./lib/local-filing", () => ({
  runLocalFilingPass: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./lib/local-store", () => ({
  hasLocalSortingWork: vi.fn(),
  openLocalStore: vi.fn(),
}));
vi.mock("./lib/observability", () => ({ logMobileError: vi.fn() }));

const packageJson = JSON.parse(
  fileSystem.readFileSync(new URL("./package.json", import.meta.url).pathname, "utf8"),
) as { main: string };

describe("app entry", () => {
  it("defines the background task before the router entry, with nothing rendered", async () => {
    expect(packageJson.main).toBe("index.ts");

    await import("./index");

    expect(dependencies.taskName).toBe("relay.background-capture-sync");
    expect(typeof dependencies.task).toBe("function");
    expect(dependencies.events).toEqual([
      "metro-runtime",
      "define-task:relay.background-capture-sync",
      "router-entry",
    ]);
  });
});
