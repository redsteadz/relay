import palette from "./palette.json";

export type RelayColorScheme = "light" | "dark";
export type ThemePreference = RelayColorScheme | "system";

export const themePreferences = ["system", "light", "dark"] as const;

export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
  xxxl: 48,
} as const;

export const radii = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, pill: 999 } as const;
export const borders = {
  hairline: 1,
  emphasis: 2,
  focus: 2,
  /** Line weight for the icon set, light enough to sit beside 12px body text without shouting. */
  strokeIcon: 1.8,
  /** The mark is drawn heavier than the icons: it is a logo, not a control. */
  strokeMark: 3,
} as const;
export const elevation = { flat: 0, raised: 1, overlay: 3 } as const;

export const sizes = {
  icon: { xs: 12, sm: 16, md: 20, lg: 24 },
  /** Source initial on a receipt. Reads as provenance, not as a tappable avatar. */
  glyph: 22,
  /**
   * The square a source or a condition type is identified by.
   *
   * Large enough to carry a real application icon at list density, so a reader recognises WhatsApp
   * before they have read a word. The rounded square is deliberately not a circle: a circle reads as
   * a person, and almost nothing Relay captures comes from one.
   */
  tile: 40,
  /** The same square at list density, where the row's text already carries the name. */
  tileCompact: 32,
  /** The app tile on a Bento message row, larger than the receipt's provenance glyph. */
  bentoTile: 38,
  /** A category tile in the Bento Categories list. */
  bentoCategoryTile: 44,
  /** Height of the twenty-four-hour arrival chart. Tall enough to compare, short enough to skim. */
  sparkline: 56,
  /** A single hour's column in that chart, and the track of a per-source share bar. */
  sparkBar: 3,
  barTrack: 6,
  control: 48,
  touchTarget: 48,
  compactTouchTarget: 40,
  statusMark: 32,
  stateMinHeight: 240,
  navigationBar: 72,
  compactList: 180,
  selectionList: 300,
  noticeMaxWidth: 296,
  dialogMaxWidth: 520,
  readingWidth: 560,
  contentMaxWidth: 720,
} as const;

export const layout = {
  narrowBreakpoint: 480,
  compactGutter: spacing.lg,
  regularGutter: spacing.xl,
  sectionGap: spacing.xl,
  screenBottom: spacing.xxxl,
  overlayWidth: "92%",
} as const;

export const motion = {
  duration: { instant: 0, fast: 120, standard: 180, emphasis: 260, screen: 360 },
  entranceOffset: spacing.sm,
} as const;

export const interaction = {
  disabledOpacity: 0.44,
  pressedOpacity: 0.72,
  minimumTarget: sizes.touchTarget,
} as const;

export const fontFamilies = {
  display: "SpaceGrotesk_700Bold",
  displayMedium: "SpaceGrotesk_600SemiBold",
  body: "Inter_400Regular",
  bodyMedium: "Inter_500Medium",
  bodyStrong: "Inter_700Bold",
  /**
   * Monospace carries the values Relay read rather than the prose about them.
   *
   * A fact, a timestamp, a receipt id, and a compiled predicate are all quoted evidence: they are
   * read for their exact characters, and aligning digits keeps two amounts comparable at a glance.
   * Setting them in the body face made them read as Relay's own words instead of the source's.
   */
  mono: "JetBrainsMono_500Medium",
  monoStrong: "JetBrainsMono_600SemiBold",
} as const;

export const typography = {
  hero: {
    fontFamily: fontFamilies.display,
    fontSize: 38,
    letterSpacing: -1.25,
    lineHeight: 42,
  },
  /**
   * The name of the screen you are on, set large enough to be the first thing read.
   *
   * A one-line header in body-sized type made every screen open the same way, so a person landing
   * on Rules had to read the tab bar to know where they were. Size does that work instead, which is
   * also what buys the tab bar the right to stop shouting.
   */
  display: {
    fontFamily: fontFamilies.display,
    fontSize: 32,
    letterSpacing: -1,
    lineHeight: 38,
  },
  /**
   * A number Relay counted, standing alone above its label.
   *
   * Mono, because a count is a value Relay read rather than a word it chose, and because tabular
   * figures keep three tiles the same width whatever the numbers are.
   */
  metric: {
    fontFamily: fontFamilies.monoStrong,
    fontSize: 28,
    letterSpacing: -0.5,
    lineHeight: 32,
  },
  heading: {
    fontFamily: fontFamilies.display,
    fontSize: 24,
    letterSpacing: -0.45,
    lineHeight: 30,
  },
  title: {
    fontFamily: fontFamilies.displayMedium,
    fontSize: 18,
    letterSpacing: -0.1,
    lineHeight: 24,
  },
  body: {
    fontFamily: fontFamilies.body,
    fontSize: 15,
    letterSpacing: 0,
    lineHeight: 23,
  },
  bodyStrong: {
    fontFamily: fontFamilies.bodyStrong,
    fontSize: 15,
    letterSpacing: 0,
    lineHeight: 23,
  },
  /** The heading of one opened message: the group, sender or headline. */
  messageTitle: {
    fontFamily: fontFamilies.display,
    fontSize: 21,
    letterSpacing: -0.4,
    lineHeight: 25,
  },
  /** The full message on the message screen, one step larger than a list preview. */
  message: {
    fontFamily: fontFamilies.bodyMedium,
    fontSize: 17,
    letterSpacing: 0,
    lineHeight: 25,
  },
  label: {
    fontFamily: fontFamilies.bodyStrong,
    fontSize: 14,
    letterSpacing: 0.1,
    lineHeight: 20,
  },
  caption: {
    fontFamily: fontFamilies.bodyMedium,
    fontSize: 12,
    letterSpacing: 0.15,
    lineHeight: 18,
  },
  eyebrow: {
    fontFamily: fontFamilies.bodyStrong,
    fontSize: 11,
    letterSpacing: 1.25,
    lineHeight: 16,
  },
  /** The one line a receipt is named by. Smaller than `heading`, which titles a whole screen. */
  receiptTitle: {
    fontFamily: fontFamilies.displayMedium,
    fontSize: 19,
    letterSpacing: -0.2,
    lineHeight: 24,
  },
  /** Outcome tabs. Display face, because a tab names a section rather than labelling a control. */
  tab: {
    fontFamily: fontFamilies.displayMedium,
    fontSize: 15,
    letterSpacing: 0,
    lineHeight: 20,
  },
  /** The proposed action's one line: provider, what would be done, and when. */
  actionText: {
    fontFamily: fontFamilies.bodyMedium,
    fontSize: 13,
    letterSpacing: 0,
    lineHeight: 18,
  },
  /** A value Relay read, quoted exactly: fact chips and dry-run decisions. */
  mono: {
    fontFamily: fontFamilies.mono,
    fontSize: 12,
    letterSpacing: 0,
    lineHeight: 18,
  },
  /** Timestamps, receipt ids, and counts that sit beside prose without competing with it. */
  monoMeta: {
    fontFamily: fontFamilies.mono,
    fontSize: 11,
    letterSpacing: 0.6,
    lineHeight: 16,
  },
  /** Compiled predicates, which are read line by line like the code they are. */
  monoBody: {
    fontFamily: fontFamilies.mono,
    fontSize: 13,
    letterSpacing: 0,
    lineHeight: 20,
  },
  /** The dispatch arrow, weighted to hold its own against the title above it. */
  monoStrong: {
    fontFamily: fontFamilies.monoStrong,
    fontSize: 14,
    letterSpacing: 0,
    lineHeight: 18,
  },
  /** A single initial standing in for an application that has no icon Relay may claim to know. */
  monoGlyph: {
    fontFamily: fontFamilies.monoStrong,
    fontSize: 11,
    letterSpacing: 0,
    lineHeight: 11,
  },
} as const;

type RelayColors = {
  background: string;
  surface: string;
  surfaceRaised: string;
  surfaceSunken: string;
  border: string;
  borderSubtle: string;
  text: string;
  textMuted: string;
  action: string;
  onAction: string;
  actionSubtle: string;
  onActionSubtle: string;
  accent: string;
  onAccent: string;
  accentSubtle: string;
  onAccentSubtle: string;
  danger: string;
  onDanger: string;
  dangerSurface: string;
  onDangerSurface: string;
  warning: string;
  warningSurface: string;
  onWarningSurface: string;
  success: string;
  successSurface: string;
  onSuccessSurface: string;
  info: string;
  infoSurface: string;
  onInfoSurface: string;
  focus: string;
  scrim: string;
};

/**
 * The six hues a category, a source, or a condition type can be recognised by.
 *
 * Relay's own palette is one accent on one neutral, which is right for prose and wrong for a list
 * of twelve categories: with a single colour, telling two of them apart means reading both labels.
 * These are assigned from a key rather than chosen per screen, so one category keeps one hue
 * everywhere it appears and no screen can invent a thirteenth colour.
 */
export const tintNames = ["sky", "mint", "amber", "violet", "rose", "sand"] as const;
export type RelayTintName = (typeof tintNames)[number];
export type RelayTint = { ink: string; surface: string };
export type RelayTints = Record<RelayTintName, RelayTint>;

export type RelayBentoColors = {
  canvas: string;
  surface: string;
  surfaceSoft: string;
  ink: string;
  muted: string;
  line: string;
  onInk: string;
  butter: string;
  butterInk: string;
  coral: string;
  coralInk: string;
  sky: string;
  skyInk: string;
  mint: string;
  mintInk: string;
  lilac: string;
  lilacInk: string;
  rose: string;
  roseInk: string;
  blue: string;
  blueInk: string;
  scrim: string;
};

export type RelaySemanticTokens = {
  colors: RelayColors;
  tints: RelayTints;
  bento: RelayBentoColors;
  spacing: typeof spacing;
  radii: typeof radii;
  borders: typeof borders;
  elevation: typeof elevation;
  sizes: typeof sizes;
  layout: typeof layout;
  motion: typeof motion;
  interaction: typeof interaction;
  typography: typeof typography;
};

const lightColors: RelayColors = palette.light;
const darkColors: RelayColors = palette.dark;

function createTokens(
  colors: RelayColors,
  tints: RelayTints,
  bento: RelayBentoColors,
): RelaySemanticTokens {
  return {
    colors,
    tints,
    bento,
    spacing,
    radii,
    borders,
    elevation,
    sizes,
    layout,
    motion,
    interaction,
    typography,
  };
}

export const relayTokens: Record<RelayColorScheme, RelaySemanticTokens> = {
  light: createTokens(lightColors, palette.tints.light, palette.bento.light),
  dark: createTokens(darkColors, palette.tints.dark, palette.bento.dark),
};

/**
 * The hue a key is recognised by, chosen once and never varying.
 *
 * A category's colour has to survive reordering, renaming of its neighbours, and appearing on a
 * screen that shows only one of them, so it is derived from the key itself rather than from a
 * position in a list. The hash is deliberately trivial: it only has to be stable.
 */
export function tintNameFor(key: string): RelayTintName {
  let hash = 0;
  for (const character of key) hash = (hash * 31 + character.codePointAt(0)!) % 1_000_003;
  return tintNames[hash % tintNames.length]!;
}

export function isThemePreference(value: string | null): value is ThemePreference {
  return themePreferences.some((preference) => preference === value);
}

export function resolveColorScheme(
  preference: ThemePreference,
  systemScheme: string | null | undefined,
): RelayColorScheme {
  if (preference !== "system") return preference;
  return systemScheme === "dark" ? "dark" : "light";
}
