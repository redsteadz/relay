import type { FilterCompilation, FilterPlan } from "@relay/contracts";
import type { FilterDecision } from "@relay/domain";
import { useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { Icon } from "react-native-paper";

import { AppText } from "@/components/ui";
import { BentoTag } from "@/features/inbox/components/bento/BentoTag";
import { useBentoScale } from "@/features/inbox/components/bento/bentoScale";
import type { BentoRowTag } from "@/features/inbox/models/archiveInboxPresentation";
import { fontFamilies, useRelayTheme } from "@/theme";

import {
  decisionLabel,
  describeFilterExpression,
  filterFieldLabel,
  partitionUnsupportedClauses,
  previewFilterOutcomes,
  semanticClauseFields,
  syntheticPreviewItems,
  type PreviewOutcome,
} from "../models/filterPresentation";

function outcomeTag(decision: FilterDecision): BentoRowTag {
  if (decision === "match") {
    return { icon: "check", key: "match", label: "Matches", tone: "mint" };
  }
  if (decision === "undecided") {
    return { icon: "brain", key: "undecided", label: decisionLabel(decision), tone: "butter" };
  }
  return { icon: "close", key: "no-match", label: decisionLabel(decision), tone: "sky" };
}

function PreviewCard({ children }: { children: ReactNode }) {
  const theme = useRelayTheme();
  const { bento, borders, radii, spacing } = theme.relay;
  return (
    <View
      style={{
        backgroundColor: bento.surface,
        borderColor: bento.line,
        borderRadius: radii.xl,
        borderWidth: borders.hairline,
        gap: spacing.md,
        padding: spacing.md,
      }}
    >
      {children}
    </View>
  );
}

/** What the compiled intent will do, as it compiles while the person types. */
export function BentoRuleCompiled({ compilation }: { compilation: FilterCompilation }) {
  const theme = useRelayTheme();
  const { bento, radii, sizes, spacing } = theme.relay;
  const scale = useBentoScale();
  const { plan, unsupportedClauses } = compilation;
  const lines = describeFilterExpression(plan.deterministic);
  const { modelDecided, notUsed } = partitionUnsupportedClauses(unsupportedClauses);

  return (
    <PreviewCard>
      <View style={{ gap: spacing.xs }}>
        <AppText
          style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
          variant="caption"
        >
          On this phone
        </AppText>
        {lines.length === 0 ? (
          <AppText style={{ color: bento.ink }} variant="body">
            No fixed checks. This rule is decided entirely by the model clause below.
          </AppText>
        ) : (
          <View style={{ gap: spacing.xxs }}>
            {lines.map((line, index) => (
              <AppText
                key={`${String(index)}-${line.text}`}
                style={[
                  line.kind === "group"
                    ? { color: bento.muted, fontFamily: fontFamilies.bodyStrong }
                    : { color: bento.ink, fontFamily: fontFamilies.mono },
                  { marginLeft: line.depth * spacing.lg },
                ]}
                variant={line.kind === "group" ? "caption" : "body"}
              >
                {line.kind === "group" ? line.text.toUpperCase() : line.text}
              </AppText>
            ))}
          </View>
        )}
        <AppText style={{ color: bento.muted }} variant="caption">
          These checks always run first and never contact a model.
        </AppText>
      </View>

      <View style={{ gap: spacing.xs }}>
        <AppText
          style={{ color: bento.muted, fontFamily: fontFamilies.bodyStrong }}
          variant="caption"
        >
          Model clause
        </AppText>
        {plan.semantic === undefined ? (
          <AppText style={{ color: bento.ink }} variant="body">
            None. This rule never asks a model.
          </AppText>
        ) : (
          <>
            <AppText style={{ color: bento.ink }} variant="body">
              {plan.semantic.question}
            </AppText>
            <AppText style={{ color: bento.muted }} variant="caption">
              {`Asked only when the checks above cannot decide, and only if a model is set up. It reads only these fields, with values redacted and bounded first. Confidence needed: ${Math.round(
                plan.semantic.minimumConfidence * 100,
              ).toString()}%.`}
            </AppText>
            <View style={[styles.tags, { gap: spacing.xs }]}>
              {semanticClauseFields(plan).map((field) => (
                <BentoTag
                  key={field}
                  tag={{
                    icon: "eye-outline",
                    key: field,
                    label: filterFieldLabel(field),
                    tone: "sky",
                  }}
                />
              ))}
            </View>
          </>
        )}
      </View>

      {modelDecided.length === 0 ? null : (
        <View style={{ gap: spacing.sm }}>
          {modelDecided.map((clause) => (
            <View
              key={clause.text}
              style={{
                backgroundColor: bento.surfaceSoft,
                borderRadius: radii.lg,
                flexDirection: "row",
                gap: spacing.sm,
                padding: spacing.sm,
              }}
            >
              <Icon color={bento.muted} size={scale(sizes.icon.sm)} source="brain" />
              <AppText style={{ color: bento.ink, flex: 1 }} variant="caption">
                {`The model decides "${clause.text}".`}
              </AppText>
            </View>
          ))}
        </View>
      )}

      {notUsed.length === 0 ? null : (
        <View style={{ gap: spacing.sm }}>
          {notUsed.map((clause) => (
            <View
              key={clause.text}
              style={{
                backgroundColor: bento.coral,
                borderRadius: radii.lg,
                flexDirection: "row",
                gap: spacing.sm,
                padding: spacing.sm,
              }}
            >
              <Icon color={bento.coralInk} size={scale(sizes.icon.sm)} source="alert-outline" />
              <AppText style={{ color: bento.coralInk, flex: 1 }} variant="caption">
                {`"${clause.text}" was not used. ${clause.detail}`}
              </AppText>
            </View>
          ))}
        </View>
      )}
    </PreviewCard>
  );
}

function OutcomeRow({ outcome }: { outcome: PreviewOutcome }) {
  const theme = useRelayTheme();
  const { bento, spacing } = theme.relay;
  return (
    <View style={{ gap: spacing.xs }}>
      <View style={[styles.outcomeHead, { gap: spacing.sm }]}>
        <AppText
          style={{ color: bento.ink, flexShrink: 1, fontFamily: fontFamilies.bodyStrong }}
          variant="label"
        >
          {outcome.label}
        </AppText>
        <BentoTag tag={outcomeTag(outcome.decision)} />
      </View>
      {outcome.matchedFields.length === 0 ? null : (
        <AppText style={{ color: bento.muted }} variant="caption">
          Matched on {outcome.matchedFields.map(filterFieldLabel).join(", ")}.
        </AppText>
      )}
      {outcome.disclosure === undefined ? null : (
        <View style={{ gap: spacing.xxs }}>
          <AppText style={{ color: bento.muted }} variant="caption">
            If a model resolves this, it would see:
          </AppText>
          {outcome.disclosure.fields.map((field) => (
            <AppText
              key={field.field}
              style={{ color: bento.ink, fontFamily: fontFamilies.mono }}
              variant="caption"
            >
              {`${filterFieldLabel(field.field)}: ${field.value}${field.truncated ? " …(cut)" : ""}`}
            </AppText>
          ))}
          <AppText style={{ color: bento.muted }} variant="caption">
            {outcome.disclosure.redactions.length === 0
              ? "Nothing needed redacting in this item."
              : `Removed first: ${outcome.disclosure.redactions
                  .map(
                    (redaction) =>
                      `${String(redaction.count)} ${redaction.kind.replaceAll("-", " ")} from ${filterFieldLabel(redaction.field).toLowerCase()}`,
                  )
                  .join("; ")}.`}
          </AppText>
        </View>
      )}
    </View>
  );
}

/** A dry run against three made-up items. Never contacts a model and never acts. */
export function BentoRuleDryRun({ plan }: { plan: FilterPlan }) {
  const theme = useRelayTheme();
  const { bento, spacing } = theme.relay;
  const outcomes = useMemo(() => previewFilterOutcomes(plan, syntheticPreviewItems), [plan]);
  return (
    <PreviewCard>
      <AppText style={{ color: bento.muted }} variant="caption">
        Preview only. Nothing is sent to a model and nothing is filed.
      </AppText>
      <View style={{ gap: spacing.md }}>
        {outcomes.map((outcome) => (
          <OutcomeRow key={outcome.id} outcome={outcome} />
        ))}
      </View>
    </PreviewCard>
  );
}

const styles = StyleSheet.create({
  outcomeHead: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
  },
  tags: { alignItems: "center", flexDirection: "row", flexWrap: "wrap" },
});
