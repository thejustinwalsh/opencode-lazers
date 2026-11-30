import { expect, test } from "bun:test"

const bundle = await Bun.build({
  entrypoints: [new URL("./gui.fixture.ts", import.meta.url).pathname],
  target: "browser",
  conditions: ["browser"],
})
if (!bundle.success) throw new Error(bundle.logs.join("\n"))
const code = await bundle.outputs[0]!.text()
const { mountController } = (await import(
  `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
)) as typeof import("./gui.fixture.ts")

test("a control refusal remains visible after successful status refresh", async () => {
  const mounted = mountController({
    read: async () => ({ projectKey: "a" }),
    initialize: async () => ({ ok: false, message: "Set a Gambit Builder route in Models." }),
  })
  try {
    await mounted.controller.initialize()
    await mounted.controller.refresh()
    expect(mounted.controller.error()).toBe("Set a Gambit Builder route in Models.")
    expect(mounted.controller.notice()).toBe("")
  } finally {
    mounted.dispose()
  }
})

test("current-session changes clear old status and ignore late reads; unmount cancels requests", async () => {
  let finish: (value: unknown) => void = () => {}
  let requestSignal: AbortSignal | undefined
  const mounted = mountController({
    read: ({ sessionID }, { signal }) => {
      requestSignal = signal
      return sessionID === "a"
        ? new Promise((resolve) => {
            finish = resolve
          })
        : Promise.resolve({ projectKey: sessionID })
    },
    initialize: async () => ({ ok: true }),
  })
  try {
    mounted.switchSession("b")
    await Bun.sleep(0)
    expect(mounted.controller.status()?.projectKey).toBe("b")
    finish({ projectKey: "a" })
    await Bun.sleep(0)
    expect(mounted.controller.status()?.projectKey).toBe("b")
    mounted.dispose()
    expect(requestSignal?.aborted).toBe(true)
  } finally {
    mounted.dispose()
  }
})
