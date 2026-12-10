import { currentAgentID } from "../agents/names.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import type { TaskRepository } from "../storage.ts"
import type { GambitService } from "../gambits/service.ts"
import { tolerantJsonSchema } from "../legacy-fields.ts"
import { PlanningAgentId, PlanningResult } from "../planning/contract.ts"
import { PLANNING_COMPLETION_TOOL } from "../planning/register.ts"
import { planningCompletionIsActive, validatePlanningCompletion } from "../planning/reviews.ts"
import { timedHooks } from "../diagnostics/stall-probe.ts"
import type { CompletionJevJudge, CompletionJevRole } from "./completion-jev.ts"
import { SelfEvaluationPacket } from "./completion-packet.ts"
import { roleCompletionOperation, submitRoleCompletion } from "./role-completion.ts"
import type { RunnerHost } from "./host.ts"
import { BuilderWorkSchema } from "../gambits/candidate.ts"

type NativeCompletionInput = { inputID: string; restartInputs: readonly string[] }

export function resolveRoleCompletionBinding(
  repository: Pick<TaskRepository, "read">,
  native: NativeCompletionInput,
  sessionID: string,
  role: CompletionJevRole,
) {
  const inputs = [native.inputID, ...native.restartInputs]
  return repository.read((db) => {
    for (const inputID of inputs) {
      const operationID = roleCompletionOperation(db, sessionID, inputID, role)
      if (operationID) return { operationID, inputID }
    }
    return undefined
  })
}

export function registerResearchCompletion(
  ctx: Pick<Plugin.Context, "tool" | "permission" | "session">,
  repository: TaskRepository,
  host: RunnerHost,
  gambits: GambitService,
  planning: { checkIdleSubmission: (sessionID: string) => Promise<unknown> },
  judge: CompletionJevJudge,
) {
  async function submit(
    name: string,
    input: unknown,
    call: { agent: string; sessionID: string; messageID: string; id: string },
    signal: AbortSignal,
  ) {
    const agent = currentAgentID(String(call.agent))
    const role =
      name === PLANNING_COMPLETION_TOOL
        ? PlanningAgentId.options.find((id) => id === agent)
        : agent === "gambit-builder"
          ? "gambitBuilder"
          : undefined
    if (!role) throw new Error("This tool belongs to the assigned research agent.")
    const sessionID = String(call.sessionID)
    const native = await host.completionInput?.(sessionID, call.messageID)
    if (!native)
      throw new Error("The native assistant message does not belong to the current input.")
    const binding = resolveRoleCompletionBinding(repository, native, sessionID, role)
    if (!binding) throw new Error("No research assignment owns this session and native input.")
    const key = {
      operationID: binding.operationID,
      inputID: binding.inputID,
      assistantID: String(call.messageID),
      callID: String(call.id),
    }
    const submission = input as { work?: unknown; selfEvaluation?: unknown }
    const args = {
      key,
      sessionID,
      submission,
      judge,
      signal,
      currentInput: async () => {
        const observed = await host.completionInput?.(sessionID, call.messageID)
        if (!observed) return undefined
        const current = resolveRoleCompletionBinding(repository, observed, sessionID, role)
        return current?.operationID === binding.operationID ? current.inputID : undefined
      },
    }
    const result =
      role === "gambitBuilder"
        ? await gambits.submitCompletion(args)
        : await submitRoleCompletion({
            ...args,
            repository,
            role,
            active: (db) => planningCompletionIsActive(db, binding.operationID),
            validate: (work) => validatePlanningCompletion(work, role),
          })
    return { content: JSON.stringify(result) }
  }
  return Effect.gen(function* () {
    yield* ctx.tool.transform((editor) => {
      for (const [name, work] of [
        [PLANNING_COMPLETION_TOOL, PlanningResult],
        ["lz-complete-gambit-builder", BuilderWorkSchema],
      ] as const) {
        // One object taking either key, so a call may carry the work, the packet, or both: the
        // runtime consumes the packet only after the work passes its checks.
        const schema = z.strictObject({
          work: work.optional(),
          selfEvaluation: SelfEvaluationPacket.optional(),
        })
        editor.add({
          name,
          description:
            "Submit the result in work first. The tool checks it and then requires a self-evaluation packet in selfEvaluation — worked, wentWrong, struggled and recommendations — either included with the work or in the next call when the tool asks. The assignment passes only when the tool reports passed; follow each response and end the turn only when it tells you to end.",
          input: tolerantJsonSchema(schema),
          options: { codemode: true, permission: name },
          execute: (input, call) =>
            ctx.permission
              .assert({
                sessionID: call.sessionID,
                agent: call.agent,
                action: name,
                resources: ["*"],
              })
              .pipe(
                Effect.flatMap(() =>
                  Effect.tryPromise({
                    try: (signal) => submit(name, input, call, signal),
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
    yield* timedHooks(ctx.session, "session").hook("experimental.idle", (idle) =>
      Effect.promise(async () => {
        if (idle.background.length) return
        const role = repository.read(
          (db) =>
            db
              .query<{ role: string }, [string]>(
                "SELECT role FROM runner_role_completions WHERE sessionID=? LIMIT 1",
              )
              .get(idle.sessionID)?.role,
        )
        if (role === "gambitBuilder") await gambits.checkIdleSubmission(idle.sessionID)
        else if (role) await planning.checkIdleSubmission(idle.sessionID)
      }),
    )
  })
}
