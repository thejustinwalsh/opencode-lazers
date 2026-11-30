import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { AutomataSchedule, AutomataTimezone } from "./schedule.ts"

/**
 * What a person configures. `kind` decides who runs: `artifact` starts the Automata agent, which
 * writes named artifacts; `architect` starts an Architect, whose plans and tasks are the result.
 */
export const AutomataKind = z.enum(["artifact", "architect"])
export type AutomataKind = z.infer<typeof AutomataKind>

/** A native provider, model and effort; `variant` is OpenCode's name for the effort. */
export const AutomataModel = z.strictObject({
  providerID: z.string().min(1),
  id: z.string().min(1),
  variant: z.string().min(1).optional(),
})
export type AutomataModel = z.infer<typeof AutomataModel>

/**
 * Where a run executes: the project's own checkout, an existing folder or checkout, or a folder
 * LAZERS makes for one run and removes when the run ended and nothing unsaved is left in it.
 */
export const AutomataLocation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("project") }),
  z.strictObject({
    kind: z.literal("directory"),
    directory: z.string().regex(/^(\/|[A-Za-z]:[\\/])/, "Use an absolute folder path"),
  }),
  z.strictObject({ kind: z.literal("on-demand") }),
])
export type AutomataLocation = z.infer<typeof AutomataLocation>

const Trimmed = z
  .string()
  .transform((text) => text.trim())
  .pipe(z.string().min(1))

export const AutomataConfig = z
  .strictObject({
    name: Trimmed,
    kind: AutomataKind,
    prompt: Trimmed,
    /** Null runs on the agent's own configured model. */
    model: AutomataModel.nullable(),
    schedule: AutomataSchedule,
    timezone: AutomataTimezone,
    location: AutomataLocation,
    /** The task new artifacts are associated with. */
    taskID: z.string().min(1).nullable(),
  })
  .refine((config) => config.kind !== "architect" || config.location.kind !== "on-demand", {
    path: ["location"],
    message: "An Architect plans in a repository; choose the project or a folder",
  })
export type AutomataConfig = z.infer<typeof AutomataConfig>

/** The caller's session: it proves the caller may read this project. */
const Caller = { sessionID: z.string().min(1) }
const Refusal = z.strictObject({
  ok: z.literal(false),
  refusal: z.enum(["INVALID", "NOT_FOUND", "CONFLICT", "BUSY", "HOST"]),
  message: z.string(),
})
export type AutomataRefusal = z.infer<typeof Refusal>
const outcome = <S extends z.ZodRawShape>(shape: S) =>
  z.discriminatedUnion("ok", [z.strictObject({ ok: z.literal(true), ...shape }), Refusal])

/** Commands only: everything the panel shows comes through the `automata.*` streams. */
export const AutomataRpc = Rpc.define({
  id: "lz.automata",
  events: {},
  methods: {
    /** `expectedRevision` 0 creates; a repeated create of the same id and config is the same one. */
    save: {
      input: z.strictObject({
        ...Caller,
        id: z.uuid(),
        expectedRevision: z.int().min(0),
        config: z.unknown(),
      }),
      output: outcome({ id: z.string(), revision: z.int() }),
    },
    setState: {
      input: z.strictObject({
        ...Caller,
        id: z.uuid(),
        state: z.enum(["active", "paused", "archived"]),
      }),
      output: outcome({}),
    },
    /** One request id is one run however often it is sent. */
    run: {
      input: z.strictObject({
        ...Caller,
        id: z.uuid(),
        requestID: z.uuid(),
        input: z.string().optional(),
        retryOf: z.uuid().optional(),
      }),
      output: outcome({ runID: z.string() }),
    },
    stop: {
      input: z.strictObject({ ...Caller, runID: z.uuid() }),
      output: outcome({}),
    },
    /** Delete a retained run folder, unsaved files included. */
    discardLocation: {
      input: z.strictObject({ ...Caller, runID: z.uuid() }),
      output: outcome({}),
    },
  },
})
