import { join } from "node:path"
import { fingerprint } from "../../identity.ts"
import { checkEnvironment, checkSucceeded } from "../checks.ts"
import {
  checkResourcesSettled,
  verificationEnvironmentIdentity,
  writeCheckReceipt,
} from "../artifacts.ts"
import type { RunnerCheckReceipt } from "../artifacts.ts"
import { runProfileInstall } from "../retained-verification/isolation.ts"
import type {
  RetainedCheckProfile,
  RetainedDependencyInstaller,
} from "../retained-verification/isolation.ts"
import { RetainedSetupProcessTreeUncertainError } from "../retained-verification/isolation.ts"
import {
  profileDependencyOutputIdentity,
  runProvenProfileInstalls,
} from "../retained-verification/profile-dependency-install.ts"
import type { PlanRow, AdoptionRow, EffectRow } from "../store.ts"
import { errorText } from "../runtime-helpers.ts"
import type { CheckActivities } from "../check-activities.ts"
import type { RuntimeJournal } from "../runtime-journal.ts"
import type { EffectReconciliation } from "../effect-reconciliation.ts"
import type { CheckRunProfile } from "../../projects/profile-runtime.ts"

type SetupRuntime = {
  adoptionProfile(
    adoptionID: string,
    workspace: string,
  ): { profile?: RetainedCheckProfile; revisionID: number }
  checkProfile(revisionID?: number): CheckRunProfile | undefined
  checkActivity: CheckActivities["checkActivity"]
  dataDirectory: string
  directory: string
  effect: RuntimeJournal["effect"]
  owner: string
  reconcileEffect: EffectReconciliation["reconcileEffect"]
  receipt: RuntimeJournal["receipt"]
  retainedDependencyInstaller?: RetainedDependencyInstaller
  startCheckActivity: CheckActivities["startCheckActivity"]
  store: TaskRuntimeStore
}

type TaskRuntimeStore = import("../runtime.ts").TaskRuntime["store"]
const setupOutputWitnesses = new WeakMap<object, Map<string, string>>()

function setupOutputWitness(runtime: SetupRuntime, effectID: string, workspace: string): string {
  let witnesses = setupOutputWitnesses.get(runtime)
  if (!witnesses) {
    witnesses = new Map()
    setupOutputWitnesses.set(runtime, witnesses)
  }
  let identity = witnesses.get(effectID)
  if (!identity) {
    identity = profileDependencyOutputIdentity(workspace)
    witnesses.set(effectID, identity)
  }
  return identity
}

type SetupInput = {
  runtime: SetupRuntime
  plan: PlanRow
  adoption: AdoptionRow
  phase: "task" | "combined"
  workspace: string
  artifact: string
  fence: number
  isLive(): boolean
  hold(reason: string, state: "pending" | "held", fence: number): void
}

function setupDescriptor(input: SetupInput, profile: RetainedCheckProfile, revisionID: number) {
  const profileCheck = input.runtime.checkProfile(revisionID)
  const environmentIdentity = verificationEnvironmentIdentity(profileCheck?.identity)
  const identity = fingerprint({
    adoptionID: input.adoption.id,
    phase: input.phase,
    workspace: input.workspace,
    artifact: input.runtime.store.treeRef(input.artifact),
    profileRevisionID: profile.revisionID,
    environmentIdentity,
    installs: profile.installs,
  })
  const check = { id: "adoption-profile-setup", command: fingerprint(profile.installs) }
  const receiptPath = join(
    input.runtime.dataDirectory,
    "receipts",
    "adoptions",
    input.adoption.id,
    `${input.phase}-profile-setup.json`,
  )
  return {
    environmentIdentity,
    identity,
    payload: {
      workspace: input.workspace,
      artifact: input.artifact,
      identity,
      setupKey: identity,
      retry: 0,
      receiptPath,
      check,
    },
    check,
    receiptPath,
  }
}

function matchingSetupEffect(
  runtime: SetupRuntime,
  planID: string,
  setupKey: string,
): EffectRow | undefined {
  return runtime.store.effects(planID).findLast((effect) => {
    if (effect.kind !== "adoption-profile-setup") return false
    try {
      return (JSON.parse(effect.payload) as { setupKey?: string }).setupKey === setupKey
    } catch {
      return false
    }
  })
}

export function setupReceiptMatches(input: {
  check: RunnerCheckReceipt
  outputIdentity: string
  currentOutputIdentity?: string
  identity: string
  checkID: string
  command: string
  workspace: string
  artifact: string
}): boolean {
  const { check } = input
  return (
    input.outputIdentity ===
      (input.currentOutputIdentity ?? profileDependencyOutputIdentity(input.workspace)) &&
    check.id === input.checkID &&
    check.command === input.command &&
    check.cwd === input.workspace &&
    check.artifact === input.artifact &&
    check.inputIdentity === input.identity &&
    checkSucceeded(check) &&
    checkResourcesSettled(check)
  )
}

function completedSetupMatches(
  runtime: SetupRuntime,
  effect: EffectRow,
  descriptor: ReturnType<typeof setupDescriptor>,
  workspace: string,
  artifact: string,
): boolean {
  try {
    const envelope = JSON.parse(effect.receipt ?? "{}") as {
      check?: RunnerCheckReceipt
      setupOutputIdentity?: string
    }
    const check = envelope.check
    const currentOutputIdentity = setupOutputWitness(runtime, effect.id, workspace)
    return Boolean(
      check &&
      setupReceiptMatches({
        check,
        outputIdentity: envelope.setupOutputIdentity ?? check.stdout,
        currentOutputIdentity,
        identity: descriptor.identity,
        checkID: descriptor.check.id,
        command: descriptor.check.command,
        workspace,
        artifact,
      }),
    )
  } catch {
    return false
  }
}

function startSetupActivity(
  input: SetupInput,
  effect: EffectRow,
  profile: RetainedCheckProfile,
  descriptor: ReturnType<typeof setupDescriptor>,
) {
  const { runtime, plan, adoption, phase, workspace, artifact, fence } = input
  const activityIdentity = { effectID: effect.id, payload: effect.payload }
  const environment = checkEnvironment(
    {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      BUN_INSTALL: process.env.BUN_INSTALL,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      TZ: process.env.TZ,
      CI: process.env.CI,
      ...Object.fromEntries(
        profile.profile.env.flatMap((name) =>
          process.env[name] === undefined ? [] : [[name, process.env[name]!]],
        ),
      ),
    },
    profile.profile.toolchains,
  )
  runtime.startCheckActivity({
    id: effect.id,
    identity: activityIdentity,
    metadata: {
      kind: "effect",
      projectDirectory: runtime.directory,
      planID: plan.id,
      effectID: effect.id,
      adoptionID: adoption.id,
      phase,
      activityID: effect.id,
    },
    run: async (signal) => {
      const startedAt = Date.now()
      const receiptBase = {
        id: descriptor.check.id,
        command: descriptor.check.command,
        cwd: workspace,
        artifact,
        inputIdentity: descriptor.identity,
        environmentIdentity: descriptor.environmentIdentity,
        startedAt,
      }
      try {
        await runProvenProfileInstalls({
          profile,
          candidateWorkspace: workspace,
          environment,
          signal,
          install: runtime.retainedDependencyInstaller ?? runProfileInstall,
        })
        if (signal.aborted || !input.isLive())
          throw new Error("Adoption profile setup was cancelled")
        const setupOutputIdentity = setupOutputWitness(runtime, effect.id, workspace)
        const receipt: RunnerCheckReceipt = {
          ...receiptBase,
          endedAt: Date.now(),
          exitCode: 0,
          timedOut: false,
          stdout: setupOutputIdentity,
          stderr: "",
        }
        await writeCheckReceipt(descriptor.receiptPath, receipt)
        runtime.receipt(effect, { check: receipt, setupOutputIdentity }, fence)
        return receipt
      } catch (error) {
        const ownershipUncertain = error instanceof RetainedSetupProcessTreeUncertainError
        if (!signal.aborted && !ownershipUncertain) failSetup(input, effect, error, fence)
        return {
          ...receiptBase,
          endedAt: Date.now(),
          exitCode: null,
          timedOut: false,
          ...(signal.aborted ? { aborted: true, stopCause: "cancelled" as const } : {}),
          processCleanup: {
            state: ownershipUncertain ? "uncertain" : "settled",
            capability: "process-group",
            detail: errorText(error),
          },
          stdout: "",
          stderr: errorText(error),
        }
      }
    },
  })
}

function failSetup(input: SetupInput, effect: EffectRow, error: unknown, fence: number) {
  const message = errorText(error)
  input.runtime.store.fenced(input.runtime.owner, fence, (db) => {
    const changed = db
      .query(
        "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'failed'),receipt=? WHERE id=? AND state IN ('intended','uncertain','held')",
      )
      .run(
        JSON.stringify({
          error: message,
          setup: JSON.parse(effect.payload),
          installed: false,
        }),
        effect.id,
      ).changes
    if (changed)
      input.runtime.store.record(input.plan.id, input.adoption.task_id, "EFFECT_FAILED", {
        effectID: effect.id,
        kind: effect.kind,
        error: message,
      })
  })
  input.hold(`Adoption profile setup failed (${input.phase}): ${message}`, "pending", fence)
}

export async function prepareAdoptionProfile(
  input: SetupInput,
): Promise<{ profile?: RetainedCheckProfile; revisionID: number } | undefined> {
  const { profile, revisionID } = input.runtime.adoptionProfile(input.adoption.id, input.workspace)
  if (!profile?.installs.length) return { profile, revisionID }
  const descriptor = setupDescriptor(input, profile, revisionID)
  const prior = matchingSetupEffect(input.runtime, input.plan.id, descriptor.identity)
  if (prior?.state === "completed") {
    if (completedSetupMatches(input.runtime, prior, descriptor, input.workspace, input.artifact))
      return { profile, revisionID }
    input.hold(
      `Adoption ${input.phase} profile setup output changed; preserve ${input.workspace}`,
      "held",
      input.fence,
    )
    return undefined
  }
  if (prior && ["intended", "uncertain", "held"].includes(prior.state)) {
    const activityIdentity = { effectID: prior.id, payload: prior.payload }
    if (input.runtime.checkActivity(prior.id, activityIdentity)?.state === "running")
      return undefined
    await input.runtime.reconcileEffect(prior, input.fence)
    return undefined
  }
  const retry =
    prior?.state === "failed"
      ? ((JSON.parse(prior.payload) as { retry?: number }).retry ?? 0) + 1
      : 0
  const effect = input.runtime.effect(
    input.plan.id,
    input.adoption.task_id,
    null,
    "adoption-profile-setup",
    { ...descriptor.payload, retry },
    input.fence,
  )
  startSetupActivity(input, effect, profile, descriptor)
  return undefined
}
