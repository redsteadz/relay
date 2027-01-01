import type { DeviceSemanticConfig, FilterPlan } from "@relay/contracts";

import type { DeviceSemanticResult } from "@/lib/device-semantic";
import {
  deviceSemanticRefusalExplanation,
  evaluateDeviceSemanticClause,
} from "@/lib/device-semantic";
import { logMobileError } from "@/lib/observability";

import type { RulePreviewMessage } from "../api/ruleMessages";
import { previewFilterOutcomes } from "./filterPresentation";

export type RuleTryResult = {
  /** Ids of candidate messages that matched after both fixed checks and the model. */
  matchedIds: ReadonlySet<string>;
  /** One readable message per distinct model failure, for the notice under Try. */
  failures: string[];
};

type Evaluator = (
  clause: NonNullable<FilterPlan["semantic"]>,
  item: Record<string, unknown>,
  config: DeviceSemanticConfig,
) => Promise<DeviceSemanticResult>;

export type RuleTryListener = (
  message: RulePreviewMessage,
  result: DeviceSemanticResult,
) => Promise<void> | void;

/**
 * Runs the current rule against the messages on screen without saving or filing anything.
 *
 * Fixed checks decide first, exactly as the evaluator runs them. Anything left undecided is sent
 * to the configured model one message at a time; a refusal or an unsure answer is not a match.
 */
export async function tryRuleOnMessages(
  plan: FilterPlan,
  messages: readonly RulePreviewMessage[],
  config: DeviceSemanticConfig | undefined,
  evaluate: Evaluator = evaluateDeviceSemanticClause,
  options: { onEvaluated?: RuleTryListener } = {},
): Promise<RuleTryResult> {
  const outcomes = previewFilterOutcomes(plan, messages);
  const clause = plan.semantic;
  const matchedIds = new Set<string>();
  const failures = new Set<string>();

  await Promise.all(
    outcomes.map(async (outcome, index) => {
      if (outcome.decision === "match") {
        matchedIds.add(outcome.id);
        return;
      }
      if (outcome.decision !== "undecided" || clause === undefined) return;
      if (config === undefined) {
        failures.add("No model is set up on this phone.");
        return;
      }
      const message = messages[index];
      if (message === undefined) return;
      const result = await evaluate(clause, message.item, config);
      // A Try request leaves the phone just like a filing request, so it is recorded even when the
      // model fails or is unsure. A recording failure must not turn a completed Try into an error.
      if (options.onEvaluated !== undefined) {
        try {
          await options.onEvaluated(message, result);
        } catch (error: unknown) {
          logMobileError("filters.rule_try_result_unrecorded", error, {
            code: "RULE_TRY_RESULT_UNRECORDED",
            integration: "device-semantic",
            metadata: { disclosed: result.disclosure !== undefined },
            operation: "recordDeviceDisclosure",
          });
        }
      }
      if (result.decision === "match") {
        matchedIds.add(outcome.id);
        return;
      }
      if (result.refusal !== undefined) {
        failures.add(deviceSemanticRefusalExplanation(result.refusal));
        return;
      }
      if (result.decision !== "no-match") {
        failures.add("The model was not sure about at least one message.");
      }
    }),
  );

  return { failures: [...failures], matchedIds };
}
