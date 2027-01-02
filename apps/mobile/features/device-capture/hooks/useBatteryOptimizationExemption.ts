/**
 * Android's real "run in background" exemption state, and the one prompt that asks for it.
 *
 * Reading is separate from asking. The switch reports what Android currently says, not what Relay
 * would like it to be, so it is re-read on focus, when the app comes back from the system prompt
 * (AppState active), and right after the prompt call settles. Saying no is an ordinary answer: no
 * capture or rule-save path reads this hook, so leaving it off only loses the faster sorting that
 * the exemption may allow (ADR-0029).
 */

import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import { demoModeEnabled } from "@/lib/demo/mode";
import { logMobileError } from "@/lib/observability";
import RelayDeviceIngress from "@/modules/relay-device-ingress";

export type BatteryOptimizationProblem = "read" | "prompt";

export type BatteryOptimizationState = {
  available: boolean;
  busy: boolean;
  checking: boolean;
  enabled: boolean;
  openPrompt: () => Promise<void>;
  problem: BatteryOptimizationProblem | undefined;
  refresh: () => Promise<void>;
};

export function useBatteryOptimizationExemption(): BatteryOptimizationState {
  // Demo reports Android through its device stand-in, so the row is demonstrable on web as well.
  const available = Platform.OS === "android" || demoModeEnabled();
  const requestRef = useRef(0);
  const [checking, setChecking] = useState(available);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<BatteryOptimizationProblem>();

  const refresh = useCallback(async () => {
    if (!available) return;
    const request = ++requestRef.current;
    try {
      const next = await RelayDeviceIngress.isIgnoringBatteryOptimizations();
      if (request !== requestRef.current) return;
      setEnabled(next);
      setChecking(false);
      setProblem((current) => (current === "read" ? undefined : current));
    } catch (error: unknown) {
      logMobileError("ui.battery_optimization_state_failed", error, {
        code: "BATTERY_OPTIMIZATION_STATE_FAILED",
        integration: "relay-device-ingress",
        operation: "isIgnoringBatteryOptimizations",
      });
      if (request !== requestRef.current) return;
      setChecking(false);
      setProblem("read");
    }
  }, [available]);

  useFocusEffect(
    useCallback(() => {
      if (!available) return undefined;
      void refresh();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") void refresh();
      });
      return () => {
        requestRef.current += 1;
        subscription.remove();
      };
    }, [available, refresh]),
  );

  const openPrompt = useCallback(async () => {
    if (!available || busy) return;
    setBusy(true);
    try {
      await RelayDeviceIngress.openBatteryOptimizationPrompt();
      setProblem((current) => (current === "prompt" ? undefined : current));
      await refresh();
    } catch (error: unknown) {
      logMobileError("ui.battery_optimization_prompt_failed", error, {
        code: "BATTERY_OPTIMIZATION_PROMPT_FAILED",
        integration: "relay-device-ingress",
        operation: "openBatteryOptimizationPrompt",
      });
      setProblem("prompt");
    } finally {
      setBusy(false);
    }
  }, [available, busy, refresh]);

  return {
    available,
    busy,
    checking,
    enabled,
    openPrompt,
    problem,
    refresh,
  };
}
