import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { subscribeArchiveChanges } from "@/lib/archive-change-signal";

import { readTodayArchive, type TodayArchiveData } from "../api/todayArchive";

/** How long a full walk of today and Needs you may take before the screen says it is still counting. */
export const TODAY_STILL_COUNTING_MS = 1_200;

type TodayArchiveState = {
  data: TodayArchiveData | undefined;
  loading: boolean;
  error: boolean;
};

export type TodayArchiveHook = TodayArchiveState & {
  stillCounting: boolean;
  reload: () => void;
};

/**
 * Reads today's messages and every message still marked Needs you from the on-phone archive.
 *
 * The first load shows the loading state; a foreground return or an archive change refreshes in
 * place so the loaded day stays visible. A background refresh that fails keeps the last good
 * numbers instead of replacing them with an error; only a failed first load offers a retry.
 */
export function useTodayArchive(): TodayArchiveHook {
  const [state, setState] = useState<TodayArchiveState>({
    data: undefined,
    error: false,
    loading: true,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const [stillCounting, setStillCounting] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const hasData = stateRef.current.data !== undefined;
    if (!hasData) setState({ data: undefined, error: false, loading: true });
    setStillCounting(false);
    const timer = setTimeout(() => {
      if (active) setStillCounting(true);
    }, TODAY_STILL_COUNTING_MS);
    void readTodayArchive(new Date(), { isCancelled: () => !active })
      .then((data) => {
        if (!active) return;
        setState({ data, error: false, loading: false });
      })
      .catch(() => {
        if (!active) return;
        setState((previous) =>
          previous.data === undefined
            ? { data: undefined, error: true, loading: false }
            : { ...previous, error: false, loading: false },
        );
      })
      .finally(() => {
        clearTimeout(timer);
        if (active) setStillCounting(false);
      });
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [reloadToken]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") reload();
    });
    const unsubscribe = subscribeArchiveChanges(reload);
    return () => {
      subscription.remove();
      unsubscribe();
    };
  }, [reload]);

  return { ...state, stillCounting, reload };
}
