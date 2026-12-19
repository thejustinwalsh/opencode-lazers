import { expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runOwnedTestProcess } from "../../src/audit/wasm/owned-test-process.ts"
// These modules are loaded by owned child processes and OpenCode's plugin loader.
import type {} from "./native-worktree-cow.scenario.ts"
import type {} from "./native-feature.scenario.ts"
import type {} from "./native-host.scenario.ts"
import type {} from "./native-provider-failure.scenario.ts"
import type {} from "./native-omitted-completion.scenario.ts"
import type {} from "./native-queue-review.scenario.ts"
import type {} from "./native-review-wake.scenario.ts"
import type {} from "./native-setup-mcp.scenario.ts"
import type {} from "./native-restart.scenario.ts"
import type {} from "./native-scheduler-support.ts"
import type {} from "./native-scheduler.scenario.ts"
import type {} from "./native-shared-shell-attribution.scenario.ts"
import type {} from "./native-server.scenario.ts"
import type {} from "./native-target-handoff.scenario.ts"
import type {} from "./native-verifier.scenario.ts"

const SCENARIOS = [
  ["native copy-on-write checkout survives a restart", "native-worktree-cow.scenario.ts"],
  ["native feature journey through local landing", "native-feature.scenario.ts"],
  ["native embedded provider tool roundtrip", "native-host.scenario.ts"],
  ["public ServerFetch native session transport", "native-server.scenario.ts"],
  ["native scheduler dispatch and retry", "native-scheduler.scenario.ts"],
  [
    "shared native worker settles with a foreign shell in its checkout",
    "native-shared-shell-attribution.scenario.ts",
  ],
  ["native terminal failure and independent dispatch", "native-provider-failure.scenario.ts"],
  ["native omitted completion recovery", "native-omitted-completion.scenario.ts"],
  ["native restart and interrupted-attempt recovery", "native-restart.scenario.ts"],
  ["native review wake ownership across restart", "native-review-wake.scenario.ts"],
  ["native mock model reads the setup MCP card", "native-setup-mcp.scenario.ts"],
  ["native queue review follows the current recipient", "native-queue-review.scenario.ts"],
  ["native staged verifier dispatch", "native-verifier.scenario.ts"],
  ["native target handoff survives restart", "native-target-handoff.scenario.ts"],
] as const

for (const [name, file] of SCENARIOS) {
  test(name, async () => {
    const home = await mkdtemp(join(tmpdir(), "lazers-native-provider-loop-child-"))
    const scenarioPath = join(import.meta.dir, file)
    try {
      const env = isolatedEnvironment(home)
      const result = await runOwnedTestProcess(
        [process.execPath, "test", "--timeout", "120000", scenarioPath],
        {
          timeoutMs: 120_000,
          cwd: join(import.meta.dir, "../.."),
          env,
          forwardOutput: false,
        },
      )
      const output = `${result.stdout}\n${result.stderr}`
      if (result.exitCode !== 0)
        throw new Error(`${name} child exited ${result.exitCode}:\n${output.slice(-12_000)}`)
      expect(output).toContain("Ran 1 test across 1 file.")
      expect(output).toContain("1 pass")
      expect(output).not.toContain("0 pass")
    } finally {
      try {
        await removeFixtureStates(join(home, "fixture-cleanup.json"))
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    }
  })
}

function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const credentials = /(?:KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL|AUTH|OPENCODE|NPM_CONFIG)/i
  // Git's injected config is a count plus paired variables. Keeping the count or values
  // after stripping credential-bearing keys breaks every Git invocation in the isolated child.
  const injectedGitConfig = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !credentials.test(key) && !injectedGitConfig.test(key),
    ),
  ) as NodeJS.ProcessEnv
  if (!environment.GIT_CONFIG_GLOBAL) {
    // Isolating HOME must retain the configured commit identity, without copying credentials
    // or the rest of the caller's Git configuration into the fixture.
    const config = join(home, "gitconfig")
    for (const key of ["user.name", "user.email"]) {
      const read = Bun.spawnSync(["git", "config", "--get", key])
      if (read.exitCode !== 0) throw new Error(`Native fixture requires configured Git ${key}`)
      const write = Bun.spawnSync([
        "git",
        "config",
        "--file",
        config,
        key,
        read.stdout.toString().trim(),
      ])
      if (write.exitCode !== 0) throw new Error(`Cannot prepare fixture Git ${key}`)
    }
    environment.GIT_CONFIG_GLOBAL = config
  }
  environment.HOME = home
  environment.XDG_CONFIG_HOME = join(home, "xdg-config")
  environment.XDG_DATA_HOME = join(home, "xdg-data")
  environment.XDG_STATE_HOME = join(home, "xdg-state")
  environment.LAZERS_NATIVE_PROVIDER_LOOP_CLEANUP_MANIFEST = join(home, "fixture-cleanup.json")
  return environment
}

async function removeFixtureStates(manifest: string) {
  let states: unknown
  try {
    states = JSON.parse(await readFile(manifest, "utf8"))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
  if (!Array.isArray(states) || !states.every((state) => typeof state === "string"))
    throw new Error(`Invalid native fixture cleanup manifest: ${manifest}`)
  const temporaryRoot = await realpath(tmpdir())
  for (const state of states) {
    if (!state.startsWith(join(temporaryRoot, "lazers-native-provider-server-")))
      throw new Error(`Refusing to remove a non-fixture state directory: ${state}`)
    await rm(state, { recursive: true, force: true })
  }
}
