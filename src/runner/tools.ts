import { PrCheckDecision } from "./pr-delivery/check-decision.ts"
import { completionContracts, type CompletionTool } from "./task-completion.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import { tolerantJsonSchema } from "../legacy-fields.ts"
import { nativeWorkerOptions } from "./catalog.ts"
import { InspectPlanInput, inspectPlan } from "./inspection.ts"
import {
  ArchitectContinuityInput,
  CommandInput,
  PlanSubmissionInput,
  planCommandRequiredFields,
} from "./schema.ts"
import type { TaskRuntime } from "./runtime.ts"
import { TakeoverInput, WorkerHandoffInput } from "./takeover.ts"
import {
  IntegrationReviewInput,
  IntegrationReviewReportInputSchema,
  IntegrationReviewReportSchema,
} from "./integration-review/contract.ts"
import type { PlanSubmitCommit } from "./store.ts"

const WorkerCatalogInput = z.strictObject({ agentID: z.string().min(1).max(200).optional() })

/** Submits a plan and captures its repository map: the body of `lz-submit-plan`, shared with tasking a stored plan. */
export async function submitPlanReceipt(
  runtime: Pick<TaskRuntime, "submitPlan">,
  onPlanSubmitted: ((planID: string, sessionID: string) => Promise<unknown>) | undefined,
  input: unknown,
  sessionID: string,
  beforeCommit?: PlanSubmitCommit,
): Promise<unknown> {
  const receipt = await runtime.submitPlan(input, sessionID, beforeCommit)
  const planID = (receipt as { planID?: unknown }).planID
  // Best effort: the first worker read captures the map if this does not.
  if (typeof planID === "string") await onPlanSubmitted?.(planID, sessionID).catch(() => undefined)
  return receipt
}

export function registerRunnerTools(
  ctx: Plugin.Context,
  runtime: TaskRuntime,
  /** Captures the plan's repository map, so its workers share the map as of submission. */
  onPlanSubmitted?: (planID: string, sessionID: string) => Promise<unknown>,
) {
  const commandInput = tolerantJsonSchema(CommandInput)
  commandInput.allOf = Object.entries(planCommandRequiredFields).map(([action, required]) => ({
    if: { properties: { action: { const: action } }, required: ["action"] },
    then: { required },
  }))
  const actionUsage = Object.entries(planCommandRequiredFields)
    .map(([action, fields]) => `${action} (${fields.join(", ")})`)
    .join("; ")
  return ctx.tool.transform((editor) => {
    for (const definition of [
      ...Object.entries(completionContracts).map(([name, schema]) => ({
        name,
        schema: name === "lz-complete-architect-task" ? z.union([schema, PrCheckDecision]) : schema,
        description:
          (name === "lz-complete-architect-task"
            ? "For a PR Watch CI failure, record the published fix, request an Auditor, or request a Verifier with actionID, taskID, commit, summary and outcome. "
            : "") +
          "Submit the work and required evidence. On commit-bound assignments, name every task-owned changed path in commitPaths even if you already committed it; name workspace-owned dirt in leaveUncommittedPaths. Supply a Conventional Commit commitMessage when selected dirty edits need a candidate commit. The runtime checks committed work against this attempt's assigned base and preserves unrelated dirt. If unrelated commits moved the workspace, keep the candidate and ask the Architect to resolve or replan; do not reset or cherry-pick. Follow the response: address a failed check, supply the requested self-evaluation packet, or revise it. End the turn when the tool instructs you to end.",
        run: (
          input: unknown,
          sessionID: string,
          agent: string,
          assistantID: string,
          signal: AbortSignal,
          callID: string,
        ) =>
          runtime.submitTaskResult(
            name as CompletionTool,
            input,
            sessionID,
            agent,
            assistantID,
            signal,
            callID,
          ),
      })),
      {
        name: "lz-submit-plan",
        description:
          "Persist a versioned task dependency plan referencing existing exact task revisions. `workerModel` is an optional exact user-selected native route; leave the node persona unset for runtime specialist selection unless the user requests a specific persona. Use priority for dispatch order (1 is top, 0 is none, larger integers are lower) and afterPlans for integration prerequisites. Overlapping scopes serialize in a shared checkout or for the same enrolled integration target; distinct enrolled isolated targets may overlap. Resolve duplicate candidates with an explicit relation. Submitting admits the plan and the scheduler runs its tasks, with no separate run command; set draft true only to save it without admitting (run it later with lz-plan-command run). Stable requestID is mandatory for safe retries.",
        schema: PlanSubmissionInput,
        run: (input: unknown, sessionID: string) =>
          submitPlanReceipt(runtime, onPlanSubmitted, input, sessionID),
      },
      {
        name: "lz-plan-command",
        description: `Control a plan using a stable requestID, planID and action. Required fields by action: ${actionUsage}. Task resume uses taskID and the latest attemptID; resume without taskID re-runs the combined check. For amend-scope supply the intended scope additions, removals or replacement. Read current IDs, artifact and available actions with lz-inspect-plan.`,
        schema: CommandInput,
        run: (input: unknown, sessionID: string) => runtime.command(input, sessionID),
      },
      {
        name: "lz-integration-review",
        description:
          "Architect-only control of the managed Auditor review that `lz-plan-command` integrated requires. Stage the accepted task, batch or plan artifact for its target branch, then start it; the runtime runs the Auditor and notifies you when it reports or stops. Resume asks for another round with your reason as its instructions; reject declines it. Inspect returns findings, fixes, check coverage, problems and history. Merge the final commit, then record `integrated`: that reason is the final judgment.",
        schema: IntegrationReviewInput,
        run: (input: unknown, sessionID: string) => runtime.integrationReview(input, sessionID),
      },
      {
        name: "lz-report-integration-review",
        description:
          "Auditor only, in a managed integration review session: record this round's findings, fixes, check results and final commit. Earlier rounds' findings and fixes stay recorded; report what changed.",
        schema: IntegrationReviewReportInputSchema,
        run: (
          input: unknown,
          sessionID: string,
          _agent: string,
          assistantID: string,
          signal: AbortSignal,
          callID: string,
        ) => runtime.integrationReviewReport(input, sessionID, assistantID, callID, signal),
      },
      {
        name: "lz-request-handoff",
        description:
          "Take a task over from its worker: tells the worker, waits up to 5 minutes for its handoff, stops it, and returns the handoff, workspace, commits and uncommitted paths.",
        schema: TakeoverInput,
        run: (input: unknown, sessionID: string) => runtime.takeover(input, sessionID),
      },
      {
        name: "lz-takeover-handoff",
        description:
          "Worker only, after a takeover notice: hand your task to the Architect in one call. Plain text: done, remaining, workspace state, struggled with, tried. Then end your turn.",
        schema: WorkerHandoffInput,
        run: (input: unknown, sessionID: string) => runtime.takeoverHandoff(input, sessionID),
      },
      {
        name: "lz-inspect-plan",
        description:
          "Inspect plans, read-only. Without a view: all project plans, or one plan by planID, compact: IDs, title/objective, state/version/reason, model, schedule, node states and waiting reasons, attempt/effect/outcome counts, check exit status; no policies, transcripts or check output. full=true adds troubleshooting detail: the latest retained verification per task and the activity, evidence and delivery history, newest `limit` rows (default 200, max 1000) oldest-first; pass `paging.<list>.next` back as activityBefore, evidenceBefore or deliveryBefore for the next older page (null when exhausted). The compact all-plans list returns `limit` plans per page (default 200) in display order: when `paging.plans.more` is true the list is not complete, so pass `paging.plans.next` back as plansAfter until it is false. Without a planID, full=true pages the project's plans in display order: `limit` plans per page (default 25), pass `paging.plans.next` back as plansAfter for the next page (null on the last); the audit and delegated-agent capacity ride on the first page only. Commands, output, paths, private reasons and environment contents are redacted. view='journal' with planID pages the plan's Architect source journal (limit 1-100, default 50; pass nextCursor back): metadata-only session/message references, no message bodies, no proof of transcript completeness or native consumption; a cursor stays valid until that plan's journal changes. view='source-messages' with planID, sourceSessionID and up to 10 journaled messageIDs fetches those original messages with secrets and URLs redacted and metadata, reasoning, tools and attachments omitted. Inspection never acknowledges or advances anything.",
        schema: InspectPlanInput,
        run: async (input: unknown, sessionID?: string) => {
          const parsed = InspectPlanInput.parse(input)
          if ("view" in parsed) {
            if (parsed.view === "source-messages")
              return runtime.inspectArchitectSourceMessages(parsed, sessionID ?? "")
            return inspectPlan(runtime.store, parsed)
          }
          return inspectPlan(
            runtime.store,
            parsed,
            await runtime.delegatedAgentCapacity.inspectionSnapshot(),
          )
        },
      },
      {
        name: "lz-record-architect-continuity",
        description:
          "Replace the active Architect owner session's durable continuity checkpoint with exact, still-relevant decisions and unresolved questions from the conversation. This is authored structured state, not a transcript summary. Call after material decisions or changes to open questions; use empty arrays to explicitly record that none remain.",
        schema: ArchitectContinuityInput,
        run: (input: unknown, sessionID: string) =>
          runtime.recordArchitectContinuity(sessionID, input),
      },
      {
        name: "lz-worker-catalog",
        description:
          "Read the live native OpenCode model catalog and one native agent's exact configured route, listed prices, variants and capability metadata to advise the user. Pass agentID to inspect a selected custom worker; omission uses implementor. Informational only: does not infer a ranking, validate or change a route, or launch model inference.",
        schema: WorkerCatalogInput,
        run: (input: unknown, _sessionID: string) =>
          nativeWorkerOptions(ctx, WorkerCatalogInput.parse(input).agentID),
      },
    ]) {
      editor.add({
        name: definition.name,
        description: definition.description,
        input:
          definition.name === "lz-plan-command"
            ? commandInput
            : tolerantJsonSchema(definition.schema),
        options: { codemode: true, permission: definition.name },
        execute: (input, call) =>
          ctx.permission
            .assert({
              sessionID: call.sessionID,
              agent: call.agent,
              action: definition.name,
              resources: ["*"],
            })
            .pipe(
              Effect.flatMap(() =>
                Effect.tryPromise({
                  try: async (signal) => {
                    if (
                      call.agent !== "architect" &&
                      [
                        "lz-submit-plan",
                        "lz-plan-command",
                        "lz-integration-review",
                        "lz-record-architect-continuity",
                        "lz-request-handoff",
                      ].includes(definition.name)
                    )
                      throw new Error("Plan orchestration is restricted to Architect")
                    const output = await definition.run(
                      input,
                      call.sessionID,
                      call.agent,
                      call.messageID,
                      signal,
                      call.id,
                    )
                    return { content: JSON.stringify(output) }
                  },
                  catch: (error) =>
                    new Tool.Error({
                      message: error instanceof Error ? error.message : String(error),
                    }),
                }),
              ),
            ),
      })
    }
  })
}
