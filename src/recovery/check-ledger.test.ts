import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { readCheckLedger } from "./check-ledger.ts"

function fixture() {
  const db = new Database(":memory:")
  db.run(
    `CREATE TABLE runner_progress (seq INTEGER PRIMARY KEY, project_directory TEXT, task_id TEXT, kind TEXT, call_id TEXT, attempt_id TEXT, at INTEGER, payload TEXT)`,
  )
  let seq = 0
  function add(
    command: string,
    exit: number | null,
    options: {
      workdir?: string
      output?: string
      attempt?: string
      status?: string
      started?: number
      completed?: number
    } = {},
  ) {
    const id = ++seq
    db.run("INSERT INTO runner_progress VALUES (?, 'project', 'task', 'tool', ?, ?, ?, ?)", [
      id,
      `call-${id}`,
      options.attempt ?? "attempt",
      id * 100,
      JSON.stringify({
        command: {
          text: command,
          ...(exit === null ? {} : { exit }),
          workdir: options.workdir,
          status: options.status,
        },
        content: options.output,
        timing: {
          endpoints: {
            calledAt: { at: options.started ?? id * 100 },
            completedAt: { at: options.completed ?? id * 100 + 50 },
          },
        },
      }),
    ])
  }
  return { db, add, read: () => readCheckLedger(db, "project", "task") }
}

test("only the same check and workdir passing resolves repeated failures across attempts", () => {
  const f = fixture()
  try {
    f.add("bun test broad", 1)
    f.add("git diff", 0)
    f.add("bun test narrow", 0)
    f.add("bun test broad", 0, { workdir: "other" })
    f.add("bun test broad", 1, { attempt: "replacement" })
    expect(f.read().find((x) => x.command === "bun test broad" && x.workdir === ".")).toMatchObject(
      { failedRuns: 2, totalFailedRuns: 2, trend: "recurring" },
    )
    f.add("bun test broad", 0)
    expect(f.read()[0]).toMatchObject({ failedRuns: 0, totalFailedRuns: 2, trend: "resolved" })
    f.add("bun test broad", 1)
    expect(f.read()[0]).toMatchObject({ failedRuns: 1, totalFailedRuns: 3, trend: "unknown" })
  } finally {
    f.db.close()
  }
})

test("a shrinking failure set is improvement; new failures are changed", () => {
  const f = fixture()
  try {
    f.add("bun test suite", 1, { output: "(fail) first [1.00ms]\n(fail) second [2.00ms]" })
    f.add("bun test suite", 1, { output: "(fail) second [2.00ms]" })
    expect(f.read()[0]).toMatchObject({ trend: "improving", latest: { failingTests: ["second"] } })
    f.add("bun test suite", 1, { output: "(fail) third [2.00ms]" })
    expect(f.read()[0]).toMatchObject({ trend: "changed" })
  } finally {
    f.db.close()
  }
})

test("missing, masked and background outcomes do not count as a pass or a failed correction", () => {
  const f = fixture()
  try {
    for (const command of [
      "bun test | tail",
      "bun test; echo done",
      "bun test || true",
      "bun test &",
    ])
      f.add(command, 0)
    f.add("bun test missing", null)
    f.add("bun test background", 1, { status: "running" })
    f.add("not-installed", 127)
    expect(f.read().every((x) => x.failedRuns === 0 && x.latest.outcome !== "passed")).toBe(true)
    f.add("bun test --test-name-pattern 'a|b'", 0)
    expect(f.read()[0]!.latest.outcome).toBe("passed")
  } finally {
    f.db.close()
  }
})

test("cursor pages include all checks and time cutoffs exclude later starts and completions", () => {
  const f = fixture()
  try {
    for (let n = 0; n < 260; n++) f.add("bun test suite", 1)
    expect(f.read()[0]!.failedRuns).toBe(260)
    expect(readCheckLedger(f.db, "project", "task", { throughSequence: 128 })[0]!.failedRuns).toBe(
      128,
    )
    expect(readCheckLedger(f.db, "project", "task", { asOf: 225 })[0]).toMatchObject({
      failedRuns: 1,
      latest: { outcome: "unknown", startedAt: 200 },
    })
    expect(readCheckLedger(f.db, "project", "task", { afterSequence: 259 })[0]!.failedRuns).toBe(1)
  } finally {
    f.db.close()
  }
})
