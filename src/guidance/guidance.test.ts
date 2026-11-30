import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  Delivery,
  GuidanceLedger,
  guidanceLedgerFor,
  installGuidanceSchema,
  pointer,
  runbook,
  runbooks,
} from "./index.ts"
import type { HostMessageClient } from "../core/host-messages.ts"
import { FallowAcceptance } from "../audit/contract.ts"
import { coalescedOutcomeText, outcomeText } from "../runner/outcome.ts"
import { divergenceReason } from "../runner/scope.ts"
import { PACKAGED_AGENT_INSTRUCTIONS } from "../agents/packaged-instructions.ts"
import { TaskRepository } from "../storage.ts"

const here = import.meta.dir
const src = join(here, "..")

test("shipped roles and situational guidance do not name development-process actors", () => {
  for (const text of [...Object.values(PACKAGED_AGENT_INSTRUCTIONS), ...Object.values(runbooks)])
    expect(text).not.toMatch(/\b(driver|dogfood|external operator|impersonation)\b/i)
})

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

test("every runbook file is registered and every registered runbook is rendered by a notice or result", () => {
  const files = readdirSync(here).filter((name) => name.endsWith(".md"))
  const index = readFileSync(join(here, "index.ts"), "utf8")
  for (const file of files) expect(index).toContain(`"./${file}"`)
  expect(files.length).toBe(Object.keys(runbooks).length)
  const renderers = sources(src)
    .filter((path) => path !== join(here, "index.ts"))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n")
  for (const topic of Object.keys(runbooks))
    expect(renderers).toMatch(new RegExp(`(runbook|once)\\(\\s*"${topic}"`))
})

test("no runbook sentence is also written in a standing prompt", () => {
  const prompts = ["../architect.md", "../implementor.md"].map((path) =>
    readFileSync(join(here, path), "utf8").replace(/\s+/g, " "),
  )
  for (const [topic, text] of Object.entries(runbooks))
    for (const line of text.split("\n").filter((l) => l.length > 50))
      for (const prompt of prompts)
        expect(prompt, `${topic}: ${line}`).not.toContain(line.trim().replace(/\s+/g, " "))
})

const finding = {
  id: "f1",
  rule: "added-suppression",
  class: "dead-code",
  severity: "warn",
  attribution: "introduced",
  file: "src/a.ts",
  line: 3,
  message: "suppression added",
  suppression: { kinds: ["unused-export"], reason: "consumed by LZ-1" },
}
const fallow = FallowAcceptance.parse({
  package: {
    verdict: "warn",
    base: "a",
    config: { source: "repo", classesNotChecked: [] },
    thresholds: { cyclomatic: 20, cognitive: 15 },
    findings: [finding],
    summary: { errors: 0, warnings: 1, inherited: 0 },
    timings: { elapsedMs: 1 },
  },
})
const accepted = JSON.stringify({ status: "task-accepted", fallow })
const planAccepted = JSON.stringify({ status: "accepted", fallow })

test("the suppression runbook rides the first suppression notice of a plan and a pointer follows", () => {
  const ledger = new GuidanceLedger()
  const first = new Delivery("architect-1", ledger)
  const one = coalescedOutcomeText([{ planID: "p1", payload: accepted }], "LZ", first)
  expect(one).toContain(runbook("fallow-suppressions"))
  // Not committed yet (the send failed): the runbook is sent again.
  const retry = new Delivery("architect-1", ledger)
  expect(coalescedOutcomeText([{ planID: "p1", payload: accepted }], "LZ", retry)).toContain(
    runbook("fallow-suppressions"),
  )
  retry.commit()
  const later = new Delivery("architect-1", ledger)
  const two = coalescedOutcomeText([{ planID: "p1", payload: accepted }], "LZ", later)
  expect(two).not.toContain(runbook("fallow-suppressions"))
  expect(two).toContain(pointer("fallow-suppressions"))
  expect(two).toContain('mode: "guide", topic: "suppressions"')
  // Another plan, and another session, each start with the runbook.
  expect(
    coalescedOutcomeText(
      [{ planID: "p2", payload: accepted }],
      "LZ",
      new Delivery("architect-1", ledger),
    ),
  ).toContain(runbook("fallow-suppressions"))
  expect(
    coalescedOutcomeText(
      [{ planID: "p1", payload: accepted }],
      "LZ",
      new Delivery("architect-2", ledger),
    ),
  ).toContain(runbook("fallow-suppressions"))
})

test("durable delivery knowledge survives restart and follows the native context boundary", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-guidance-ledger-"))
  const path = join(directory, "tasks.sqlite")
  const firstRepository = new TaskRepository(path, directory)
  firstRepository.atomic((db) => {
    installGuidanceSchema(db)
    db.query("INSERT INTO guidance_contexts(session_id,generation,boundary) VALUES(?,?,?)").run(
      "architect-1",
      0,
      "none",
    )
    db.query("INSERT INTO guidance_contexts(session_id,generation,boundary) VALUES(?,?,?)").run(
      "late-session",
      0,
      "none",
    )
  })
  let boundary = "none"
  const nativeRequests: unknown[] = []
  const native = {
    message: {
      list: async (input: unknown) => {
        nativeRequests.push(input)
        return {
          data:
            boundary === "none"
              ? []
              : [{ id: boundary, type: "compaction", time: { created: 42 } }],
          cursor: {},
        }
      },
    },
  } as unknown as HostMessageClient
  const first = guidanceLedgerFor(firstRepository)
  await first.refreshNativeBoundary(native, "architect-1")
  const delivery = new Delivery("architect-1", first)
  expect(delivery.once("project-setup")).toBe(runbook("project-setup"))
  delivery.commit()
  const newSessionDelivery = new Delivery("new-session", first)
  expect(newSessionDelivery.once("project-setup")).toBe(runbook("project-setup"))
  newSessionDelivery.commit()
  expect(new Delivery("new-session", first).once("project-setup")).toBe(pointer("project-setup"))
  firstRepository.close()

  const reopenedRepository = new TaskRepository(path, directory)
  const reopened = new GuidanceLedger(reopenedRepository)
  const secondRepository = new TaskRepository(path, directory)
  const secondView = new GuidanceLedger(secondRepository)
  await reopened.refreshNativeBoundary(native, "architect-1")
  await secondView.refreshNativeBoundary(native, "architect-1")
  expect(new Delivery("architect-1", reopened).once("project-setup")).toBe(pointer("project-setup"))
  // A second ledger observes the DB boundary after the first facade handles native compaction.
  reopened.clearSession("architect-1")
  expect(new Delivery("architect-1", reopened).once("project-setup")).toBe(runbook("project-setup"))
  expect(new Delivery("architect-1", secondView).once("project-setup")).toBe(
    runbook("project-setup"),
  )
  const afterEvent = new Delivery("architect-1", reopened)
  expect(afterEvent.once("project-setup")).toBe(runbook("project-setup"))
  afterEvent.commit()
  boundary = "compaction-1"
  await reopened.refreshNativeBoundary(native, "architect-1")
  expect(new Delivery("architect-1", reopened).once("project-setup")).toBe(pointer("project-setup"))
  // A stale facade must not replace the freshly observed native boundary in the shared DB.
  expect(new Delivery("architect-1", secondView).once("project-setup")).toBe(
    runbook("project-setup"),
  )
  expect(new Delivery("architect-1", reopened).once("project-setup")).toBe(pointer("project-setup"))
  await secondView.refreshNativeBoundary(native, "architect-1")
  expect(new Delivery("architect-1", secondView).once("project-setup")).toBe(
    pointer("project-setup"),
  )
  // A service restart reads the native compaction message, not our stale projection.
  boundary = "compaction-2"
  const afterOfflineCompaction = new GuidanceLedger(secondRepository)
  await afterOfflineCompaction.refreshNativeBoundary(native, "architect-1")
  expect(new Delivery("architect-1", afterOfflineCompaction).once("project-setup")).toBe(
    runbook("project-setup"),
  )
  expect(
    nativeRequests.every((input) => {
      const request = input as { type?: unknown; order?: unknown; limit?: unknown }
      return request.type === "compaction" && request.order === "desc" && request.limit === 1
    }),
  ).toBe(true)
  const unavailable = new GuidanceLedger(secondRepository)
  await unavailable.refreshNativeBoundary(
    {
      message: { list: async () => Promise.reject(new Error("host unavailable")) },
    } as unknown as HostMessageClient,
    "architect-1",
  )
  expect(new Delivery("architect-1", unavailable).once("project-setup")).toBe(
    runbook("project-setup"),
  )
  const delayed = new Delivery("late-session", reopened)
  expect(delayed.once("project-setup")).toBe(runbook("project-setup"))
  reopened.clearSession("late-session")
  delayed.commit()
  expect(new Delivery("late-session", secondView).once("project-setup")).toBe(
    runbook("project-setup"),
  )
  const restartedAfterPendingReset = new GuidanceLedger(secondRepository)
  await restartedAfterPendingReset.refreshNativeBoundary(native, "late-session")
  expect(new Delivery("late-session", restartedAfterPendingReset).once("project-setup")).toBe(
    runbook("project-setup"),
  )
  reopenedRepository.close()
  secondRepository.close()
  rmSync(directory, { recursive: true, force: true })
})

test("a late native read cannot overwrite another ledger's newer boundary", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-guidance-race-"))
  const repository = new TaskRepository(join(directory, "tasks.sqlite"), directory)
  repository.atomic((db) => {
    installGuidanceSchema(db)
    db.query("INSERT INTO guidance_contexts(session_id,generation,boundary) VALUES(?,?,?)").run(
      "race-session",
      0,
      "none",
    )
    db.query(
      "INSERT INTO guidance_deliveries(session_id,topic,scope,context_generation,delivered_at) VALUES(?,?,?,?,?)",
    ).run("race-session", "project-setup", "", 0, 1)
  })
  const release = Promise.withResolvers<void>()
  const staleClient = {
    message: {
      list: async () => {
        await release.promise
        return { data: [{ id: "old", type: "compaction" }], cursor: {} }
      },
    },
  } as unknown as HostMessageClient
  const currentClient = {
    message: {
      list: async () => ({ data: [{ id: "new", type: "compaction" }], cursor: {} }),
    },
  } as unknown as HostMessageClient
  const stale = new GuidanceLedger(repository)
  const current = new GuidanceLedger(repository)
  const pending = stale.refreshNativeBoundary(staleClient, "race-session")
  current.clearSession("race-session")
  const delivery = new Delivery("race-session", current)
  expect(delivery.once("project-setup")).toBe(runbook("project-setup"))
  delivery.commit()
  await current.refreshNativeBoundary(currentClient, "race-session")
  release.resolve()
  await pending
  expect(new Delivery("race-session", current).once("project-setup")).toBe(pointer("project-setup"))
  expect(
    repository.read((db) =>
      db
        .query<{ boundary: string; count: number }, [string]>(
          `SELECT c.boundary, count(d.session_id) AS count
           FROM guidance_contexts c LEFT JOIN guidance_deliveries d ON d.session_id=c.session_id
           WHERE c.session_id=? GROUP BY c.boundary`,
        )
        .get("race-session"),
    ),
  ).toEqual({ boundary: "new", count: 1 })
  repository.close()
  rmSync(directory, { recursive: true, force: true })
})

test("one notice naming the same plan twice carries the runbook once", () => {
  const text = coalescedOutcomeText(
    [
      { planID: "p1", payload: accepted },
      { planID: "p1", payload: accepted },
    ],
    "LZ",
    new Delivery("architect-1", new GuidanceLedger()),
  )
  expect(text.split(runbook("fallow-suppressions")).length - 1).toBe(1)
  expect(text).toContain(pointer("fallow-suppressions"))
})

test("the combined-plan notice and a render without a delivery carry the full runbook", () => {
  expect(outcomeText(planAccepted)).toContain(runbook("fallow-suppressions"))
  expect(outcomeText(accepted)).toContain(runbook("fallow-suppressions"))
})

test("a Fallow notice with no suppression carries no suppression runbook", () => {
  const clean = FallowAcceptance.parse({
    package: {
      ...fallow.package,
      findings: [{ ...finding, suppression: undefined, rule: "complexity" }],
    },
  })
  expect(outcomeText(JSON.stringify({ status: "task-accepted", fallow: clean }))).not.toContain(
    runbook("fallow-suppressions"),
  )
})

test("a scope divergence hold notice carries the decision runbook; other holds do not", () => {
  const reason = divergenceReason({
    attemptID: "a",
    created: [],
    missingExpected: [],
    divergences: [{ path: "src/x.ts", status: "modified", added: 1, removed: 0, scopedBy: [] }],
    accepted: [],
    warnings: [],
  })
  expect(outcomeText(JSON.stringify({ status: "blocked", reason }))).toContain(
    runbook("scope-divergence"),
  )
  expect(
    outcomeText(JSON.stringify({ status: "blocked", reason: "Dispatch failed" })),
  ).not.toContain(runbook("scope-divergence"))
})

test("no standing prompt, tool description or task instruction names this repository's commands", () => {
  const files = ["../architect.md", "../implementor.md", "../tasks/instructions.ts", "../task.ts"]
  for (const file of files) {
    const text = readFileSync(join(here, file), "utf8")
    for (const phrase of ["bun run verify", "For LAZERS", "In LAZERS"])
      expect(text, `${file} contains "${phrase}"`).not.toContain(phrase)
  }
})

test("the planning runbooks exist, are retrievable, and the Architect's prompt grew by one short paragraph", () => {
  expect(runbook("planning-brainstorm").length).toBeGreaterThan(0)
  expect(pointer("planning-draft")).toContain(
    '`lz-plan-draft` with `action: "guide", topic: "draft"`',
  )
  const architect = readFileSync(join(here, "../architect.md"), "utf8")
  expect(architect).toContain("lz-plan-draft")
  // The planning section itself stays one short paragraph (measured: 393 characters with its
  // heading). The whole file is not capped here: other features add to it too.
  const planning = architect.slice(
    architect.indexOf("## Planning"),
    architect.indexOf("## Situational guidance"),
  )
  expect(planning.length).toBeGreaterThan(0)
  expect(planning.length).toBeLessThanOrEqual(600)
  for (const topic of [
    "planning-draft",
    "planning-brainstorm",
    "planning-resolve",
    "planning-show",
  ])
    expect(runbook(topic as never)).not.toContain("not written yet")
})

test("Architect handoff shows current work instead of source-scan bookkeeping", () => {
  const notice = outcomeText(
    JSON.stringify({
      status: "architect-handoff",
      label: "Finish Changes",
      predecessorSessionID: "previous-architect",
      planIDs: ["closed-plan", "current-plan"],
      workPlanIDs: ["current-plan"],
      sourceCoverage: { cursor: "internal-cursor", complete: false },
      continuity: { decisions: ["Keep the existing public API."], unresolvedQuestions: [] },
    }),
  )
  expect(notice).toContain("current-plan")
  expect(notice).toContain("Keep the existing public API.")
  expect(notice).toContain("lz-inspect-plan")
  expect(notice).not.toContain("closed-plan")
  expect(notice).not.toContain("internal-cursor")
  expect(notice).not.toContain("scans remain required")
  expect(notice).not.toContain("do not restart")
  expect(notice).toContain("Previous session: previous-architect")
  expect(notice).not.toContain("archived")
})
