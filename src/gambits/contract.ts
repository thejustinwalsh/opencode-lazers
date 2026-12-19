import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { ModelPolicy } from "../runner/schema.ts"

const SessionID = z.string().min(1).max(200)
const SourceClass = z.enum(["product", "test", "generated", "vendor"])
const PackageUse = z.strictObject({
  name: z.string(),
  version: z.string().nullable(),
  versionStatus: z.enum(["resolved", "missing", "ambiguous", "unsupported", "undeclared"]),
  requested: z.string().nullable(),
  workspace: z.string(),
  files: z.int().nonnegative(),
  imports: z.int().nonnegative(),
  apis: z.array(z.string()),
  locations: z.array(
    z.strictObject({
      path: z.string(),
      line: z.int().positive(),
      sourceClass: SourceClass,
      apis: z.array(z.string()),
    }),
  ),
  sourceClasses: z.record(SourceClass, z.int().nonnegative()),
  unsupported: z.array(z.string()),
})
const InventorySummary = z.strictObject({
  workspaceDirectory: z.string(),
  worktreeIdentity: z.strictObject({
    repositoryRoot: z.string().nullable(),
    gitCommonDirectory: z.string().nullable(),
  }),
  sourceRevision: z.string().nullable(),
  sourceIdentity: z.enum(["git-head", "unavailable"]),
  sourceOrigin: z.enum(["profile", "stored", "derived"]),
  sourceDefinition: z.strictObject({
    include: z.array(z.string()),
    exclude: z.array(z.string()),
  }),
  lockManager: z.string().nullable(),
  manifestHash: z.string(),
  lockHash: z.string().nullable(),
  sourceHash: z.string(),
  inventoryHash: z.string(),
  packageManager: z.array(z.string()),
  workspaces: z.array(
    z.strictObject({
      path: z.string(),
      name: z.string().nullable(),
      version: z.string().nullable(),
    }),
  ),
  packages: z.array(PackageUse).max(5000),
  representativeSources: z
    .array(
      z.strictObject({
        path: z.string(),
        line: z.int().positive(),
        sourceClass: SourceClass,
        packageName: z.string(),
        excerpt: z.string(),
      }),
    )
    .max(250),
  unsupported: z.array(z.strictObject({ path: z.string(), reason: z.string() })).max(5000),
  coverage: z.strictObject({
    selectedSourceFiles: z.int().nonnegative(),
    scannedFiles: z.int().nonnegative(),
    deniedFiles: z.int().nonnegative(),
    oversizedFiles: z.int().nonnegative(),
    omittedSourceFiles: z.int().nonnegative(),
    scannedSourceBytes: z.int().nonnegative(),
    generatedFiles: z.int().nonnegative(),
    vendorFiles: z.int().nonnegative(),
    testsScanned: z.int().nonnegative(),
    dynamicImports: z.int().nonnegative(),
    unresolvedImports: z.int().nonnegative(),
    manifests: z.int().nonnegative(),
    lockfiles: z.int().nonnegative(),
  }),
})
const Run = z.strictObject({
  id: z.string(),
  purpose: z.enum(["initialize", "review"]),
  state: z.enum([
    "queued",
    "waiting-capacity",
    "deferred-no-parent",
    "creating",
    "running",
    "cancelling",
    "partial",
    "failed",
    "cancelled",
    "completed",
  ]),
  parentSessionID: z.string(),
  route: ModelPolicy.nullable(),
  startedAt: z.int(),
  updatedAt: z.int(),
  finishedAt: z.int().nullable(),
  error: z.string().nullable(),
  inputTokens: z.int().nullable(),
  outputTokens: z.int().nullable(),
  cacheReadTokens: z.int().nullable(),
  selections: z.array(
    z.strictObject({
      packageName: z.string(),
      packageVersion: z.string(),
      reason: z.string(),
    }),
  ),
})
const Candidate = z.strictObject({
  id: z.string(),
  gambitID: z.string(),
  revision: z.int().positive(),
  runID: z.string(),
  packageName: z.string(),
  packageVersion: z.string(),
  state: z.enum(["candidate", "active", "retired"]),
  payload: z.unknown(),
  createdAt: z.int(),
})
const DeliveryHistory = z.strictObject({
  sequence: z.int().positive(),
  id: z.string().min(1),
  taskID: z.string().min(1),
  taskState: z.string().min(1).nullable(),
  attemptState: z.string().min(1).nullable(),
  receipt: z.unknown(),
  createdAt: z.int().nonnegative(),
})
const Refusal = z.strictObject({ ok: z.literal(false), message: z.string() })
const Operation = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), runID: z.string().nullable() }),
  Refusal,
])

export const Gambits = Rpc.define({
  id: "lazers.gambits",
  events: {},
  methods: {
    read: {
      input: z.strictObject({ sessionID: SessionID }),
      output: z.strictObject({
        projectKey: z.string(),
        reviewInterval: z.enum(["off", "weekly"]),
        initializedAt: z.int().nullable(),
        nextDueAt: z.int().nullable(),
        route: ModelPolicy.nullable(),
        deliveryPolicy: z.object({ enabled: z.boolean(), trials: z.boolean() }),
        inventory: InventorySummary.nullable(),
        latestRun: Run.nullable(),
        candidates: z.array(Candidate).max(500),
        history: z.array(DeliveryHistory).max(100),
      }),
    },
    initialize: {
      input: z.strictObject({ sessionID: SessionID }),
      output: Operation,
    },
    retry: {
      input: z.strictObject({ sessionID: SessionID }),
      output: Operation,
    },
    reviewNow: {
      input: z.strictObject({ sessionID: SessionID }),
      output: Operation,
    },
    setReviewInterval: {
      input: z.strictObject({ sessionID: SessionID, interval: z.enum(["off", "weekly"]) }),
      output: Operation,
    },
    setDeliveryPolicy: {
      input: z.strictObject({ sessionID: SessionID, enabled: z.boolean(), trials: z.boolean() }),
      output: Operation,
    },
    attributeRegression: {
      input: z.strictObject({
        sessionID: SessionID,
        candidateID: z.string().min(1),
        evidenceID: z.string().min(1),
        reason: z.string().trim().min(1).max(4000),
      }),
      output: Operation,
    },
  },
})
