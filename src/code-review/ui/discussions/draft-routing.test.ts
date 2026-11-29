import { describe, expect, test } from "bun:test"
import type { ComposerNote, ComposerQuote } from "@opencode/plugin/gui"
import type { DiscussHost } from "./draft-routing.ts"

import { discussWithArchitect } from "./draft-routing.ts"

const quote = {
  type: "quote",
  commentID: "q1",
  text: "a\nb",
  source: {},
} as unknown as ComposerQuote
const note = { type: "note", commentID: "n1", subject: "pinned" } as unknown as ComposerNote

function setup(initial: { server: string; id: string } | undefined, quotable = true) {
  let current = initial
  const waiters: (() => void)[] = []
  const setCurrent = (server: string, id: string) => {
    current = { server, id }
    for (const wake of waiters.splice(0)) wake()
  }
  const log: unknown[][] = []
  const controller = new AbortController()
  const composer = {
    quotable: () => quotable,
    attach: (part: unknown) => log.push(["attach", part]),
    focus: (id?: string) => log.push(["focus", id]),
    setText: () => log.push(["setText"]),
    insert: () => log.push(["insert"]),
  }
  const host = {
    currentSession: () => current,
    screen: () => ({ composer }),
    openSession: (s: unknown) => log.push(["open", s]),
    routed: (target: { server: string; id: string }, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        const check = () =>
          (current?.server === target.server && current.id === target.id) || signal.aborted
            ? resolve()
            : waiters.push(check)
        signal.addEventListener("abort", () => resolve(), { once: true })
        check()
      }),
    signal: controller.signal,
  } as unknown as DiscussHost
  return { host, log, setCurrent, controller }
}

const input = (architectSessionID: string | null) => ({
  server: "srv",
  architectSessionID,
  quote,
  note,
})

describe("discussWithArchitect", () => {
  test("already routed attaches note then quote and focuses quote", async () => {
    const { host, log } = setup({ server: "srv", id: "arch" })
    expect(await discussWithArchitect(host, input("arch"))).toBe("attached")
    expect(log).toEqual([
      ["attach", note],
      ["attach", quote],
      ["focus", "q1"],
    ])
  })

  test("worker routed opens Architect and attaches after the signal changes", async () => {
    const { host, log, setCurrent } = setup({ server: "srv", id: "worker" })
    const pending = discussWithArchitect(host, input("arch"))
    await Promise.resolve()
    expect(log).toEqual([["open", { server: "srv", id: "arch" }]])
    setCurrent("srv", "arch")
    expect(await pending).toBe("attached")
    expect(log.map((e) => e[0])).toEqual(["open", "attach", "attach", "focus"])
    expect(log.some((e) => e[0] === "setText" || e[0] === "insert")).toBe(false)
  })

  test("appends review attachments without replacing existing text or attachments", async () => {
    const existingNote = { type: "note", commentID: "existing-note" }
    const existingQuote = { type: "quote", commentID: "existing-quote" }
    const existingText = "draft already written"
    const { host, log } = setup({ server: "srv", id: "arch" })
    const composer = (
      host.screen() as unknown as {
        composer: {
          attach(part: unknown): void
          text?: string
          parts?: unknown[]
        }
      }
    ).composer
    composer.text = existingText
    composer.parts = [existingNote, existingQuote]
    const attach = composer.attach
    composer.attach = (part) => {
      composer.parts!.push(part)
      attach(part)
    }

    expect(await discussWithArchitect(host, input("arch"))).toBe("attached")

    expect(composer.text).toBe(existingText)
    expect(composer.parts).toEqual([existingNote, existingQuote, note, quote])
    expect(log.some((entry) => entry[0] === "setText" || entry[0] === "insert")).toBe(false)
  })

  test("no architect", async () => {
    const { host, log } = setup({ server: "srv", id: "worker" })
    expect(await discussWithArchitect(host, input(null))).toBe("no-architect")
    expect(log).toEqual([])
  })

  test("cancelled when the host aborts before routing", async () => {
    const { host, log, controller } = setup({ server: "srv", id: "worker" })
    const pending = discussWithArchitect(host, input("arch"))
    await Promise.resolve()
    controller.abort()
    expect(await pending).toBe("cancelled")
    expect(log.map((e) => e[0])).toEqual(["open"])
  })

  test("non-quotable composer gets one note with quoted lines", async () => {
    const { host, log } = setup({ server: "srv", id: "arch" }, false)
    expect(await discussWithArchitect(host, input("arch"))).toBe("attached")
    const attaches = log.filter((e) => e[0] === "attach")
    expect(attaches).toHaveLength(1)
    const attached = attaches[0]![1] as ComposerNote
    expect(attached.subject).toContain("pinned")
    expect(attached.subject).toContain("> a\n> b")
    expect(log.some((e) => e[0] === "setText" || e[0] === "insert")).toBe(false)
  })

  test("matching session IDs on another server still route to the exact Architect", async () => {
    const { host, log, setCurrent } = setup({ server: "worker-server", id: "arch" })
    const pending = discussWithArchitect(host, input("arch"))
    await Promise.resolve()
    expect(log).toEqual([["open", { server: "srv", id: "arch" }]])
    setCurrent("srv", "arch")
    expect(await pending).toBe("attached")
  })
})
