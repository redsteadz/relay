import { useEffect, useState } from "react";

import { logMobileError } from "@/lib/observability";

import { listRecentMessagesForApps, type RulePreviewMessage } from "../api/ruleMessages";

type RuleMessagesState = {
  error: boolean;
  loading: boolean;
  messages: RulePreviewMessage[];
  retry: () => void;
};

/** Recent archived messages for the chosen apps, loaded only while the editor can show them. */
export function useRuleMessages(
  applicationIds: readonly string[],
  enabled: boolean,
): RuleMessagesState {
  const [state, setState] = useState<{
    error: boolean;
    loading: boolean;
    messages: RulePreviewMessage[];
  }>({ error: false, loading: enabled, messages: [] });
  const [attempt, setAttempt] = useState(0);
  const key = [...new Set(applicationIds)].sort().join("\u001f");

  useEffect(() => {
    if (!enabled || key.length === 0) {
      setState({ error: false, loading: false, messages: [] });
      return;
    }
    let active = true;
    setState({ error: false, loading: true, messages: [] });
    void listRecentMessagesForApps(key.split("\u001f"))
      .then((messages) => {
        if (!active) return;
        setState({ error: false, loading: false, messages });
      })
      .catch((error: unknown) => {
        logMobileError("ui.rule_messages_load_failed", error, {
          code: "RULE_MESSAGES_LOAD_FAILED",
          integration: "relay-device-ingress",
          operation: "listRecentMessagesForApps",
        });
        if (!active) return;
        setState({ error: true, loading: false, messages: [] });
      });
    return () => {
      active = false;
    };
  }, [attempt, enabled, key]);

  return { ...state, retry: () => setAttempt((value) => value + 1) };
}
