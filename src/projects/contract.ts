import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { GlobalSettingsView, ProjectSettingsView } from "./setting-schemas.ts"

const Scope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("global") }),
  z.strictObject({ kind: z.literal("project"), key: z.string().min(1) }),
])
const CapacityScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("global") }),
  z.strictObject({ kind: z.literal("project"), projectKey: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("root"),
    projectKey: z.string().min(1),
    rootKey: z.string().min(1).max(4096),
  }),
])
const CapacitySetting = z.enum(["globalSlots", "rootSlots", "limit"])
const CapacityStatus = z.strictObject({
  scopeID: z.string(),
  scopeKind: z.enum(["global", "project", "root"]),
  projectKey: z.string(),
  rootKey: z.string().nullable(),
  configuredLimit: z.int().nullable(),
  configuredSource: z.enum(["stored", "built-in", "root-override", "root-default"]),
  inheritedFrom: z.string().nullable(),
  active: z.int(),
  queued: z.int(),
  effectiveLimit: z.int().nullable(),
  remaining: z.int().nullable(),
  limitingScope: z.enum(["global", "project", "root"]).nullable(),
  overLimit: z.boolean(),
  blocked: z.int(),
})
type Pause = { reason: string; by: string; at: number }
const ProofView = z.strictObject({
  key: z.string(),
  command: z.string(),
  effectiveCommand: z.string().optional(),
  outcome: z.enum(["proven", "failed", "not-run"]),
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number(),
  reason: z.string().optional(),
  stdoutTail: z.string(),
  stderrTail: z.string(),
  toolVersion: z.string().optional(),
  ranAt: z.number(),
})
const MapPreviewView = z.strictObject({
  files: z.number(),
  names: z.number(),
  tokens: z.number(),
  largestFolders: z.array(z.strictObject({ folder: z.string(), files: z.number() })),
  currentFiles: z.number(),
  currentTokens: z.number(),
})
const ProfileChangeView = z.strictObject({
  field: z.enum([
    "toolchains",
    "verify",
    "fix",
    "install",
    "installTimeoutMs",
    "env",
    "audit",
    "fallowTimeoutMs",
    "source.include",
    "source.exclude",
  ]),
  kind: z.enum(["added", "removed", "changed"]),
  key: z.string(),
  before: z.string().optional(),
  after: z.string().optional(),
})
/** A refused write is data, so the form can show it beside the field and keep the old value. */
const Refusal = z.enum([
  "PROJECT_CODE_INVALID",
  "PROJECT_CODE_TAKEN",
  "PROJECT_MISSING",
  "SETTING_INVALID",
  "PROFILE_INVALID",
  "PROJECT_NOT_LOADED",
  "AGENT_NOT_FOUND",
  "REVISION_CONFLICT",
])
const Outcome = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), refusal: Refusal, message: z.string() }),
])

/** A profile that was proved and made active, or a refusal. */
const ProfileOutcome = z.union([
  z.strictObject({
    ok: z.literal(true),
    revision: z.int(),
    proofs: z.array(ProofView),
    mapPreview: MapPreviewView,
    changes: z.array(ProfileChangeView),
  }),
  z.strictObject({ ok: z.literal(false), refusal: Refusal, message: z.string() }),
])

/** The state of a project's profile as the notice needs it, or a refusal. */
const SetupStatus = z.union([
  z.strictObject({
    ok: z.literal(true),
    key: z.string(),
    code: z.string(),
    state: z.enum(["none", "active"]),
    dismissed: z.boolean(),
    skillReviewDue: z.boolean().optional(),
  }),
  z.strictObject({ ok: z.literal(false), refusal: Refusal, message: z.string() }),
])
const SetupStarted = z.union([
  z.strictObject({ ok: z.literal(true), sessionID: z.string() }),
  z.strictObject({ ok: z.literal(false), refusal: Refusal, message: z.string() }),
])
export const ReviewAttentionAction = z.strictObject({
  id: z.string().min(1),
  projectDirectory: z.string().min(1),
  targetID: z.string().min(1),
  taskID: z.string().min(1),
  pullRequestNumber: z.int().positive(),
  pullRequestURL: z.string().url(),
  kind: z.enum([
    "humanReviewReady",
    "mergeReady",
    "autoMergeCompleted",
    "feedback",
    "reviewSetup",
    "checkFailed",
  ]),
  brief: z.string().min(1),
})
/**
 * A cursor-paged window of the project's confirmed auto-merge completions. Only merges the
 * delivery ledger recorded as LAZERS submissions ever land here, so an empty page is the
 * no-attribution answer: there is nothing to confirm.
 */
const CompletionSweep = z.strictObject({
  after: z.int().nonnegative(),
  through: z.int().nonnegative().nullable(),
})
export type CompletionSweep = z.infer<typeof CompletionSweep>
const AutoMergeCompletionPage = z.strictObject({
  items: z.array(
    z.strictObject({
      sequence: z.int().positive(),
      action: ReviewAttentionAction,
    }),
  ),
  nextCursor: z.int().nonnegative().nullable(),
  sweep: CompletionSweep.optional(),
})
const ReviewAttention = z.union([
  z.strictObject({
    ok: z.literal(true),
    actions: z.array(ReviewAttentionAction),
    autoMergeCompletions: AutoMergeCompletionPage,
  }),
  z.strictObject({ ok: z.literal(false), refusal: Refusal, message: z.string() }),
])
const CompletionAttentionInput = z.strictObject({
  sessionID: z.string().min(1).max(200),
  id: z.string().min(1).max(1024),
  projectDirectory: z.string().min(1).max(4096),
  taskID: z.string().min(1).max(200),
  targetID: z.string().min(1).max(200),
})
export type CompletionAttentionInput = z.infer<typeof CompletionAttentionInput>
export type SetupStatusView = z.infer<typeof SetupStatus>
export type SetupStartedView = z.infer<typeof SetupStarted>
export type ReviewAttentionView = z.infer<typeof ReviewAttention>
/** One project's profile revisions: the server-side view the Architect's profile tool reads. */
export type ProfileView = {
  key: string
  active?: ProfileRevisionView
  /** Earlier revisions, newest first, so a change can be seen and set again. */
  history: ProfileRevisionView[]
  /** A stored repository-map source filter of one of its checkouts, kept until a profile is active. */
  legacySource?: { include: string[]; exclude: string[] }
  setupDismissedAt: number | null
}
/** A profile revision. `profile` is the stored profile JSON (`ProjectProfileSchema`'s document). */
export type ProfileRevisionView = {
  revision: number
  state: "active" | "superseded"
  profile: unknown
  author: { kind: "architect" | "owner"; sessionID?: string }
  reason: string
  createdAt: number
  /** When a later revision superseded this one. */
  supersededAt?: number
  proofs: z.infer<typeof ProofView>[]
  mapPreview?: z.infer<typeof MapPreviewView>
  /** Names in `profile.env` that look like credentials. */
  credentialLikeEnv: string[]
}
export type ProfileOutcomeView = z.infer<typeof ProfileOutcome>
/** What the Projects section shows: the `projects.list` and `projects.global` rows as views. */
export type ProjectsListing = {
  projects: ProjectView[]
  globalPause: Pause | null
  globalSettings: z.infer<typeof GlobalSettingsView>
}

const PauseViewSchema = z.strictObject({
  reason: z.string(),
  by: z.string(),
  at: z.number(),
})
const NativeProjectViewSchema = z.strictObject({
  key: z.string(),
  code: z.string(),
  name: z.string(),
  checkouts: z.array(z.string()),
  loaded: z.boolean(),
  pause: PauseViewSchema.nullable(),
  architectContact: z.strictObject({ reason: z.string() }).nullable(),
  settings: ProjectSettingsView,
  profile: z.strictObject({ state: z.enum(["none", "active"]), revision: z.int().optional() }),
})
export const NativeSettingsOutput = z.strictObject({
  projects: z.array(NativeProjectViewSchema),
  globalPause: PauseViewSchema.nullable(),
  globalSettings: GlobalSettingsView,
})
export type NativeSettingsView = z.infer<typeof NativeSettingsOutput>
/** A project as the Projects section shows it (a `projects.list` row, `overview-view.ts`). */
export type ProjectView = {
  key: string
  code: string
  name: string
  checkouts: string[]
  /** A live OpenCode location of this project exists in the serving process. */
  loaded: boolean
  /** Present only while the project's own pause is set. */
  pause: Pause | null
  /** Present only while Architect contact is paused for the project (read-only here). */
  architectContact: { reason: string } | null
  settings: z.infer<typeof ProjectSettingsView>
  /** `revision` is the active profile revision, if any. */
  profile: { state: "none" | "active"; revision?: number }
}
const ProjectSetupProofCountsSchema = z.strictObject({
  total: z.int().nonnegative(),
  proven: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  notRun: z.int().nonnegative(),
})
export type ProjectSetupProofCounts = z.infer<typeof ProjectSetupProofCountsSchema>
/**
 * A small selected-project setup read. Proof counts and date describe the active revision's
 * recorded setup run, not current task health; an unreadable active payload remains distinguishable
 * from a project that has never had a profile.
 */
export const ProjectSetupSummarySchema = z.strictObject({
  key: z.string().min(1),
  code: z.string().min(1),
  name: z.string(),
  checkouts: z.array(z.string()),
  state: z.enum(["no-profile", "active", "invalid-unreadable"]),
  revision: z.int().positive().nullable(),
  proofDate: z.int().nullable(),
  proofCounts: ProjectSetupProofCountsSchema,
})
export type ProjectSetupSummary = z.infer<typeof ProjectSetupSummarySchema>
export type ProjectsOutcome = z.infer<typeof Outcome>
export type ProjectScope = z.infer<typeof Scope>
export type CapacityScope = z.infer<typeof CapacityScope>
export type CapacityStatusView = z.infer<typeof CapacityStatus>
const ProjectAgentInstructionViewSchema = z.strictObject({
  projectKey: z.string(),
  agentID: z.string(),
  revision: z.int().nonnegative(),
  packagedBase: z.string().nullable(),
  nativeSystem: z.string().nullable(),
  nativeProvenance: z.strictObject({
    kind: z.enum(["none", "agent-registry"]),
    description: z.string(),
  }),
  supplement: z.string().nullable(),
  effectiveInstructions: z.string(),
})
const ProjectAgentInstructionOutcome = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), view: ProjectAgentInstructionViewSchema }),
  z.strictObject({
    ok: z.literal(false),
    refusal: Refusal,
    message: z.string(),
    current: ProjectAgentInstructionViewSchema.optional(),
  }),
])
export type ProjectAgentInstructionView = z.infer<typeof ProjectAgentInstructionViewSchema>
export type ProjectAgentInstructionOutcome = z.infer<typeof ProjectAgentInstructionOutcome>

/**
 * Owner controls for the project registry: codes, dispatch pause and per-project limits. The
 * section reads the stored rows through the `projects.list` and `projects.global` streams.
 */
export const Projects = Rpc.define({
  id: "lz.projects",
  events: {},
  methods: {
    /** Native Rune's bounded settings snapshot; writes continue through the existing methods. */
    nativeSettings: {
      input: z.strictObject({ sessionID: z.string().min(1).max(200) }),
      output: NativeSettingsOutput,
    },
    setCode: {
      input: z.strictObject({ key: z.string().min(1), code: z.string() }),
      output: Outcome,
    },
    setPause: {
      input: z.strictObject({
        scope: Scope,
        paused: z.boolean(),
        reason: z.string().max(500).optional(),
      }),
      output: Outcome,
    },
    verification: {
      input: z.strictObject({ before: z.int().positive().optional() }),
      output: z
        .strictObject({
          summary: ProjectSetupSummarySchema,
          active: z
            .strictObject({
              revision: z.int().positive(),
              state: z.enum(["active", "superseded"]),
              profile: z.unknown(),
              author: z.strictObject({
                kind: z.enum(["architect", "owner"]),
                sessionID: z.string().optional(),
              }),
              reason: z.string(),
              createdAt: z.int(),
              supersededAt: z.int().optional(),
              proofs: z.array(ProofView),
              mapPreview: MapPreviewView.optional(),
              credentialLikeEnv: z.array(z.string()),
            })
            .nullable(),
          history: z.array(
            z.strictObject({
              revision: z.int().positive(),
              author: z.string(),
              reason: z.string(),
              createdAt: z.int(),
            }),
          ),
          next: z.int().positive().nullable(),
        })
        .nullable(),
    },
    /**
     * The owner's edit: validates the profile JSON, proves each command once in a native worktree
     * (this can take minutes) and saves the result as the new active revision at once.
     */
    saveProfile: {
      input: z.strictObject({
        key: z.string().min(1),
        profile: z.unknown(),
        reason: z.string().min(1).max(2000),
        proofTargets: z.record(z.string(), z.array(z.string())).optional(),
      }),
      output: ProfileOutcome,
    },
    /** The profile state of the calling session's own project, for the setup notice. */
    setupStatus: {
      input: z.strictObject({ sessionID: z.string().min(1).max(200) }),
      output: SetupStatus,
    },
    /** Opens a prompted setup Architect session in the calling session's project; clears a dismissal. */
    startSetup: {
      input: z.strictObject({
        sessionID: z.string().min(1).max(200),
        skillsOnly: z.boolean().optional(),
      }),
      output: SetupStarted,
    },
    dismissSetup: { input: z.strictObject({ key: z.string().min(1) }), output: Outcome },
    resumeSetupNotice: { input: z.strictObject({ key: z.string().min(1) }), output: Outcome },
    reviewAttention: {
      input: z.strictObject({
        sessionID: z.string().min(1).max(200),
        /** Durable completion cursor: the read answers only with completions after it. */
        completionCursor: z.int().nonnegative().optional(),
        completionSweep: CompletionSweep.optional(),
      }),
      output: ReviewAttention,
    },
    completionAttentionSession: {
      input: CompletionAttentionInput,
      output: z.string().nullable(),
    },
    claimCompletionToast: {
      input: CompletionAttentionInput,
      output: z.boolean(),
    },
    acknowledgeCompletionAttention: {
      input: CompletionAttentionInput,
      output: z.boolean(),
    },
    /** `value: null` clears the stored value, so the plugin option or built-in default applies. */
    setSetting: {
      input: z.strictObject({
        scope: Scope,
        name: z.string().min(1),
        value: z.json(),
      }),
      output: Outcome,
    },
    agentInstructions: {
      input: z.strictObject({
        sessionID: z.string().min(1).max(200),
        key: z.string().min(1),
        agentID: z.string(),
      }),
      output: ProjectAgentInstructionOutcome,
    },
    setAgentInstructions: {
      input: z.strictObject({
        sessionID: z.string().min(1).max(200),
        key: z.string().min(1),
        agentID: z.string(),
        expectedRevision: z.int().nonnegative(),
        instructions: z.string().nullable(),
      }),
      output: ProjectAgentInstructionOutcome,
    },
    capacityStatus: {
      input: z.strictObject({ sessionID: z.string().min(1).max(200), scope: CapacityScope }),
      output: z.union([
        z.strictObject({ ok: z.literal(true), status: CapacityStatus }),
        z.strictObject({ ok: z.literal(false), refusal: Refusal, message: z.string() }),
      ]),
    },
    setCapacitySetting: {
      input: z.strictObject({
        sessionID: z.string().min(1).max(200),
        scope: Scope,
        name: CapacitySetting,
        value: z.int().min(1).nullable(),
      }),
      output: Outcome,
    },
    setRootCapacity: {
      input: z.strictObject({
        sessionID: z.string().min(1).max(200),
        projectKey: z.string().min(1),
        rootKey: z.string().min(1).max(4096),
        limit: z.int().min(1).nullable(),
      }),
      output: Outcome,
    },
    clearRootCapacity: {
      input: z.strictObject({
        sessionID: z.string().min(1).max(200),
        projectKey: z.string().min(1),
        rootKey: z.string().min(1).max(4096),
      }),
      output: Outcome,
    },
  },
})
