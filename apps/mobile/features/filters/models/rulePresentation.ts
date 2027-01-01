import type { FilterRuleVersion } from "@relay/contracts";

import {
  archiveAppIdentity,
  type BentoAppIdentity,
} from "@/features/inbox/models/archiveInboxPresentation";

import { applicationIdsInPlan } from "./filterPresentation";
import { ruleConditionFromRevision } from "./ruleBuilder";

/** The app packages a rule row should draw icons for. */
export function ruleApplicationIds(revision: FilterRuleVersion): string[] {
  const condition = ruleConditionFromRevision(revision);
  if (condition.kind === "apps") return [...condition.applicationIds];
  return applicationIdsInPlan(revision.plan);
}

/** One real app tile for a package picked in the builder or named by an older rule. */
export function ruleAppIdentity(
  packageName: string,
  labels: ReadonlyMap<string, string>,
): BentoAppIdentity {
  const label = labels.get(packageName) ?? "";
  return archiveAppIdentity(
    {
      appLabel: label,
      applicationId: packageName,
      category: null,
      sourceKind: "notification",
    },
    labels,
    undefined,
  );
}

/** The words that describe what a rule asks, for the editor and the privacy sheet. */
export function ruleConditionText(revision: FilterRuleVersion): string {
  const condition = ruleConditionFromRevision(revision);
  return condition.kind === "apps" ? condition.sentence : condition.intent;
}
