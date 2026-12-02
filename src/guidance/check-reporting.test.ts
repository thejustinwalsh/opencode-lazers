import { expect, test } from "bun:test"
import workerSource from "../implementor.md" with { type: "text" }
import { architect } from "../architect.ts"
import { runbook } from "./index.ts"

const flat = (text: string) => text.replace(/\s+/g, " ")
const worker = flat(workerSource)
const lead = flat(architect.system ?? "")

test("a worker reports checks it ran apart from variants and keeps declared failures", () => {
  expect(worker).toContain("For each check you ran, report the result of the exact command")
  expect(worker).toContain("variants with different environment, flags or filters separately")
  expect(worker).toContain(
    "A passing variant, or a rerun of unchanged work, does not replace a declared failure",
  )
  expect(worker).toContain("intermittent failure")
  expect(worker).toContain("Commit the finished change, then end your turn with a concise handoff")
  expect(worker).toContain("runs the declared acceptance checks after your turn")
  expect(worker).toContain("tell Architect what to inspect in the live product")
})

test("a worker reports setup a result needs that is not committed, authorized or not", () => {
  expect(worker).toContain("setup outside the commit")
  expect(worker).toContain("even when advice authorized it")
})

test("the Architect prefers committed or profile toolchain discovery", () => {
  expect(lead).toContain("prefer toolchain discovery in committed source or the project profile")
  expect(lead).toContain("unrecorded machine-local setup")
})

test("an unresolved failure ends in investigation and a correction or native question", () => {
  expect(lead).toContain("Investigate every unresolved failure or blocker handed to you")
  expect(lead).toContain(
    "Ask the user only when investigation leaves a material product decision unresolved",
  )
  for (const topic of ["recovery-bundle", "takeover", "worker-concerns"] as const) {
    const text = flat(runbook(topic))
    expect(text, topic).toContain("native question")
    expect(text, topic).toMatch(/investigat/i)
  }
  const recovery = flat(runbook("recovery-bundle"))
  expect(recovery).toContain(
    "For each failed task, investigate the recorded failure, including any failed check, and correct its cause where possible. Ask through the native question tool only if investigation leaves a material product choice unresolved or access you cannot obtain blocks recovery.",
  )
  expect(recovery).toContain("continue retained work or retry if nothing can be reused")
  expect(recovery).toContain("replace the task and update dependencies")
  expect(recovery).not.toMatch(/ask.{0,80}before.{0,40}investigat/i)
  expect(recovery).not.toMatch(
    /investigat.{0,100}(?:then )?(?:ignore|leave).{0,40}(?:failed check|failure)/i,
  )
  expect(recovery).not.toContain("cannot decide leaves through `cancel`")
  expect(flat(runbook("takeover"))).not.toContain("submit` again, or cancel")
})
