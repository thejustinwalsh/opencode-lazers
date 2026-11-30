import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { readFile, realpath, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { z } from "zod"
import { isTextMedia, mediaTypeOf } from "./media.ts"
import { modelOf, type AutomataRunRow, type AutomataStore } from "./store.ts"

const Input = z.strictObject({
  mode: z
    .enum(["runs", "artifacts", "read-artifact", "save-artifact"])
    .describe("what to read or write for this session's Automata"),
  before: z.int().optional().describe("runs: the `next` of the page before"),
  limit: z.int().min(1).max(100).default(20).describe("runs: how many"),
  name: z.string().min(1).optional().describe("the artifact's name, such as report.md"),
  revision: z.int().min(1).optional().describe("read-artifact: an older revision"),
  content: z.string().optional().describe("save-artifact: the whole new text"),
  path: z
    .string()
    .min(1)
    .optional()
    .describe(
      "save-artifact: a file in this run's folder to keep; read-artifact: where to write it",
    ),
  expectedRevision: z
    .int()
    .min(0)
    .optional()
    .describe("save-artifact: the revision you read; 0 for a new artifact"),
  mediaType: z.string().min(1).optional(),
  taskID: z.string().min(1).optional().describe("save-artifact: the task it belongs to"),
  note: z.string().optional().describe("save-artifact: what changed, in one line"),
})
type Input = z.infer<typeof Input>

/** A path inside the run's folder, following links: an artifact is the run's own file. */
async function inside(run: AutomataRunRow, path: string, forWrite: boolean): Promise<string> {
  if (!run.directory) throw new Error("This run has no folder")
  const root = await realpath(run.directory)
  const target = resolve(root, path)
  const real = forWrite
    ? join(await realpath(dirname(target)), basename(target))
    : await realpath(target)
  const offset = relative(root, real)
  if (!offset || offset === ".." || offset.startsWith(`..${sep}`))
    throw new Error(`${path} is outside this run's folder`)
  return real
}

const runView = (run: AutomataRunRow) => ({
  id: run.id,
  state: run.state,
  trigger: run.trigger,
  due: new Date(run.due_at).toISOString(),
  ...(run.ended_at ? { ended: new Date(run.ended_at).toISOString() } : {}),
  ...(run.missed ? { missed: run.missed } : {}),
  sessionID: run.session_id,
  ...(modelOf(run.model_json) ? { model: modelOf(run.model_json) } : {}),
  ...(run.error ? { error: run.error } : {}),
  ...(run.result ? { result: run.result } : {}),
})

/** The operations behind `lz-automata`, for a session that belongs to a run. */
export function automataToolOperations(store: AutomataStore, now: () => number = Date.now) {
  return async (input: Input, sessionID: string): Promise<Record<string, unknown>> => {
    const run = store.runOfSession(sessionID)
    if (!run)
      return {
        refused: "NOT_AN_AUTOMATA_SESSION",
        message: "This session is not a run of an Automata.",
      }
    if (input.mode === "runs") {
      const rows = store.runsBefore(
        run.automata_id,
        input.before ?? Number.MAX_SAFE_INTEGER,
        input.limit,
      )
      return {
        runs: rows.map((row) => ({
          ...runView(row),
          produced: store.links(row.id).filter((link) => link.kind !== "session"),
        })),
        ...(rows.length === input.limit ? { next: rows.at(-1)!.seq } : {}),
      }
    }
    if (input.mode === "artifacts") return { artifacts: store.artifacts(run.automata_id) }
    const name = input.name
    if (!name) return { refused: "NAME_REQUIRED", message: "Name the artifact." }
    if (input.mode === "read-artifact") {
      const artifact = store.artifact(run.automata_id, name)
      const revision = input.revision ?? artifact?.revision
      const content =
        artifact && revision ? store.artifactContent(artifact.id, revision) : undefined
      if (!artifact || !content)
        return {
          refused: "NO_SUCH_ARTIFACT",
          message: `No artifact ${name}${input.revision ? ` at revision ${input.revision}` : ""}.`,
          artifacts: store.artifacts(run.automata_id).map((row) => row.name),
        }
      const facts = { name, revision, mediaType: artifact.media_type, taskID: artifact.task_id }
      if (input.path) {
        const target = await inside(run, input.path, true)
        await writeFile(target, content)
        return { ...facts, written: target }
      }
      if (!isTextMedia(artifact.media_type))
        return {
          refused: "BINARY_ARTIFACT",
          message: "Give a `path` in this run's folder; the file is written there.",
        }
      return { ...facts, content: new TextDecoder().decode(content) }
    }
    if ((input.content === undefined) === (input.path === undefined))
      return {
        refused: "CONTENT_OR_PATH",
        message: "Give either `content` (text) or `path` (a file in this run's folder).",
      }
    const sourcePath = input.path ? await inside(run, input.path, false) : undefined
    const content = sourcePath
      ? new Uint8Array(await readFile(sourcePath))
      : new TextEncoder().encode(input.content)
    const saved = store.saveArtifact({
      run,
      sessionID,
      name,
      mediaType: input.mediaType ?? mediaTypeOf(name),
      content,
      expectedRevision: input.expectedRevision ?? 0,
      taskID: input.taskID ?? store.config(run.automata_id, run.revision).taskID,
      ...(sourcePath ? { sourcePath } : {}),
      ...(input.note ? { note: input.note } : {}),
      now: now(),
    })
    if ("conflict" in saved)
      return {
        refused: "REVISION_CONFLICT",
        message: saved.conflict
          ? `${name} is at revision ${saved.conflict}. Read it, merge your change, and save with expectedRevision ${saved.conflict}.`
          : `${name} does not exist yet. Save it with expectedRevision 0.`,
        revision: saved.conflict,
      }
    return { name, revision: saved.revision, changed: saved.changed }
  }
}

export function registerAutomataTool(
  ctx: Pick<Plugin.Context, "tool" | "permission">,
  store: AutomataStore,
) {
  const perform = automataToolOperations(store)
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "lz-automata",
      description:
        "For a session started by an Automata: read its earlier runs and the plans, tasks and drafts they produced (runs), list its artifacts (artifacts), read one (read-artifact) or save one (save-artifact). An artifact is kept by name with every revision; saving needs the revision you read, and unchanged content is not a new revision.",
      input: Input,
      output: z.record(z.string(), z.unknown()),
      options: { codemode: true, pinned: true, permission: "lz-automata" },
      execute: (input, call) =>
        ctx.permission
          .assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "lz-automata",
            resources: ["*"],
          })
          .pipe(
            Effect.flatMap(() =>
              Effect.tryPromise({
                try: async () => {
                  const output = await perform(input, call.sessionID)
                  return { content: JSON.stringify(output), output }
                },
                catch: (error) =>
                  new Tool.Error({
                    message: error instanceof Error ? error.message : String(error),
                  }),
              }),
            ),
          ),
    })
  })
}
