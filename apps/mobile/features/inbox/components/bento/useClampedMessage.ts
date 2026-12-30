import { useCallback, useRef, useState } from "react";
import type { LayoutChangeEvent } from "react-native";

/** A long message shows two lines until the reader expands it in place. */
export const MESSAGE_PREVIEW_LINES = 2;
/** Hidden measuring text stops at three lines so a huge message is never laid out in full. */
export const MESSAGE_MEASURE_LINES = 3;

/**
 * Two-line message clamp with in-place expansion.
 *
 * The hidden copy measures up to three lines to decide whether the visible two-line text is cut
 * off, so a 40,000-character message is not laid out in full just to show a Show more control.
 */
export function useClampedMessage() {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const clampedHeight = useRef(0);
  const fullHeight = useRef(0);

  const checkOverflow = useCallback(() => {
    if (clampedHeight.current <= 0 || fullHeight.current <= 0) return;
    setOverflowing(fullHeight.current > clampedHeight.current + 1);
  }, []);

  const onClampedLayout = useCallback(
    (event: LayoutChangeEvent) => {
      clampedHeight.current = event.nativeEvent.layout.height;
      checkOverflow();
    },
    [checkOverflow],
  );

  const onMeasureLayout = useCallback(
    (event: LayoutChangeEvent) => {
      fullHeight.current = event.nativeEvent.layout.height;
      checkOverflow();
    },
    [checkOverflow],
  );

  const toggle = useCallback(() => setExpanded((value) => !value), []);

  return { expanded, overflowing, toggle, onClampedLayout, onMeasureLayout };
}
