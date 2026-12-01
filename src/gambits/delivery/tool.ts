import type { Plugin } from "@opencode/plugin/effect"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import type { TaskRepository } from "../../storage.ts"
import { GambitStore } from "../store.ts"
import { registeredGambitProject } from "./prepare.ts"
import { deliveryEvidence } from "./evidence.ts"
import { deliveryPage, lookupPage } from "./records.ts"
import { reviewEvaluationPage } from "../evaluation/maintenance.ts"
import { evaluationEvidencePage } from "../evaluation/evidence.ts"

/** Exact originals and paged joined evidence remain readable after retirement and workspace cleanup. */
export function addGambitReadTool(
  editor: ToolEditor,
  ctx: { permission: Pick<Plugin.Context["permission"], "assert"> },
  repository: TaskRepository,
) {
  editor.add({
    name: "lz-read-gambit",
    description:
      "Read an exact delivered Gambit original/example/sources and its task's delivery/outcome links. History remains readable after retirement/cleanup; observations are not causal benefit. Page with nextAfter.",
    input: z.strictObject({
      candidateID: z.string().min(1),
      taskID: z.string().min(1),
      after: z.number().int().nonnegative().optional(),
      evidenceAfter: z.number().int().nonnegative().optional(),
      lookupAfter: z.number().int().nonnegative().optional(),
      evaluationAfter: z.number().int().nonnegative().optional(),
      observationAfter: z.number().int().nonnegative().optional(),
      accountingAfter: z.number().int().nonnegative().optional(),
    }),
    output: z.unknown(),
    options: { codemode: true, permission: "lz-read-gambit" },
    execute: (input, context) =>
      ctx.permission
        .assert({
          sessionID: context.sessionID,
          agent: context.agent,
          action: "lz-read-gambit",
          resources: [repository.projectDirectory],
        })
        .pipe(
          Effect.flatMap(() =>
            Effect.try({
              try: () => {
                const key = registeredGambitProject(repository)
                const task = repository.get(input.taskID)
                const store = new GambitStore(repository)
                const candidate = store.candidate(input.candidateID)
                if (
                  !key ||
                  !task ||
                  task.provenance.projectDirectory !== repository.projectDirectory ||
                  candidate?.projectKey !== key
                )
                  throw new Error("Gambit/task is not owned by this project")
                const page = deliveryPage(repository, key, {
                  taskID: task.id,
                  candidateID: candidate.id,
                  after: input.after,
                })
                const deliveries = page.map((row) =>
                  deliveryEvidence(repository, row.receipt, input.evidenceAfter),
                )
                const lookups = lookupPage(repository, key, input)
                const output = {
                  original: candidate,
                  ...reviewEvaluationPage(repository, candidate.id, input.evaluationAfter),
                  ...evaluationEvidencePage(
                    repository,
                    candidate.id,
                    task.id,
                    task.revision,
                    input,
                  ),
                  deliveries,
                  nextAfter: page.length === 100 ? page.at(-1)!.sequence : null,
                  lookups,
                  nextLookupAfter: lookups.length === 100 ? lookups.at(-1)!.sequence : null,
                }
                return { content: JSON.stringify(output), output }
              },
              catch: (error) => new Tool.Error({ message: String(error) }),
            }),
          ),
        ),
  })
}
