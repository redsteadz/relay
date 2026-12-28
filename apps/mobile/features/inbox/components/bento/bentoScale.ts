import { useCallback } from "react";
import { useWindowDimensions } from "react-native";

const MIN_SCALE = 1;
const MAX_SCALE = 2;

/**
 * Grows Bento tiles, icons and hit areas with the phone's font size setting.
 *
 * Text already scales itself; fixed squares and glyphs do not, so their token values pass through
 * this multiplier. Capped at Android's 200% to keep a row on screen without hiding anything.
 */
export function useBentoScale(): (value: number) => number {
  const { fontScale } = useWindowDimensions();
  const factor = Math.min(Math.max(fontScale > 0 ? fontScale : MIN_SCALE, MIN_SCALE), MAX_SCALE);
  return useCallback((value: number) => Math.round(value * factor), [factor]);
}
