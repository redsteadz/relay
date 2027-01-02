/**
 * The app entry point.
 *
 * `expo-router/entry` alone cannot run the background task: it only registers the root component,
 * and route modules (including `app/_layout.tsx`, which imports the task definition) are not
 * evaluated until a screen renders. Android starts Relay headless for
 * `relay.background-capture-sync` with no screen at all, so the task module has to load here, before
 * the router entry. `@expo/metro-runtime` stays first, as `expo-router/entry` requires.
 */
import "@expo/metro-runtime";

import "./lib/background-capture-sync";
import "expo-router/entry";
