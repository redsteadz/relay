import type { RelayBentoColors } from "@/theme";

export type BentoColorTone =
  "butter" | "mint" | "sky" | "lilac" | "rose" | "coral" | "blue" | "neutral";

/** Solid Bento fill and its readable ink, always from the theme. */
export function bentoToneColors(
  bento: RelayBentoColors,
  tone: BentoColorTone,
): { background: string; foreground: string } {
  switch (tone) {
    case "butter":
      return { background: bento.butter, foreground: bento.butterInk };
    case "mint":
      return { background: bento.mint, foreground: bento.mintInk };
    case "sky":
      return { background: bento.sky, foreground: bento.skyInk };
    case "lilac":
      return { background: bento.lilac, foreground: bento.lilacInk };
    case "rose":
      return { background: bento.rose, foreground: bento.roseInk };
    case "coral":
      return { background: bento.coral, foreground: bento.coralInk };
    case "blue":
      return { background: bento.blue, foreground: bento.blueInk };
    case "neutral":
      return { background: bento.surfaceSoft, foreground: bento.ink };
  }
}
