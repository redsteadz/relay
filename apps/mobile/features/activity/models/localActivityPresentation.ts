import type {
  FilterRuleVersion,
  NotificationSilenceDecision,
  NotificationSilenceOutcome,
} from "@relay/contracts";

import type { BentoColorTone } from "@/features/inbox/components/bento/bentoColors";
import type { BentoRowTag } from "@/features/inbox/models/archiveInboxPresentation";
import { deviceDisclosureView } from "@/features/privacy/models/deviceDisclosurePresentation";
import { decisionLabel as silenceDecisionLabel } from "@/features/silence/models/silencePresentation";
import type { StoredDeviceDisclosure } from "@/lib/local-store";

import type { ActivityEntry } from "./activityPresentation";

export type ActivityKind = "action" | "error" | "model" | "quiet" | "retention" | "rule" | "source";

export type ActivityFilterKey = "all" | ActivityKind;

export type ActivityFilter = { key: ActivityFilterKey; label: string };

export type BentoActivityEntry = {
  detail: string;
  fields?: readonly string[];
  icon: string;
  id: string;
  kind: ActivityKind;
  note?: string | undefined;
  occurredAt: string;
  tags?: readonly BentoRowTag[];
  title: string;
  tone: BentoColorTone;
};

/** The filter row in Bento order, with hosted-only kinds appended when they exist. */
export const BASE_ACTIVITY_FILTERS: readonly ActivityFilter[] = [
  { key: "all", label: "All" },
  { key: "action", label: "Actions" },
  { key: "rule", label: "Rules" },
  { key: "model", label: "Model" },
  { key: "quiet", label: "Quiet" },
  { key: "error", label: "Errors" },
];

const HOSTED_EXTRA_FILTERS: Readonly<Record<"retention" | "source", ActivityFilter>> = {
  retention: { key: "retention", label: "Retention" },
  source: { key: "source", label: "Sources" },
};

export function activityFiltersFor(entries: readonly BentoActivityEntry[]): ActivityFilter[] {
  const filters = [...BASE_ACTIVITY_FILTERS];
  for (const kind of ["retention", "source"] as const) {
    if (entries.some((entry) => entry.kind === kind)) filters.push(HOSTED_EXTRA_FILTERS[kind]);
  }
  return filters;
}

function decisionTag(decision: string): BentoRowTag {
  if (decision === "match") {
    return { icon: "check", key: "decision", label: "Matched", tone: "mint" };
  }
  if (decision === "no-match") {
    return { icon: "close", key: "decision", label: "No match", tone: "sky" };
  }
  return { icon: "help", key: "decision", label: "Not sure", tone: "butter" };
}

/**
 * Model calls the phone made, from the disclosure rows. Failures are Errors; the rest are Model.
 *
 * Each entry names the rule it was asked for, because "a rule checked by your model" beside a
 * model and a host does not say which rule kept waiting or sent the fields.
 */
export function modelActivityEntries(
  disclosures: readonly StoredDeviceDisclosure[],
  ruleNames: ReadonlyMap<string, string> = new Map(),
): BentoActivityEntry[] {
  return disclosures.map((row) => {
    const view = deviceDisclosureView(row);
    const ruleName = row.filter_rule_id === null ? undefined : ruleNames.get(row.filter_rule_id);
    if (row.failure_reason !== null) {
      return {
        detail: view.failureMessage ?? "The model did not answer.",
        ...(view.fields.length === 0 ? {} : { fields: view.fields }),
        icon: "alert-circle-outline",
        id: `model-error-${row.id}`,
        kind: "error",
        note: view.sent ? `${view.model} · ${view.hostLabel}` : "No request left this phone.",
        occurredAt: row.created_at,
        tags: [{ icon: "alert-outline", key: "error", label: "Model error", tone: "coral" }],
        title: ruleName === undefined ? "Model error" : `${ruleName}: model error`,
        tone: "coral",
      };
    }
    return {
      detail: `${view.model} · ${view.hostLabel}`,
      ...(view.fields.length === 0 ? {} : { fields: view.fields }),
      icon: "brain",
      id: `model-${row.id}`,
      kind: "model",
      note: "Field names only. Prompts and message text are never recorded.",
      occurredAt: row.created_at,
      tags: [decisionTag(row.decision)],
      title: ruleName === undefined ? view.purpose : `${ruleName} · model call`,
      tone: "lilac",
    };
  });
}

/** A plain-language verb for a saved rule revision, inferred from the previous version. */
function ruleRevisionTitle(
  revision: FilterRuleVersion,
  previous: FilterRuleVersion | undefined,
): string {
  if (previous === undefined) return "Rule created";
  if (previous.enabled && !revision.enabled) return "Rule paused";
  if (!previous.enabled && revision.enabled) return "Rule enabled";
  return "Rule edited";
}

/** Every saved rule revision, newest first after the shared sort. */
export function ruleActivityEntries(revisions: readonly FilterRuleVersion[]): BentoActivityEntry[] {
  const ordered = [...revisions].sort((left, right) => {
    if (left.seriesId !== right.seriesId) return left.seriesId.localeCompare(right.seriesId);
    return left.version - right.version;
  });
  const previousBySeries = new Map<string, FilterRuleVersion>();
  return ordered.map((revision) => {
    const previous = previousBySeries.get(revision.seriesId);
    previousBySeries.set(revision.seriesId, revision);
    return {
      detail: `${revision.name} · v${String(revision.version)}`,
      icon: "tune-variant",
      id: `rule-${revision.id}`,
      kind: "rule",
      occurredAt: revision.createdAt,
      tags: [
        {
          icon: "tag-outline",
          key: "version",
          label: `v${String(revision.version)}`,
          tone: "sky",
        },
      ],
      title: ruleRevisionTitle(revision, previous),
      tone: "sky",
    };
  });
}

const QUIET_TONES: Readonly<Record<NotificationSilenceDecision, BentoColorTone>> = {
  "awaiting-model": "butter",
  declined: "butter",
  dismissed: "coral",
  "no-longer-posted": "neutral",
  "no-match": "neutral",
  snoozed: "mint",
  "would-dismiss": "butter",
  "would-snooze": "butter",
};

const QUIET_ICONS: Readonly<Record<NotificationSilenceDecision, string>> = {
  "awaiting-model": "brain",
  declined: "bell-off-outline",
  dismissed: "bell-off-outline",
  "no-longer-posted": "bell-outline",
  "no-match": "bell-outline",
  snoozed: "clock-outline",
  "would-dismiss": "eye-outline",
  "would-snooze": "eye-outline",
};

/** Quieting verdicts the phone recorded, including dry-run ones. */
export function quietActivityEntries(
  outcomes: readonly NotificationSilenceOutcome[],
): BentoActivityEntry[] {
  return outcomes.map((outcome) => ({
    detail: outcome.subject ?? "A notification",
    icon: QUIET_ICONS[outcome.decision],
    id: `quiet-${outcome.envelopeId}-${outcome.decidedAt}`,
    kind: "quiet",
    occurredAt: outcome.decidedAt,
    title: silenceDecisionLabel(outcome.decision),
    tone: QUIET_TONES[outcome.decision],
  }));
}

/** Older server-side timeline rows, restyled for the Lagoon screen when signed in. */
export function serverActivityEntries(entries: readonly ActivityEntry[]): BentoActivityEntry[] {
  return entries.map((entry) => {
    if (entry.kind === "action") {
      return {
        detail: `${entry.statusLabel} · ${entry.detail}`,
        icon: entry.icon,
        id: `server-${entry.id}`,
        kind: "action",
        ...(entry.problem === undefined ? {} : { note: entry.problem }),
        occurredAt: entry.occurredAt,
        tags: [
          {
            icon: "gesture-tap-button",
            key: "status",
            label: entry.statusLabel,
            tone: entry.status === "failed" ? "coral" : "neutral",
          },
        ],
        title: entry.title,
        tone: "blue",
      };
    }
    if (entry.kind === "disclosure") {
      return {
        detail: `${entry.provider} · ${entry.model}`,
        fields: entry.fields,
        icon: "brain",
        id: `server-${entry.id}`,
        kind: "model",
        note: "Field names and purpose only. The prompt and the source content are never recorded.",
        occurredAt: entry.occurredAt,
        title: entry.title,
        tone: "lilac",
      };
    }
    return {
      detail: entry.detail,
      icon: entry.icon,
      id: `server-${entry.id}`,
      kind: entry.kind,
      occurredAt: entry.occurredAt,
      title: entry.title,
      tone: entry.kind === "rule" ? "sky" : "neutral",
    };
  });
}

/** Merges local records into one newest-first timeline, stable on equal timestamps. */
export function mergeActivityEntries(
  ...groups: readonly (readonly BentoActivityEntry[])[]
): BentoActivityEntry[] {
  const entries = groups.flat();
  return entries.sort((left, right) => {
    const leftTime = Date.parse(left.occurredAt);
    const rightTime = Date.parse(right.occurredAt);
    const leftValid = !Number.isNaN(leftTime);
    const rightValid = !Number.isNaN(rightTime);
    if (!leftValid || !rightValid) {
      if (leftValid) return -1;
      if (rightValid) return 1;
      return left.id < right.id ? -1 : 1;
    }
    if (leftTime !== rightTime) return rightTime - leftTime;
    return left.id < right.id ? -1 : 1;
  });
}

export function filterActivityEntries(
  entries: readonly BentoActivityEntry[],
  filter: ActivityFilterKey,
): readonly BentoActivityEntry[] {
  return filter === "all" ? entries : entries.filter((entry) => entry.kind === filter);
}

export type ActivityDay<T extends { occurredAt: string } = BentoActivityEntry> = {
  day: string;
  entries: readonly T[];
};

function sameDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

export function activityDayLabel(iso: string, now: Date): string {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return "Undated";
  if (sameDay(value, now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(value, yesterday)) return "Yesterday";
  return value.toDateString();
}

export function groupBentoActivityByDay<T extends { occurredAt: string }>(
  entries: readonly T[],
  now: Date = new Date(),
): readonly ActivityDay<T>[] {
  const days: { day: string; entries: T[] }[] = [];
  for (const entry of entries) {
    const day = activityDayLabel(entry.occurredAt, now);
    const current = days[days.length - 1];
    if (current !== undefined && current.day === day) current.entries.push(entry);
    else days.push({ day, entries: [entry] });
  }
  return days;
}

/** A clear count for each filter chip, so "All" and "Errors" are not guessed at. */
export function activityCounts(
  entries: readonly BentoActivityEntry[],
): ReadonlyMap<ActivityFilterKey, number> {
  const counts = new Map<ActivityFilterKey, number>([["all", entries.length]]);
  for (const entry of entries) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  return counts;
}
