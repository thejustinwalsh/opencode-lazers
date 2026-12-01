import { afterEach, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { deriveSourceDefinition } from "../../../src/context/repo-map.ts"
import { parseProfile } from "../../../src/projects/profile.ts"
import {
  fakeTools,
  fixtureRepo,
  requireToolchain,
  toolchainAvailable,
  type Availability,
} from "./toolchain.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
const git = (cwd: string, args: string[]) =>
  Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe" }).stdout.toString().trim()
const missing = (name: string): Availability => ({ available: false, reason: `${name} is absent` })

function writeExecutable(path: string, body: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`)
  chmodSync(path, 0o755)
}

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const previous = new Map<string, string | undefined>()
  for (const key of Object.keys(values)) previous.set(key, process.env[key])
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    return run()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test("a fixture copy is a clean git repository whose HEAD holds the lockfile", () => {
  for (const [name, lock] of [
    ["cargo-min", "Cargo.lock"],
    ["npm-eslint-vitest", "package-lock.json"],
  ] as const) {
    const fixture = fixtureRepo(name)
    cleanups.push(fixture.cleanup)
    expect(git(fixture.root, ["status", "--porcelain"])).toBe("")
    expect(git(fixture.root, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n")).toContain(lock)
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(fixture.base)
  }
})

test("a fake tool is an executable that writes its marker and exits non-zero", () => {
  const tools = fakeTools({ cargo: '#!/bin/sh\necho fake-cargo "$@" > "$MARKER"\nexit 3' })
  cleanups.push(tools.cleanup)
  const marker = join(tools.bin, "marker.txt")
  const result = Bun.spawnSync([join(tools.bin, "cargo"), "test", "--locked"], {
    env: { ...process.env, MARKER: marker },
  })
  expect(result.exitCode).toBe(3)
  expect(existsSync(marker)).toBe(true)
  expect(readFileSync(marker, "utf8").trim()).toBe("fake-cargo test --locked")
})

test("cargo availability follows current PATH and HOME, including restored inputs", () => {
  const homes = fakeTools({})
  const pathMissing = fakeTools({ cargo: "#!/bin/sh\nexit 8" })
  const pathAvailable = fakeTools({ cargo: "#!/bin/sh\nexit 0" })
  cleanups.push(homes.cleanup, pathMissing.cleanup, pathAvailable.cleanup)

  const homeA = join(homes.bin, "home-a")
  const homeB = join(homes.bin, "home-b")
  writeExecutable(join(homeA, ".cargo", "bin", "cargo"), "#!/bin/sh\nexit 8")
  writeExecutable(join(homeB, ".cargo", "bin", "cargo"), "#!/bin/sh\nexit 0")

  withEnv({ PATH: "", HOME: homeA, CARGO_HOME: "" }, () => {
    expect(toolchainAvailable("cargo").available).toBe(false)
    process.env.HOME = homeB
    expect(toolchainAvailable("cargo").available).toBe(true)
    process.env.HOME = homeA
    expect(toolchainAvailable("cargo").available).toBe(false)

    process.env.PATH = pathMissing.bin
    expect(toolchainAvailable("cargo").available).toBe(false)
    process.env.PATH = pathAvailable.bin
    expect(toolchainAvailable("cargo").available).toBe(true)
    process.env.PATH = pathMissing.bin
    expect(toolchainAvailable("cargo").available).toBe(false)
  })
})

test("cargo with a missing interpreter follows the optional and required gates", () => {
  const tools = fakeTools({ cargo: "#!/definitely/missing/cargo-interpreter\nexit 0" })
  cleanups.push(tools.cleanup)
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    withEnv({ PATH: tools.bin, LAZERS_REQUIRE_TOOLCHAINS: undefined }, () => {
      expect(requireToolchain("cargo", "builds the fixture")).toBe(false)
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/^SKIPPED \(cargo cannot run here .+\): builds the fixture$/),
      )
      process.env.LAZERS_REQUIRE_TOOLCHAINS = "1"
      expect(() => requireToolchain("cargo", "builds the fixture")).toThrow(
        "Toolchain cargo is required by LAZERS_REQUIRE_TOOLCHAINS: cargo cannot run here",
      )
    })
  } finally {
    warn.mockRestore()
  }
})

test("npm cache probes distinguish a missing runtime and retry cache misses", () => {
  const tools = fakeTools({})
  cleanups.push(tools.cleanup)
  const npm = join(tools.bin, "npm")
  const emptyCache = join(tools.bin, "empty-cache")
  const populatedCache = join(tools.bin, "populated-cache")
  const script = `#!/bin/sh
if [ "$npm_config_cache" = "$EMPTY_CACHE" ]; then
  echo "npm error code ENOTCACHED" >&2
  echo "cache mode is 'only-if-cached' but no cached response is available" >&2
  exit 1
fi
exit 0
`

  withEnv(
    {
      PATH: tools.bin,
      HOME: join(tools.bin, "home"),
      EMPTY_CACHE: emptyCache,
      npm_config_cache: emptyCache,
      LAZERS_REQUIRE_TOOLCHAINS: undefined,
    },
    () => {
      writeExecutable(npm, script)
      const cacheMiss = toolchainAvailable("npm-cache")
      expect(cacheMiss.available).toBe(false)
      expect(cacheMiss.reason).toContain("npm cache lacks the fixture's packages")

      process.env.npm_config_cache = populatedCache
      expect(toolchainAvailable("npm-cache")).toEqual({ available: true, reason: "" })
      process.env.npm_config_cache = emptyCache
      expect(toolchainAvailable("npm-cache").reason).toContain("npm cache lacks the fixture's packages")

      writeExecutable(npm, "#!/definitely/missing/npm-interpreter\nexit 0")
      const missingRuntime = toolchainAvailable("npm-cache")
      expect(missingRuntime.available).toBe(false)
      expect(missingRuntime.reason).toContain("npm cannot run here")
      expect(missingRuntime.reason).not.toContain("npm cache lacks")

      const warn = spyOn(console, "warn").mockImplementation(() => {})
      try {
        expect(requireToolchain("npm-cache", "installs fixture packages")).toBe(false)
        expect(warn).toHaveBeenCalledWith(
          `SKIPPED (${missingRuntime.reason}): installs fixture packages`,
        )
        process.env.LAZERS_REQUIRE_TOOLCHAINS = "1"
        expect(() => requireToolchain("npm-cache", "installs fixture packages")).toThrow(
          "Toolchain npm-cache is required by LAZERS_REQUIRE_TOOLCHAINS",
        )
      } finally {
        warn.mockRestore()
      }
    },
  )
})

test("npm cache readiness preserves PATH order for npm's Node interpreter", () => {
  const earlier = fakeTools({ node: "#!/bin/sh\nexit 127" })
  const later = fakeTools({ npm: "#!/usr/bin/env node", node: "#!/bin/sh\nexit 0" })
  cleanups.push(earlier.cleanup, later.cleanup)

  withEnv({ PATH: [earlier.bin, later.bin].join(delimiter) }, () => {
    expect(toolchainAvailable("npm-cache")).toEqual({
      available: false,
      reason: "npm cannot run here (exit 127)",
    })
  })
})

test("npm cache readiness does not accept npm found only in a known home", () => {
  const tools = fakeTools({})
  const home = join(tools.bin, "home")
  cleanups.push(tools.cleanup)
  writeExecutable(join(home, ".local", "bin", "npm"), "#!/bin/sh\nexit 0")

  withEnv({ PATH: tools.bin, HOME: home }, () => {
    expect(toolchainAvailable("npm-cache")).toEqual({
      available: false,
      reason: "npm not found on PATH",
    })
  })
})

test("a missing toolchain warns loudly and reports unavailable", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    withEnv({ LAZERS_REQUIRE_TOOLCHAINS: undefined }, () => {
      expect(requireToolchain("cargo", "builds the fixture", missing)).toBe(false)
    })
    expect(warn).toHaveBeenCalledWith("SKIPPED (cargo is absent): builds the fixture")
  } finally {
    warn.mockRestore()
  }
})

test("under LAZERS_REQUIRE_TOOLCHAINS=1 a missing toolchain throws", () => {
  withEnv({ LAZERS_REQUIRE_TOOLCHAINS: "1" }, () => {
    expect(() => requireToolchain("cargo", "builds the fixture", missing)).toThrow(
      "Toolchain cargo is required by LAZERS_REQUIRE_TOOLCHAINS",
    )
    expect(requireToolchain("cargo", "t", () => ({ available: true, reason: "" }))).toBe(true)
  })
})

test("availability reports a reason for every name", () => {
  for (const name of ["cargo", "npm", "npm-cache"] as const) {
    const result = toolchainAvailable(name)
    expect(typeof result.available).toBe("boolean")
    if (!result.available) expect(result.reason.length).toBeGreaterThan(0)
  }
})

test("this repository's profile parses and its exclude is what derivation returns", async () => {
  const raw = JSON.parse(readFileSync(join(import.meta.dir, "lazers.profile.json"), "utf8"))
  const parsed = parseProfile(raw)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  const root = join(import.meta.dir, "..", "..", "..")
  expect(parsed.profile.source.exclude).toEqual((await deriveSourceDefinition(root)).exclude)
  expect(parsed.profile.toolchains).toEqual(["bun"])
})
