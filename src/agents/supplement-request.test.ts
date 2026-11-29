import { expect, test } from "bun:test"
import type { SystemPart } from "@opencode/ai/effect"
import { projectCurrentSupplement } from "./supplement-request.ts"

const key = "api/lazers-project-agent-supplement"

test("source provenance, not text similarity, defines ownership; replay and clear are idempotent", () => {
  const duplicate = "supplement-shaped native text"
  const sources = [
    { key: "native", text: duplicate },
    { key, text: duplicate },
    { key: "agents", text: "AGENTS text" },
  ]
  const metadata = { experimental: { instructions: sources }, retained: { provider: true } }
  const part: SystemPart = {
    type: "text",
    text: sources.map((source) => source.text).join("\n\n"),
    metadata,
  }
  const system = [part]
  projectCurrentSupplement(system, key, "v2")
  expect(system[0]?.text).toBe(`${duplicate}\n\nAGENTS text`)
  expect(system[0]?.metadata).toBe(metadata)
  expect(metadata.experimental.instructions).toBe(sources)
  projectCurrentSupplement(system, key, "v3")
  expect(system.map((value) => value.text)).toEqual([`${duplicate}\n\nAGENTS text`, "v3"])
  projectCurrentSupplement(system, key, null)
  projectCurrentSupplement(system, key, null)
  expect(system.map((value) => value.text)).toEqual([`${duplicate}\n\nAGENTS text`])
})

test("clear removes an owned-only baseline, not unrelated parts or their metadata", () => {
  const native: SystemPart = { type: "text", text: "native", metadata: { keep: true } }
  const system: SystemPart[] = [
    native,
    {
      type: "text",
      text: "old",
      metadata: { experimental: { instructions: [{ key, text: "old" }] } },
    },
  ]
  projectCurrentSupplement(system, key, null)
  expect(system).toEqual([native])
  expect(system[0]).toBe(native)
})

test("unproven hook-modified text is neither guessed nor partially mutated", () => {
  const part: SystemPart = {
    type: "text",
    text: "another hook replaced the original",
    metadata: { experimental: { instructions: [{ key, text: "old" }] } },
  }
  const system = [part]
  expect(() => projectCurrentSupplement(system, key, "new")).toThrow("native source provenance")
  expect(system).toEqual([part])
  expect(system[0]).toBe(part)
})

test("absent source gets one current request part; native lookalike text survives clear", () => {
  const native: SystemPart = { type: "text", text: "current" }
  const system = [native]
  projectCurrentSupplement(system, key, "current")
  projectCurrentSupplement(system, key, "current")
  expect(system).toHaveLength(2)
  projectCurrentSupplement(system, key, null)
  expect(system).toEqual([native])
})
