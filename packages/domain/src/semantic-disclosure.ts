import {
  filterFieldSchema,
  MAX_SEMANTIC_DISCLOSURE_CHARACTERS,
  MAX_SEMANTIC_FIELD_CHARACTERS,
  semanticDisclosureSchema,
  type FilterField,
  type FilterPlan,
  type SemanticDisclosedField,
  type SemanticDisclosure,
  type SemanticEvaluation,
  type SemanticRedaction,
  type SemanticRedactionKind,
} from "@relay/contracts";

import { readFilterField } from "./field-access.js";
import type { FilterDecision } from "./filter-evaluator.js";

type SemanticClause = NonNullable<FilterPlan["semantic"]>;

/**
 * Canonical disclosure order.
 *
 * Field order follows the contract enum rather than the order clauses happened to appear in the
 * user's intent, so two plans that disclose the same fields produce identical disclosure records
 * and can be compared in an audit.
 */
const FIELD_ORDER: readonly FilterField[] = filterFieldSchema.options;

/**
 * Exact-decimal money, matching `exactDecimalStringSchema` in the contracts.
 *
 * `attributes.amount` is the one field the digit-run rule below must not touch: redacting it would
 * strip the very value an amount clause exists to judge. Disclosing it verbatim is only safe while
 * it is provably a bare decimal, so anything else is redacted whole rather than trusted.
 */
const EXACT_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;

/**
 * Unicode control and format characters.
 *
 * Bidirectional overrides and zero-width joiners let visually identical text carry a different
 * literal sequence, which is a way to smuggle an instruction past a human reading a rule. They are
 * deleted rather than replaced, so what is disclosed is the text a human would have seen rendered.
 * Newline and tab survive because they are ordinary message layout.
 */
const CONTROL_CHARACTERS = /(?![\n\t])[\p{Cc}\p{Cf}]/gu;

/**
 * Separators a human writes inside a phone number or an account number: space, parentheses, dot,
 * the Unicode dash range U+2010 to U+2015, and a plain hyphen. Used as character-class source, so
 * the escapes stay literal here and are interpreted once by the `RegExp` constructor.
 */
const DIGIT_SEPARATORS = String.raw` ().‐-―-`;

const REDACTION_PATTERN = new RegExp(
  [
    String.raw`(?<emailAddress>[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)`,
    String.raw`(?<url>(?:https?|ftp|mailto|data|file):[^\s<>"]{3,})`,
    String.raw`(?<apiKey>\b(?:sk|pk|rk|api|key|token|bearer|secret|password|pwd)[-_][\p{L}\p{N}_-]{12,})`,
    String.raw`(?<digitRun>\+?\p{Nd}(?:[\p{Nd}${DIGIT_SEPARATORS}]{4,}\p{Nd})?)`,
  ].join("|"),
  "gu",
);

const DIGIT_SEPARATOR_PATTERN = new RegExp(`[${DIGIT_SEPARATORS}]`, "u");

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (!Number.isInteger(digit)) return false;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Classifies a run of digits, or returns undefined to leave it alone.
 *
 * A run shorter than six digits is ordinary prose -- a date, a quantity, a house number -- and
 * redacting it would degrade the question without protecting anything.
 */
function classifyDigitRun(match: string): SemanticRedactionKind | undefined {
  const digits = match.replace(/\P{Nd}/gu, "");
  if (digits.length < 6) return undefined;
  if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return "payment-card";
  if (match.startsWith("+") || DIGIT_SEPARATOR_PATTERN.test(match)) return "phone-number";
  return "long-digit-sequence";
}

function classifyMatch(
  groups: Record<string, string | undefined>,
): SemanticRedactionKind | undefined {
  if (groups.emailAddress !== undefined) return "email-address";
  if (groups.url !== undefined) return "url";
  if (groups.apiKey !== undefined) return "api-key";
  if (groups.digitRun !== undefined) return classifyDigitRun(groups.digitRun);
  return undefined;
}

function placeholder(kind: SemanticRedactionKind): string {
  return `[redacted:${kind}]`;
}

/**
 * Wording that marks a short number or letter code as a login code rather than prose.
 *
 * The gate covers the whole message (sender, subject and body), but only subject and body are
 * redacted: sender SMS short codes such as 8721 are ordinary sender identifiers, and URL, address
 * or amount fields have their own rules. MPIN/TPIN are common PIN labels, and کوڈ and رمز are the
 * Urdu words for code and secret. `\b` is not used because it treats non-Latin letters as
 * boundaries and would let a word match inside an adjacent Urdu word.
 */
const CODE_WORDING_PATTERN =
  /(?:mpin|tpin|passcode|verification|verify|one[ \u2010-\u2015-]time|2fa|codes?|otp|pin|کوڈ|رمز)/giu;

const WORD_CHARACTER_BEFORE = /[\p{L}\p{N}\p{M}]$/u;
const WORD_CHARACTER_AFTER = /^[\p{L}\p{N}\p{M}]/u;
const LETTER_OR_MARK_AFTER = /^[\p{L}\p{M}]/u;
const LETTER_OR_MARK_BEFORE = /[\p{L}\p{M}]$/u;

function hasWordBefore(text: string, index: number): boolean {
  return index > 0 && WORD_CHARACTER_BEFORE.test(text.slice(0, index));
}

function hasWordAfter(text: string, index: number): boolean {
  return index < text.length && WORD_CHARACTER_AFTER.test(text.slice(index));
}

function containsCodeWording(text: string): boolean {
  for (const match of text.matchAll(CODE_WORDING_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    // A letter or combining mark right after a wording word blocks it ("pinpoint"), but a digit
    // does not: "OTP4821" and "code4821" are glued wording with a real code behind it.
    const gluedToLetter = end < text.length && LETTER_OR_MARK_AFTER.test(text.slice(end));
    if (!hasWordBefore(text, start) && !gluedToLetter) return true;
  }
  return false;
}

function messageMentionsCodeWording(item: Record<string, unknown>): boolean {
  return (["sender", "subject", "body"] as const).some((field) => {
    const value = readFilterField(item, field);
    return typeof value === "string" && containsCodeWording(value.replace(CONTROL_CHARACTERS, ""));
  });
}

const PLACEHOLDER_SPLIT = /(\[redacted:[a-z-]+\])/u;

type SegmentNeighbors = { placeholderBefore: boolean; placeholderAfter: boolean };

function outsidePlaceholders(
  value: string,
  transform: (segment: string, neighbors: SegmentNeighbors) => string,
): string {
  const parts = value.split(PLACEHOLDER_SPLIT);
  return parts
    .map((part, index) =>
      index % 2 === 0
        ? transform(part, {
            placeholderBefore: index > 0,
            placeholderAfter: index < parts.length - 1,
          })
        : part,
    )
    .join("");
}

/**
 * ISO 4217 currency codes kept with the amount they label.
 *
 * A three-letter token next to a number is a currency only when it is one of these; otherwise
 * "PIN 4821" or "OTP 4821" would be mistaken for a currency and never redacted. Codes that are
 * ordinary English words or testing codes (`ALL`, `TRY`, `TOP`, `COP`, `PEN`, `CUP`, `MOP`, `GEL`,
 * `MAD`, `BAM`, `BOB`, `RON`, `SOS`, `XXX`, `XTS`) are left out so "use code 4821 try again" and
 * "ALL 4821 is your code" still redact the code.
 */
const ISO_CURRENCY_CODES = new Set(
  `AED AFN AMD ANG AOA ARS AUD AWG AZN BBD BDT BGN BHD BIF BMD BND BOV BRL BSD BTN BWP BYN BZD CAD
  CDF CHE CHF CHW CLF CLP CNY COU CRC CUC CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GHS
  GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW
  KWD KYD KZT LAK LBP LKR LRD LSL LYD MDL MGA MKD MMK MNT MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN
  NIO NOK NPR NZD OMR PAB PGK PHP PKR PLN PYG QAR RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL
  SRD SSP STN SVC SYP SZL THB TJS TMT TND TTD TWD TZS UAH UGX USD USN UYI UYU UYW UZS VED VES VND
  VUV WST XAF XAG XAU XBA XBB XBC XBD XCD XCG XDR XOF XPD XPF XPT XSU XUA YER ZAR ZMW ZWG ZWL`.split(
    /\s+/u,
  ),
);

function isCurrencyLabelWord(word: string): boolean {
  const normalized = word.toLowerCase();
  return normalized === "rs" || ISO_CURRENCY_CODES.has(normalized.toUpperCase());
}

/** Start index of a currency label ending the text (trailing same-line spaces already removed). */
function trailingCurrencyLabelStart(text: string): number | undefined {
  const symbol = /\p{Sc}$/u.exec(text);
  if (symbol !== null) return symbol.index;
  const rs = /rs\.?$/iu.exec(text);
  if (rs !== null) {
    const start = rs.index;
    if (!LETTER_OR_MARK_BEFORE.test(text.slice(0, start))) return start;
  }
  const iso = /([\p{L}]{3})$/u.exec(text);
  if (
    iso !== null &&
    ISO_CURRENCY_CODES.has(iso[1]!.toUpperCase()) &&
    !LETTER_OR_MARK_BEFORE.test(text.slice(0, iso.index))
  ) {
    return iso.index;
  }
  return undefined;
}

/** End index of a currency label after leading same-line spaces in `after`. */
function leadingCurrencyLabelEnd(after: string): number | undefined {
  const leading = /^[ \t\u00A0]*/u.exec(after)![0];
  const offset = leading.length;
  const rest = after.slice(offset);
  const symbol = /^\p{Sc}/u.exec(rest);
  if (symbol !== null) return offset + symbol[0].length;
  const rs = /^rs\.?/iu.exec(rest);
  if (rs !== null) {
    const end = offset + rs[0].length;
    if (!LETTER_OR_MARK_AFTER.test(after.slice(end))) return end;
  }
  const iso = /^([\p{L}]{3})/u.exec(rest);
  if (iso !== null && ISO_CURRENCY_CODES.has(iso[1]!.toUpperCase())) {
    const end = offset + iso[0].length;
    if (!LETTER_OR_MARK_AFTER.test(after.slice(end))) return end;
  }
  return undefined;
}

/**
 * Whether text ends with the lead-in shape (d) accepts after a wording word: optional "is", ":" or
 * spaces before a code. A number immediately after it is a code the wording already claims.
 */
const CODE_WORDING_LEAD_IN =
  /(?:code|otp|passcode|mpin|tpin|pin|کوڈ|رمز)(?=$|[^\p{L}\p{N}\p{M}])(?:\s+is(?![\p{L}\p{N}\p{M}])\s*:?\s*|\s*:\s*|\s+)/giu;

function directlyAfterCodeWording(before: string): boolean {
  for (const match of before.matchAll(CODE_WORDING_LEAD_IN)) {
    const end = match.index + match[0].length;
    if (end === before.length && !hasWordBefore(before, match.index)) return true;
  }
  return false;
}

/**
 * Whether anything after a currency label makes the label belong to a following number instead.
 *
 * Punctuation and spaces are skipped, so "OTP 4821 Rs: 500" and "OTP 4821 Rs (500)" still see the
 * following 500; a line break, a letter or the end of the message lets the label protect the number
 * before it. A placeholder after the label is a number the first pass already removed.
 */
function labelFollowedByNumber(afterLabel: string, placeholderAfter: boolean): boolean {
  for (const character of afterLabel) {
    if (
      character === "\n" ||
      character === "\r" ||
      character === "\u2028" ||
      character === "\u2029"
    ) {
      return false;
    }
    if (/[\p{L}\p{M}]/u.test(character)) return false;
    if (/\p{Nd}/u.test(character)) return true;
  }
  return placeholderAfter;
}

/**
 * Whether a currency label next to a number actually labels that number.
 *
 * A label and its number have to be on the same line (space, tab or NBSP, never a newline), and a
 * label standing between two numbers protects neither: in "OTP 4821 PKR 4500" PKR belongs to the
 * following 4500, so 4821 is still redacted and 4500 is redacted too. A placeholder from the first
 * pass counts as a number on either side, and a number directly after code wording is never
 * protected by a label after it.
 */
function currencyAdjacent(
  segment: string,
  start: number,
  end: number,
  neighbors: SegmentNeighbors,
): boolean {
  const before = segment.slice(0, start).replace(/[ \t\u00A0]+$/u, "");
  const labelStart = trailingCurrencyLabelStart(before);
  if (labelStart !== undefined) {
    const beforeLabel = before.slice(0, labelStart).replace(/[ \t\u00A0]+$/u, "");
    const numberBeforeLabel =
      /\p{Nd}$/u.test(beforeLabel) || (beforeLabel === "" && neighbors.placeholderBefore);
    if (!numberBeforeLabel) return true;
  }
  if (directlyAfterCodeWording(segment.slice(0, start))) return false;
  const after = segment.slice(end);
  const labelEnd = leadingCurrencyLabelEnd(after);
  if (labelEnd === undefined) return false;
  return !labelFollowedByNumber(after.slice(labelEnd), neighbors.placeholderAfter);
}

function isGluedCurrencyAmount(token: string): boolean {
  const labelFirst = /^(\p{L}+)(\p{Nd}+)$/u.exec(token);
  if (labelFirst !== null) return isCurrencyLabelWord(labelFirst[1]!);
  const digitsFirst = /^(\p{Nd}+)(\p{L}+)$/u.exec(token);
  return digitsFirst !== null && isCurrencyLabelWord(digitsFirst[2]!);
}

function excludedCodeValue(
  segment: string,
  start: number,
  end: number,
  neighbors: SegmentNeighbors,
): boolean {
  const before = segment.slice(0, start);
  const after = segment.slice(end);
  if (/^[.,]\p{Nd}/u.test(after) || /\p{Nd}[.,]$/u.test(before)) return true;
  if (/^\/\p{Nd}/u.test(after) || /\p{Nd}\/$/u.test(before)) return true;
  if (/^:\p{Nd}/u.test(after) || /\p{Nd}:$/u.test(before)) return true;
  return currencyAdjacent(segment, start, end, neighbors);
}

function recordVerificationCode(counts: Map<SemanticRedactionKind, number>): string {
  counts.set("verification-code", (counts.get("verification-code") ?? 0) + 1);
  return placeholder("verification-code");
}

/** Shape (c): 4-5 digits split by single spaces or dashes, such as `4 8 2 1` or `48-21`. */
const SPLIT_DIGIT_CODE = /\p{Nd}+(?:[ \u2010-\u2015-]\p{Nd}+)+/gu;

function redactSplitDigitCodes(
  segment: string,
  neighbors: SegmentNeighbors,
  counts: Map<SemanticRedactionKind, number>,
): string {
  return segment.replace(SPLIT_DIGIT_CODE, (match: string, offset: number) => {
    const end = offset + match.length;
    if (hasWordBefore(segment, offset) || hasWordAfter(segment, end)) return match;
    const digits = [...match].filter((character) => /\p{Nd}/u.test(character)).length;
    if (digits < 4 || digits > 5) return match;
    if (excludedCodeValue(segment, offset, end, neighbors)) return match;
    return recordVerificationCode(counts);
  });
}

/** Shape (b): 4-12 letters and digits, dashes allowed inside the token, no spaces. */
const CODE_TOKEN = /[\p{L}\p{Nd}]+(?:[\u2010-\u2015-][\p{L}\p{Nd}]+)*/gu;

function redactCodeTokens(
  segment: string,
  neighbors: SegmentNeighbors,
  counts: Map<SemanticRedactionKind, number>,
): string {
  return segment.replace(CODE_TOKEN, (match: string, offset: number) => {
    const end = offset + match.length;
    const characters = [...match];
    const letters = characters.filter((character) => /\p{L}/u.test(character)).length;
    const digits = characters.filter((character) => /\p{Nd}/u.test(character)).length;
    const alphanumeric = letters + digits;
    if (letters > 0 && digits > 0) {
      // Shape (b): mixed letters and digits, 4-12 letters+digits in total.
      if (alphanumeric < 4 || alphanumeric > 12) return match;
      if (isGluedCurrencyAmount(match)) return match;
      return recordVerificationCode(counts);
    }
    if (letters > 0 || digits === 0) return match;
    // Shapes (a) and (c): 4-5 digits, with or without hyphen separators.
    if (digits < 4 || digits > 5) return match;
    if (excludedCodeValue(segment, offset, end, neighbors)) return match;
    return recordVerificationCode(counts);
  });
}

/** Shape (d): 4-10 uppercase letters directly after code/OTP/PIN/passcode and optional is or :. */
const LETTERS_ONLY_CODE =
  /(?:code|otp|passcode|mpin|tpin|pin|کوڈ|رمز)(?=$|[^\p{L}\p{N}\p{M}])(?:\s+is(?![\p{L}\p{N}\p{M}])\s*:?\s*|\s*:\s*|\s+)([A-Za-z]+(?:[\u2010-\u2015-][A-Za-z]+)*)(?![\p{L}\p{N}\p{M}])/giu;

function isLettersOnlyCode(candidate: string): boolean {
  if (!/^[A-Z]+(?:[\u2010-\u2015-][A-Z]+)*$/u.test(candidate)) return false;
  const letters = [...candidate].filter((character) => /\p{L}/u.test(character)).length;
  return letters >= 4 && letters <= 10;
}

function redactLettersOnlyCode(
  segment: string,
  counts: Map<SemanticRedactionKind, number>,
): string {
  return segment.replace(LETTERS_ONLY_CODE, (match: string, candidate: string, offset: number) => {
    if (hasWordBefore(segment, offset)) return match;
    // The wording match is case-insensitive; the code itself has to be uppercase.
    if (!isLettersOnlyCode(candidate)) return match;
    const prefix = match.slice(0, match.length - [...candidate].length);
    return prefix + recordVerificationCode(counts);
  });
}

function redactVerificationCodes(
  value: string,
  counts: Map<SemanticRedactionKind, number>,
): string {
  let current = outsidePlaceholders(value, (segment, neighbors) =>
    redactSplitDigitCodes(segment, neighbors, counts),
  );
  current = outsidePlaceholders(current, (segment, neighbors) =>
    redactCodeTokens(segment, neighbors, counts),
  );
  return outsidePlaceholders(current, (segment) => redactLettersOnlyCode(segment, counts));
}

/**
 * Truncates without splitting a placeholder in half.
 *
 * `[redacted:payment-` reads as if part of a card number survived. Cutting back to the start of an
 * unterminated placeholder keeps the disclosed text honest about what it contains.
 */
function truncateAt(value: string, limit: number): string {
  const cut = value.slice(0, limit);
  const opened = cut.lastIndexOf("[redacted:");
  return opened !== -1 && !cut.slice(opened).includes("]") ? cut.slice(0, opened) : cut;
}

function redact(
  field: FilterField,
  value: string,
  counts: Map<SemanticRedactionKind, number>,
  codesMentioned: boolean,
): string {
  const skipDigitRuns = field === "attributes.amount";
  const firstPass = value.replace(REDACTION_PATTERN, (match: string, ...rest: unknown[]) => {
    const groups = rest.at(-1) as Record<string, string | undefined>;
    if (skipDigitRuns && groups.digitRun !== undefined) return match;
    const kind = classifyMatch(groups);
    if (kind === undefined) return match;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    return placeholder(kind);
  });
  // Codes are redacted in subject and body only, after the first pass and outside its
  // placeholders. Adding them to REDACTION_PATTERN would either be eaten digit-by-digit by the
  // digit-run alternative or split card and phone numbers before they can be classified.
  if (!codesMentioned || (field !== "subject" && field !== "body")) return firstPass;
  return redactVerificationCodes(firstPass, counts);
}

function disclosableValue(field: FilterField, raw: unknown): string | undefined {
  // Mirrors the evaluator: a field that is absent, null, or not a string is not disclosed. Money
  // that is not an exact decimal string is a contract violation upstream, never a float to round.
  if (typeof raw !== "string") return undefined;
  const sanitized = raw.replace(CONTROL_CHARACTERS, "").trim();
  if (sanitized.length === 0) return undefined;
  if (field === "attributes.amount" && !EXACT_DECIMAL.test(sanitized)) {
    return placeholder("long-digit-sequence");
  }
  return sanitized;
}

/**
 * The fields a model clause always receives, whatever its stored allowlist names.
 *
 * A stored plan may have been compiled with only `sender` in its allowlist, and a model asked
 * whether a message from someone is about a deadline cannot answer from the sender alone. The
 * device path widens the request at build time instead of rewriting saved plans, so a rule already
 * on a phone gets the full context without a migration.
 */
export const MODEL_SEMANTIC_BASE_FIELDS: readonly FilterField[] = ["sender", "subject", "body"];

export type SemanticDisclosureOptions = {
  /** Add the model's base fields (sender, subject, body) to whatever the clause names. */
  includeModelBaseFields?: boolean;
};

/** The fields a clause would disclose with the given options, in canonical order. */
export function semanticDisclosureFields(
  clause: Pick<SemanticClause, "allowedFields">,
  options: SemanticDisclosureOptions = {},
): FilterField[] {
  const requested = new Set(clause.allowedFields);
  if (options.includeModelBaseFields === true) {
    for (const field of MODEL_SEMANTIC_BASE_FIELDS) requested.add(field);
  }
  return FIELD_ORDER.filter((field) => requested.has(field));
}

/**
 * Builds the minimized payload for one semantic clause.
 *
 * Only the clause's own `allowedFields` (plus the model's base fields when the caller asks for
 * them) are read. Each value is stripped of control characters, redacted, and bounded, and the
 * running total is bounded again across fields, so one clause discloses a fixed maximum regardless
 * of how large the source item is.
 *
 * The returned `redactions` carry a class and a count and never a value or an offset: the record
 * says an email address was removed from the body, not which one.
 */
export function minimizeSemanticDisclosure(
  clause: SemanticClause,
  item: Record<string, unknown>,
  options: SemanticDisclosureOptions = {},
): SemanticDisclosure {
  const requested = new Set(semanticDisclosureFields(clause, options));
  const codesMentioned = messageMentionsCodeWording(item);
  const fields: SemanticDisclosedField[] = [];
  const redactions: SemanticRedaction[] = [];
  let remaining = MAX_SEMANTIC_DISCLOSURE_CHARACTERS;

  for (const field of FIELD_ORDER) {
    if (!requested.has(field) || remaining === 0) continue;
    const value = disclosableValue(field, readFilterField(item, field));
    if (value === undefined) continue;

    const counts = new Map<SemanticRedactionKind, number>();
    // Redaction runs before truncation. Cutting first could split a card number across the
    // boundary, leaving a fragment that no longer matches and therefore is never removed.
    const redacted = redact(field, value, counts, codesMentioned);
    const limit = Math.min(MAX_SEMANTIC_FIELD_CHARACTERS, remaining);
    const bounded = redacted.length > limit ? truncateAt(redacted, limit) : redacted;
    if (bounded.length === 0) continue;

    remaining -= bounded.length;
    fields.push({ field, value: bounded, truncated: bounded.length < redacted.length });
    for (const [kind, count] of [...counts].sort(([left], [right]) => left.localeCompare(right))) {
      redactions.push({ field, kind, count });
    }
  }

  return semanticDisclosureSchema.parse({
    fields,
    disclosedFields: fields.map((entry) => entry.field),
    redactions,
  });
}

/**
 * Applies the clause's confidence threshold to a model answer.
 *
 * The decision is Relay's. A model that reports `match` below the threshold yields `undecided`, not
 * a match, so a low-confidence answer can never reach an automatic effect. `no-match` is subject to
 * the same threshold: an uncertain rejection is equally unusable as a decision.
 */
export function resolveSemanticDecision(
  clause: Pick<SemanticClause, "minimumConfidence">,
  evaluation: SemanticEvaluation,
): FilterDecision {
  return evaluation.confidence < clause.minimumConfidence ? "undecided" : evaluation.decision;
}
