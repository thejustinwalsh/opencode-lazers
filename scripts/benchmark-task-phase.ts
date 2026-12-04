import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { cleanup, fixture } from "../src/runner/runtime.fixture.ts"
import { phaseOwnsNextAction } from "../src/runner/task-phase.ts"

const controlCheckout = process.argv[2]
if (!controlCheckout) throw new Error("Pass the path to a checkout of the comparison commit.")
const control: typeof phaseOwnsNextAction = (
  await import(pathToFileURL(resolve(controlCheckout, "src/runner/task-phase.ts")).href)
).phaseOwnsNextAction
const f = fixture({ taskFiles: [{ name: "seed", path: "seed.txt" }] })
const plan = { id: f.receipt.planID, state: "running" }
const calls = 64

try {
  for (const size of [1, 100, 1_000, 10_000]) {
    // The query reads only the phase, its attempt for worker roles, and its plan. Seed real
    // schema/indexes with Auditor and available rows; no host or model runs in this benchmark.
    f.store.atomic((db) => {
      const current = db
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM runner_task_phases WHERE plan_id=?",
        )
        .get(plan.id)!.n
      db.query(
        "UPDATE runner_task_phases SET phase='audit', operation_id='review',session_id='auditor' WHERE task_id=?",
      ).run(f.tasks[0]!.id)
      for (let i = current; i < size; i++) {
        const id = `bench-${i}`
        db.query(
          "INSERT INTO tasks(id,project_directory,created_at,body) SELECT ?,project_directory,created_at,json_set(body,'$.id',?) FROM tasks WHERE id=?",
        ).run(id, id, f.tasks[0]!.id)
        const active = i % 2 === 0
        db.query(
          "INSERT INTO runner_task_phases(task_id,plan_id,phase,operation_id,session_id) VALUES(?,?,?,?,?)",
        ).run(
          id,
          plan.id,
          active ? "audit" : "available",
          active ? "review" : null,
          active ? "auditor" : null,
        )
      }
      const n = db
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM runner_task_phases WHERE plan_id=?",
        )
        .get(plan.id)!.n
      if (n !== size) throw new Error(`Expected ${size} phase rows, found ${n}`)
    })
    function measure(fn: typeof control, kind: string) {
      const start = performance.now()
      for (let i = 0; i < calls; i++) {
        const index = Math.floor((i * size) / calls)
        const taskID =
          kind === "plan"
            ? undefined
            : kind === "missing"
              ? "absent"
              : index === 0
                ? f.tasks[0]!.id
                : `bench-${index}`
        if (
          fn(f.store, plan, taskID) !== (kind === "plan" || (kind === "mixed" && index % 2 === 0))
        )
          throw new Error(`Incorrect wake decision for ${size}/${kind}/${index}`)
      }
      return ((performance.now() - start) * 1000) / calls
    }
    for (const kind of ["mixed", "missing", "plan"]) {
      const samples = [[], []] as [number[], number[]]
      const predicates = [control, phaseOwnsNextAction] as const
      for (let i = 0; i < 10; i++) {
        for (const j of (i % 2 ? [1, 0] : [0, 1]) as (0 | 1)[]) {
          const us = measure(predicates[j], kind)
          if (i) samples[j].push(us)
        }
      }
      const [before, after] = samples.map((v) => v.sort((a, b) => a - b))
      console.log(
        JSON.stringify({
          size,
          kind,
          calls,
          samples: 9,
          unit: "µs/call",
          baseP50: before![4],
          headP50: after![4],
          baseP95: before![8],
          headP95: after![8],
          ratio: before![4]! / after![4]!,
        }),
      )
    }
  }
} finally {
  for (const close of cleanup.splice(0).reverse()) await close()
}
