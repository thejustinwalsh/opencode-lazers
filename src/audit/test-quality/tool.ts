import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import type { ProofWorkspace } from "../../projects/profile-proof.ts"
import { activeProfile } from "../../projects/profile-store.ts"
import type { TaskRepository } from "../../storage.ts"
import { AuditScanOutput } from "../contract.ts"
import type { AuditHistory } from "../history.ts"
import { runTestQualityAudit, testQualityScratch } from "./run.ts"

const text = z.string().min(1)
const range = z.tuple([z.int().positive(), z.int().positive()])

const TestQualityToolInput = z.strictObject({
  files: z.array(text).min(1).describe("root-relative source files to mutate"),
  lines: z
    .record(z.string(), z.array(range))
    .optional()
    .describe("per file, 1-based inclusive line ranges that keep mutants"),
  operators: z.array(text).optional().describe("Fallow operator names; default set when omitted"),
  checkID: text.optional().describe("profile verify entry that runs the tests"),
  testTargets: z.array(text).optional().describe("paths appended to that command"),
  maxMutants: z.int().positive().max(500).default(40),
  requestID: text.optional(),
  taskID: text.optional(),
  phase: z.enum(["baseline", "follow-up", "inspection"]).optional(),
  baselineRunID: z.uuid().optional(),
})

/**
 * Runs `work` and, when the tool call is interrupted, aborts it and waits until it has settled:
 * the run's own `finally` stops the test processes, restores the sources, removes the worktree
 * and finishes the history record before the interruption completes. `Effect.tryPromise` alone
 * aborts the signal and returns at once, leaving that cleanup unobserved.
 */
function settledOnInterrupt<A>(work: (signal: AbortSignal) => Promise<A>) {
  return Effect.callback<A, Tool.Error>((resume) => {
    const controller = new AbortController()
    const running = Promise.resolve().then(() => work(controller.signal))
    running.then(
      (value) => resume(Effect.succeed(value)),
      (error: unknown) => resume(Effect.fail(new Tool.Error({ message: String(error) }))),
    )
    return Effect.promise(async () => {
      controller.abort(new Error("tool call interrupted"))
      await running.catch(() => undefined)
    })
  })
}

/** `lz-test-quality`: the mutation audit through the project's own tests, saved in audit history. */
export function testQualityTool(
  ctx: Pick<Plugin.Context, "permission" | "location">,
  history: AuditHistory,
  repository: TaskRepository,
  workspace: ProofWorkspace | undefined,
) {
  return {
    name: "lz-test-quality",
    description:
      "Mutation audit of named source files through the project's profile test command, in a disposable native worktree. A passing baseline comes first. Saves separate sections: mutation (killed/survived/uncovered/timeout), measured coverage, static reach and kill matrix (weak tests, redundancy candidates); read them with lz-get-audit after cleanup. Scores are advisory and absent when incomplete.",
    input: TestQualityToolInput,
    output: AuditScanOutput,
    options: { codemode: true, permission: "lz-test-quality" },
    execute: (input: z.infer<typeof TestQualityToolInput>, call: Tool.Context) =>
      ctx.permission
        .assert({
          sessionID: call.sessionID,
          agent: call.agent,
          action: "lz-test-quality",
          resources: [ctx.location.directory],
        })
        .pipe(
          Effect.flatMap(() =>
            settledOnInterrupt(async (signal) => {
              if (!workspace) throw new Error("Native audit worktrees are unavailable here")
              const profile = activeProfile(repository, repository.projectDirectory)
              if (!profile)
                throw new Error(
                  "No active project profile: its verify command is the test suite this audit runs",
                )
              const output = await runTestQualityAudit(
                history,
                {
                  ...input,
                  requestID: input.requestID ?? call.id,
                  workspace: ctx.location.directory,
                },
                { sessionID: call.sessionID, agent: call.agent },
                {
                  workspace,
                  profile,
                  scratchDirectory: testQualityScratch(repository.path),
                },
                signal,
              )
              return { content: JSON.stringify(output), output }
            }),
          ),
        ),
  }
}
