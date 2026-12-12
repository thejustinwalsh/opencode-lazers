import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setGlobalSetting } from "../projects/settings.ts"
import { TaskRepository } from "../storage.ts"
import { configuredDecisions } from "./decision/configured.ts"
import { createPlanningDecisions } from "./server.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "planning-server-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  cleanup.push(() => {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const sent: unknown[] = []
  const ctx = {
    experimental: {
      generate: {
        decisions: (input: unknown) => {
          sent.push(input)
          return Effect.succeed({
            answers: (input as { questions: { name: string; type: string }[] }).questions.map(
              (q) =>
                q.type === "predicate"
                  ? { type: "predicate", name: q.name, probability: 0.4 }
                  : {
                      type: "score",
                      name: q.name,
                      score: 1,
                      confidence: 0.8,
                      probabilities: [
                        { value: 0, label: "one", probability: 0.1 },
                        { value: 1, label: "few", probability: 0.8 },
                        { value: 2, label: "many", probability: 0.1 },
                      ],
                    },
            ),
            tokens: { input: 30 },
          })
        },
      },
    },
  }
  const service = createPlanningDecisions(
    configuredDecisions(ctx as never, repository),
    repository,
    "proj",
  )
  return { repository, service, sent }
}

const ask = {
  sessionID: "s1",
  messageID: "m1",
  text: "Add a view. Make it fast.",
  agent: "architect",
}

test("a missing selection leaves decisions to the Architect without calling a model", async () => {
  const { repository, service } = fixture()
  service.start(ask)
  const note = await service.noteFor("s1", "m1")
  expect(note).toContain("decision model not run (no-model)")
  expect(note).not.toContain("answer these about the ask yourself")
  expect(note).not.toContain("[lz-runbook planning]")
  const row = repository.read((db) =>
    db
      .query<{ status: string; reason: string }, []>(
        "SELECT status, reason FROM planning_decisions",
      )
      .get(),
  )
  expect(row).toEqual({ status: "unavailable", reason: "no-model" })
})

test("Settings choose the external model and the slicer", async () => {
  const { repository, service, sent } = fixture()
  setGlobalSetting(repository, "decisionModel", {
    kind: "external",
    providerID: "opencode-go",
    modelID: "jev-1.14",
  })
  setGlobalSetting(repository, "decisionSlicer", "whole")
  service.start(ask)
  const note = await service.noteFor("s1", "m1")
  expect(note).toContain("Size guess: a few tasks")
  expect(sent.length).toBeGreaterThan(0)
  expect(sent[0]).toMatchObject({ model: { providerID: "opencode-go", id: "jev-1.14" } })
  const row = repository.read((db) =>
    db
      .query<{ decider: string; strategy: string }, []>(
        "SELECT decider, strategy FROM planning_decisions",
      )
      .get(),
  )
  expect(row).toEqual({ decider: "external", strategy: "whole" })
})

test("the architect setting leaves the classification to the Architect", async () => {
  const { repository, service } = fixture()
  setGlobalSetting(repository, "decisionModel", { kind: "architect" })
  service.start(ask)
  expect(await service.noteFor("s1", "m1")).toContain("decision model not run (no-model)")
})

test("review transport uses the selected model, retains measured usage, and respects changes", async () => {
  const { repository, sent } = fixture()
  const decisions = configuredDecisions(
    {
      experimental: {
        generate: {
          decisions: (input: unknown) => {
            sent.push(input)
            return Effect.succeed({
              answers: [{ type: "predicate", name: "check", probability: 0.85 }],
              tokens: { input: 30, output: 7 },
            })
          },
        },
      },
    } as never,
    repository,
  )
  const request = {
    state: { task: "Fix audio" },
    questions: { check: { type: "noul" as const, instructions: "Is the task specific?" } },
  }
  repository.atomic((db) => {
    db.run("INSERT INTO lazers_settings VALUES (?, ?, ?, ?)", [
      "global",
      "decisionModel",
      '{"kind":"local"}',
      1,
    ])
  })
  expect(decisions.select()).toBeUndefined()
  expect(await decisions.transport(decisions.select()).systemOne(request)).toHaveProperty("error")
  expect(sent).toHaveLength(0)

  setGlobalSetting(repository, "decisionModel", {
    kind: "external",
    providerID: "opencode-go",
    modelID: "jev-1.14",
  })
  const firstReview = decisions.transport(decisions.select())
  setGlobalSetting(repository, "decisionModel", {
    kind: "external",
    providerID: "openrouter",
    modelID: "typesafe/jev-1.14",
  })
  expect(await firstReview.systemOne(request)).toEqual({
    model: "opencode-go/jev-1.14",
    answers: { check: { type: "noul", noul: 0.85 } },
    usage: { input_tokens: 30, output_tokens: 7 },
  })
  expect(await decisions.transport(decisions.select()).systemOne(request)).toHaveProperty(
    "model",
    "openrouter/typesafe/jev-1.14",
  )
  expect(sent.map((request) => (request as { model: unknown }).model)).toEqual([
    { providerID: "opencode-go", id: "jev-1.14" },
    { providerID: "openrouter", id: "typesafe/jev-1.14" },
  ])
})

test("a cold native catalog retries the selected decision model once after explicit model-not-found", async () => {
  const { repository } = fixture()
  const model = { providerID: "example", id: "decision" }
  let calls = 0,
    lists = 0
  const decisions = configuredDecisions(
    {
      model: {
        list: () => {
          lists++
          return Effect.succeed({ data: [{ ...model, enabled: true }] })
        },
      },
      experimental: {
        generate: {
          decisions: () => {
            calls++
            return calls === 1
              ? Effect.fail({ _tag: "ModelNotFoundError" })
              : Effect.succeed({ answers: [] })
          },
        },
      },
    } as never,
    repository,
  )
  await decisions.generate({ model, input: [], questions: [] }, new AbortController().signal)
  expect({ calls, lists }).toEqual({ calls: 2, lists: 1 })
})
