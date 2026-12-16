import type { Plugin } from "@opencode/plugin/effect"
import { GambitStore } from "../gambits/store.ts"
import { eligibleCatalog, skillRules, validateRules } from "../gambits/skills/project-map.ts"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { deriveSourceDefinition } from "../context/repo-map.ts"
import { Delivery, guidanceLedgerFor, runbook } from "../guidance/index.ts"
import type { TaskRepository } from "../storage.ts"
import { getLatestFallowConfig } from "../audit/config.ts"
import { parseProfile, profileDiff } from "./profile.ts"
import { proveProfile } from "./profile-proof.ts"
import type { ProofWorkspace } from "./profile-proof.ts"
import { activeProfileForKey, activateRevision } from "./profile-store.ts"
import { settledOnToolInterrupt } from "../tool-interruption.ts"
import { redactCommand } from "../progress/tool-detail.ts"
import { privacyStats, safeText } from "../trajectory/privacy.ts"
import { profileViewOf } from "./rpc.ts"
import { projectForDirectory } from "./registry.ts"
import { RepositoryReviewSchema } from "./setting-schemas.ts"
import { projectKeyOfDirectory, projectSettings, setProjectSetting } from "./settings.ts"
import { toolchainFacts } from "./toolchains.ts"
import { inspectHostCapabilities, type HostCapabilities } from "./host-capability.ts"
import {
  readProjectAgentSupplement,
  writeProjectAgentSupplement,
} from "./agent-instructions/store.ts"
import type { PackagedAgentID } from "../agents/packaged-instructions.ts"
import { beginSetupProgress } from "./setup/progress.ts"

const REPO_FALLOW_CONFIGS = [".fallowrc.json", ".fallowrc.jsonc", "fallow.toml", ".fallow.toml"]
const KNOWN_TOOLCHAINS = ["bun", "npm", "pnpm", "yarn", "cargo"]

const setupAgents = [
  "verifier",
  "architect",
  "implementor",
  "auditor",
] as const satisfies readonly PackagedAgentID[]
const setupAgentInstructions = z.partialRecord(
  z.enum(setupAgents),
  z.string().trim().min(1).max(2000),
)

function seedAgentInstructions(
  repository: TaskRepository,
  projectKey: string,
  inputs: z.infer<typeof setupAgentInstructions>,
) {
  return Object.fromEntries(
    Object.entries(inputs).map(([agentID, instructions]) => {
      const result = writeProjectAgentSupplement(repository, {
        projectKey,
        agentID,
        instructions,
        expectedRevision: 0,
      })
      return [agentID, result.ok ? "saved" : "kept-existing"]
    }),
  )
}

type RunningProof = {
  sessionID: string
  phase: string
  command?: string
  startedAt: number
  lastOutputAt?: number
  lastOutput?: string
}

const runningByProject = new WeakMap<TaskRepository, Set<RunningProof>>()

/**
 * `lz-project-profile`: the Architect reads what a project's profile needs, then sets the profile
 * as the one JSON document `parseProfile` validates. The runtime proves each command once in a
 * native worktree and stores the profile as the active revision in the same call; the owner edits
 * it afterwards in Settings. There is no approval step.
 */
export function registerProfileTools(
  ctx: Pick<Plugin.Context, "tool" | "permission" | "location" | "skill">,
  repository: TaskRepository,
  deps: {
    workspace: ProofWorkspace
    dataDirectory: string
    hostCapabilities?: (directory: string, remote?: string) => Promise<HostCapabilities>
  },
) {
  const running = runningByProject.get(repository) ?? new Set<RunningProof>()
  runningByProject.set(repository, running)
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "lz-project-profile",
      description:
        "Show, diagnose or set this project's verification profile. Mode show returns the active profile and any running proof's current step and latest output. Mode doctor probes Git, gh, authentication and the selected repository in the OpenCode service environment, reporting local-only and retryable outcomes. Mode set validates the profile, proves its commands in a separate worktree and saves their results. Use proofTargets to prove a test command with a small sample. Mode skill-map reads the installed skill catalog or saves repository paths for automatic matching. Mode guide returns the setup runbook. For set or agent-instructions, agentInstructions supplies project-specific defaults for unset agent supplements.",
      input: z.strictObject({
        mode: z
          .enum([
            "show",
            "guide",
            "doctor",
            "set",
            "propose",
            "agent-instructions",
            "repository-review",
            "skill-map",
          ])
          .default("show"),
        remote: z
          .string()
          .regex(/^[\w][\w./-]*$/)
          .optional()
          .describe("The Git remote to inspect in doctor mode, such as github or upstream."),
        repositoryReview: RepositoryReviewSchema.optional().describe(
          "Repository approval minimum, Actions job names to retry, and review app logins to mention.",
        ),
        skillRules: skillRules.optional(),
        expectedRevision: z.int().nonnegative().optional(),
        profile: z.unknown().optional().describe("the profile JSON, for set"),
        reason: z.string().min(1).max(2000).optional().describe("why, for set"),
        agentInstructions: setupAgentInstructions
          .optional()
          .describe(
            "Project-only role instructions. For Verifier, include the real launch, environment, interaction tool and test data discovered during setup. Existing project instructions stay in place.",
          ),
        proofTargets: z
          .record(z.string(), z.array(z.string()))
          .optional()
          .describe("files appended to a verify command for its proof, by verify id"),
      }),
      output: z.record(z.string(), z.unknown()),
      options: { codemode: true, permission: "lz-project-profile" },
      execute: (input, call) =>
        ctx.permission
          .assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "lz-project-profile",
            resources: [ctx.location.directory],
          })
          .pipe(
            Effect.flatMap(() => {
              const work = settledOnToolInterrupt(
                async (signal): Promise<{ content: string; output: Record<string, unknown> }> => {
                  const reply = (output: Record<string, unknown>) => ({
                    content: JSON.stringify(output),
                    output,
                  })
                  if (input.mode === "guide") return reply({ guidance: runbook("project-setup") })
                  const directory = repository.projectDirectory
                  if (input.mode === "doctor")
                    return reply({
                      host: await (
                        deps.hostCapabilities ??
                        ((path, remote) => inspectHostCapabilities(path, { remote }))
                      )(directory, input.remote),
                    })
                  const key = projectKeyOfDirectory(repository, directory)
                  if (!key) return reply({ refused: "PROJECT_NOT_REGISTERED" })
                  if (input.mode === "skill-map") {
                    const response = await Effect.runPromise(
                      ctx.skill.list({ location: { directory } }),
                      { signal },
                    )
                    const catalog = eligibleCatalog(response.data)
                    const store = new GambitStore(repository)
                    if (input.skillRules) {
                      if (input.expectedRevision === undefined)
                        return reply({ refused: "EXPECTED_REVISION_REQUIRED" })
                      const issue = await validateRules(directory, input.skillRules, catalog)
                      if (issue) return reply({ refused: "INVALID_SKILL_RULE", issue })
                      if (!store.saveSkillMap(input.expectedRevision, input.skillRules))
                        return reply({
                          refused: "REVISION_CHANGED",
                          instruction: "Read the skill map again and reconcile your changes.",
                        })
                    }
                    const map = store.skillMap()
                    return reply({
                      catalog,
                      revision: map?.revision ?? 0,
                      reviewedAt: map?.reviewedAt ?? null,
                      rules: map?.rules ?? [],
                      guidance: runbook("project-skills"),
                    })
                  }
                  if (input.mode === "repository-review") {
                    if (input.repositoryReview)
                      setProjectSetting(repository, key, "repositoryReview", {
                        ...projectSettings(repository, key).repositoryReview,
                        ...input.repositoryReview,
                      })
                    return reply({
                      repositoryReview: projectSettings(repository, key).repositoryReview,
                    })
                  }
                  if (input.mode === "agent-instructions")
                    return reply({
                      agentInstructions: seedAgentInstructions(
                        repository,
                        key,
                        input.agentInstructions ?? {},
                      ),
                    })
                  if (input.mode === "show") {
                    const view = profileViewOf(repository, key)
                    return reply({
                      projectKey: key,
                      repositoryReview: projectSettings(repository, key).repositoryReview,
                      agentInstructionRevisions: Object.fromEntries(
                        setupAgents.map((agentID) => [
                          agentID,
                          readProjectAgentSupplement(repository, key, agentID).revision,
                        ]),
                      ),
                      runningProofs: [...running],
                      code: projectForDirectory(repository, directory)?.code ?? "",
                      ...(view.active ? { active: view.active } : {}),
                      ...(view.legacySource ? { legacySource: view.legacySource } : {}),
                      derivedSource: await deriveSourceDefinition(directory),
                      hardenedInstalls: Object.fromEntries(
                        KNOWN_TOOLCHAINS.flatMap((name) => {
                          const argv = toolchainFacts(name).hardenedInstall(directory)
                          return argv ? [[name, argv.join(" ")]] : []
                        }),
                      ),
                      fallowConfig: {
                        repositoryFile: REPO_FALLOW_CONFIGS.some((name) =>
                          existsSync(join(directory, name)),
                        ),
                        stored: getLatestFallowConfig(repository) !== undefined,
                      },
                    })
                  }
                  const parsed = parseProfile(input.profile)
                  if (!parsed.ok)
                    return reply({ refused: "PROFILE_INVALID", issues: parsed.issues })
                  const status: RunningProof = {
                    sessionID: call.sessionID,
                    phase: "Preparing profile proof",
                    startedAt: Date.now(),
                  }
                  const pending: Record<"stdout" | "stderr", string | null> = {
                    stdout: "",
                    stderr: "",
                  }
                  let progress: ReturnType<typeof beginSetupProgress> | undefined
                  const observeSetup = (observe: () => void) => {
                    try {
                      observe()
                    } catch {
                      // The advisory snapshot cannot stop the profile proof.
                      progress = undefined
                    }
                  }
                  observeSetup(() => {
                    progress = beginSetupProgress(repository, key, parsed.profile)
                  })
                  running.add(status)
                  try {
                    const proof = await proveProfile({
                      projectDirectory: directory,
                      dataDirectory: deps.dataDirectory,
                      profile: parsed.profile,
                      ...(input.proofTargets ? { proofTargets: input.proofTargets } : {}),
                      workspace: deps.workspace,
                      repository,
                      signal,
                      onPhase: async (phase, command) => {
                        Object.assign(status, { phase, startedAt: Date.now() })
                        observeSetup(() => progress?.updatePhase(phase, status.startedAt))
                        if (command)
                          status.command = safeText(redactCommand(command), privacyStats(), 400)
                        else delete status.command
                        delete status.lastOutput
                        delete status.lastOutputAt
                        pending.stdout = pending.stderr = ""
                        await Effect.runPromise(
                          call.progress({ title: `Profile setup · ${phase}` }),
                          { signal },
                        )
                      },
                      onOutput: (stream, chunk) => {
                        status.lastOutputAt = Date.now()
                        observeSetup(() => progress?.recordOutput(status.lastOutputAt))
                        const decoded = Buffer.from(chunk).toString("utf8")
                        if (pending[stream] === null && !decoded.includes("\n")) return
                        const text =
                          pending[stream] === null
                            ? decoded.slice(decoded.indexOf("\n") + 1)
                            : pending[stream] + decoded
                        const lines = text.split(/\r?\n/)
                        const partial = lines.pop()!
                        pending[stream] = partial.length <= 4096 ? partial : null
                        const line = lines.findLast((value) => value.trim() && value.length <= 4096)
                        if (line)
                          status.lastOutput = safeText(Bun.stripANSI(line), privacyStats(), 400)
                      },
                    })
                    signal.throwIfAborted()
                    const before = activeProfileForKey(repository, key)?.profile
                    const row = activateRevision(repository, {
                      projectKey: key,
                      profile: parsed.profile,
                      author: { kind: "architect", sessionID: call.sessionID, agent: call.agent },
                      reason: input.reason ?? "Set by the Architect",
                      proofs: proof.proofs,
                      mapPreview: proof.mapPreview,
                    })
                    const delivery = new Delivery(call.sessionID, guidanceLedgerFor(repository))
                    const output = {
                      revision: row.revision,
                      state: "active",
                      ...(input.agentInstructions
                        ? {
                            agentInstructions: seedAgentInstructions(
                              repository,
                              key,
                              input.agentInstructions,
                            ),
                          }
                        : {}),
                      proofs: row.proofs,
                      mapPreview: proof.mapPreview,
                      changes: profileDiff(before, parsed.profile),
                      next: "This profile is active now. The owner can edit it in Settings, LAZERS, Projects, this project, Verification. A command whose proof failed is shown as failing, and a failing fix or install is not run unattended.",
                      guidance: delivery.once("project-setup"),
                    }
                    delivery.commit()
                    return reply(output)
                  } finally {
                    observeSetup(() => progress?.finish())
                    running.delete(status)
                  }
                },
              )
              return call.cancel
                ? Effect.raceFirst(
                    work,
                    call.cancel.pipe(
                      Effect.andThen(
                        Effect.fail(
                          new Tool.Error({
                            message:
                              "Profile setup stopped. Run lz-project-profile in show mode to see the active revision before retrying.",
                          }),
                        ),
                      ),
                    ),
                  )
                : work
            }),
          ),
    })
  })
}
