import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { lstat, open, realpath, rename, rm } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { z } from "zod"
import { isTextMedia, mediaTypeOf } from "./media.ts"
import { modelOf, type AutomataRunRow, type AutomataStore } from "./store.ts"

const Input = z.strictObject({
  mode: z
    .enum(["list", "runs", "artifacts", "read-artifact", "save-artifact"])
    .describe("what to read or write for this session's Automata"),
  automataID: z.uuid().optional().describe("a workflow ID from list, for reading its history"),
  before: z.int().optional().describe("the next cursor returned by list or runs"),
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

const within = (root: string, path: string) => {
  const offset = relative(root, path)
  return offset !== "" && offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
}

/**
 * A path in one of the run's folders, following links: what is read or replaced is the run's own
 * file, wherever a link in it points. A relative path is in the session's current folder.
 */
async function inside(roots: readonly string[], path: string, forWrite: boolean): Promise<string> {
  const [current] = roots
  if (!current) throw new Error("This session has no folder")
  const target = resolve(await realpath(current), path)
  const exists = await lstat(target).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false
      throw error
    },
  )
  // A link that points at nothing has no file of the run to read or replace.
  const real =
    exists || !forWrite
      ? await realpath(target)
      : join(await realpath(dirname(target)), basename(target))
  for (const root of roots) if (within(await realpath(root), real)) return real
  throw new Error(`${path} is outside this run's folder`)
}

/** Replace a file by rename, so a link put in its place meanwhile is replaced, never followed. */
async function replaceFile(path: string, content: Iterable<Uint8Array>) {
  const staged = join(dirname(path), `.${basename(path)}.${crypto.randomUUID()}`)
  try {
    const file = await open(staged, "wx")
    try {
      for (const piece of content) await file.writeFile(piece)
    } finally {
      await file.close()
    }
    await rename(staged, path)
  } catch (error) {
    await rm(staged, { force: true })
    throw error
  }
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
export function automataToolOperations(
  store: AutomataStore,
  now: () => number = Date.now,
  /** Where the session is placed now: cleanup or a person may have moved it. */
  directoryOf?: (sessionID: string) => Promise<string | undefined>,
) {
  const folders = async (run: AutomataRunRow, sessionID: string) => {
    const location = store.location(run.id)
    const held = location && location.state !== "removed" ? location.directory : undefined
    const current =
      (await directoryOf?.(sessionID)) ??
      (location?.state === "removed" && run.directory === location.directory
        ? run.project_directory
        : run.directory)
    return [...new Set([current, held].flatMap((folder) => folder ?? []))]
  }
  return async (input: Input, sessionID: string): Promise<Record<string, unknown>> => {
    const before = input.before ?? Number.MAX_SAFE_INTEGER
    if (input.mode === "list") {
      const rows = store.historyPresets(before, input.limit)
      return { workflows: rows, ...(rows.length === input.limit ? { next: rows.at(-1)!.seq } : {}) }
    }
    const run = store.runOfSession(sessionID)
    const workflowID = input.automataID ?? run?.automata_id
    // A run can execute from its temporary workspace. Its session link already identifies
    // its workflow, while get() is scoped to the project that opened this tool.
    if (!workflowID || (run?.automata_id !== workflowID && !store.get(workflowID)))
      return {
        refused: "AUTOMATA_NOT_FOUND",
        message: "Use list to find the workflow and pass its ID with automataID.",
      }
    if (input.mode === "save-artifact" || input.path) {
      if (run?.automata_id !== workflowID)
        return {
          refused: "NOT_AN_AUTOMATA_SESSION",
          message: "Open a run session for this workflow to save artifacts or export a file.",
        }
    }
    if (input.mode === "runs") {
      const rows = store.runsBefore(workflowID, before, input.limit)
      return {
        runs: rows.map((row) => ({
          ...runView(row),
          produced: store.links(row.id).filter((link) => link.kind !== "session"),
        })),
        ...(rows.length === input.limit ? { next: rows.at(-1)!.seq } : {}),
      }
    }
    if (input.mode === "artifacts") return { artifacts: store.artifacts(workflowID) }
    const name = input.name
    if (!name) return { refused: "NAME_REQUIRED", message: "Name the artifact." }
    if (input.mode === "read-artifact") {
      const artifact = store.artifact(workflowID, name)
      const revision = input.revision ?? artifact?.revision
      if (!artifact || !revision || !store.hasRevision(artifact.id, revision))
        return {
          refused: "NO_SUCH_ARTIFACT",
          message: `No artifact ${name}${input.revision ? ` at revision ${input.revision}` : ""}.`,
          artifacts: store.artifacts(workflowID).map((row) => row.name),
        }
      const facts = { name, revision, mediaType: artifact.media_type, taskID: artifact.task_id }
      if (input.path) {
        const target = await inside(await folders(run!, sessionID), input.path, true)
        await replaceFile(target, store.artifactContent(artifact.id, revision))
        return { ...facts, written: target }
      }
      if (!isTextMedia(artifact.media_type))
        return {
          refused: "BINARY_ARTIFACT",
          message: "Give a `path` in this run's folder; the file is written there.",
        }
      const decoder = new TextDecoder()
      let text = ""
      for (const piece of store.artifactContent(artifact.id, revision))
        text += decoder.decode(piece, { stream: true })
      return { ...facts, content: text + decoder.decode() }
    }
    if ((input.content === undefined) === (input.path === undefined))
      return {
        refused: "CONTENT_OR_PATH",
        message: "Give either `content` (text) or `path` (a file in this run's folder).",
      }
    const sourcePath = input.path
      ? await inside(await folders(run!, sessionID), input.path, false)
      : undefined
    const content = sourcePath ? { path: sourcePath } : new TextEncoder().encode(input.content)
    const saved = await store.saveArtifact({
      run: run!,
      sessionID,
      name,
      mediaType: input.mediaType ?? mediaTypeOf(name),
      content,
      expectedRevision: input.expectedRevision ?? 0,
      taskID: input.taskID ?? store.config(workflowID, run!.revision).taskID,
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
  ctx: Pick<Plugin.Context, "tool" | "permission" | "session">,
  store: AutomataStore,
) {
  const perform = automataToolOperations(store, Date.now, async (sessionID) => {
    const session = await Effect.runPromise(
      ctx.session.get({ sessionID: Session.ID.make(sessionID) }),
    )
    return session.location.directory
  })
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "lz-automata",
      description:
        "List this project’s LAZERS workflows, read a workflow’s runs and their linked plans and tasks, or read its versioned artifacts. Use the workflow ID from list to read history from a project session. A workflow run can save its own artifacts using the revision it read.",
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
