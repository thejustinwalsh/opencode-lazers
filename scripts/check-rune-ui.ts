import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const contract = fileURLToPath(
  import.meta.resolve("@opencode/rune-sdk/gui-experimental/opencode.d.ts"),
)
const sources = [...new Bun.Glob("desktop/rune/*.js").scanSync({ cwd: root })].sort()
for (const generator of [
  "port-rune-task-controls",
  "port-rune-ui-metrics",
  "port-rune-radar-sources",
  "port-rune-model-sources",
  "port-rune-model-chart",
  "port-rune-radar-models",
  "port-rune-token-speed",
]) {
  const check = Bun.spawn([process.execPath, `scripts/${generator}.ts`, "--check"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  })
  if ((await check.exited) !== 0) throw new Error(`Rune source measurements drifted: ${generator}`)
}
const result = Bun.spawn(
  [
    `${root}node_modules/.bin/tsc`,
    "--ignoreConfig",
    "--noEmit",
    "--allowJs",
    "--checkJs",
    "--strict",
    "--allowImportingTsExtensions",
    "--module",
    "preserve",
    "--moduleResolution",
    "bundler",
    "--target",
    "esnext",
    "--lib",
    "esnext,dom",
    "--types",
    "bun",
    "--skipLibCheck",
    contract,
    "src/assets.d.ts",
    "src/tasks/assets.d.ts",
    "src/webgpu/assets.d.ts",
    ...sources,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
)
if ((await result.exited) !== 0)
  throw new Error("Rune plugin does not satisfy the released host API")
