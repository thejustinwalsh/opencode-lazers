import { expect, test } from "bun:test"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Window } from "happy-dom"
import type {
  setupDashboard as SetupDashboard,
  Command as CommandKind,
  TitlebarItem as TitlebarItemKind,
  createRoot as CreateRoot,
} from "./entry.ts"
const dom = new Window()
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
Object.defineProperty(globalThis, "window", { configurable: true, value: dom })
const output = fileURLToPath(
  new URL("../../node_modules/.cache/dashboard-shell-test", import.meta.url),
)
await build({
  configFile: false,
  logLevel: "silent",
  resolve: { conditions: ["browser", "development", "module"] },
  plugins: [solid()],
  build: {
    outDir: output,
    emptyOutDir: true,
    minify: false,
    lib: {
      entry: fileURLToPath(new URL("./entry.ts", import.meta.url)),
      formats: ["es"],
      fileName: "entry",
    },
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
const { setupDashboard, Command, TitlebarItem, createRoot } = (await import(
  pathToFileURL(`${output}/entry.js`).href
)) as {
  setupDashboard: typeof SetupDashboard
  Command: typeof CommandKind
  TitlebarItem: typeof TitlebarItemKind
  createRoot: typeof CreateRoot
}
if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
else delete (globalThis as Record<string, unknown>).window
import { previewFlow } from "../../src/dashboard/preview.ts"

test("global launchers share one dialog without consulting a session", () => {
  const entries: Array<{ kind: unknown; value: unknown }> = []
  let opens = 0
  let closes = 0
  const context = {
    add: (kind: unknown, value: unknown) => entries.push({ kind, value }),
    dialogs: {
      open: () => {
        opens++
        return {
          close: () => {
            closes++
          },
        }
      },
    },
    sessions: {
      current: () => {
        throw new Error("session must not be read")
      },
    },
  }
  createRoot((dispose) => {
    setupDashboard(context as never)
    const button = entries.find((entry) => entry.kind === TitlebarItem)?.value as {
      run: () => void
    }
    const command = entries.find((entry) => entry.kind === Command)?.value as {
      run: () => void
      section: string
      slash?: unknown
    }
    expect(command.section).toBe("general")
    expect(command.slash).toBeUndefined()
    button.run()
    command.run()
    expect(opens).toBe(1)
    dispose()
    expect(closes).toBe(1)
    button.run()
    expect(opens).toBe(1)
  })
})

test("preview flows connect existing sample nodes", () => {
  expect(previewFlow.edges.length).toBeGreaterThan(0)
  for (const edge of previewFlow.edges) {
    expect(previewFlow.sessions.some((session) => session.sessionID === edge.sessionID)).toBe(true)
    expect(previewFlow.destinations.some((destination) => destination.id === edge.destID)).toBe(
      true,
    )
  }
})
