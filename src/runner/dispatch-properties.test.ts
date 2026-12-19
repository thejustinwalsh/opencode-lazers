import { expect, test } from "bun:test"
import {
  fixture,
  runPlan,
  driveWithTaskSourceLandings,
  reopenRuntime,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

const modes = ["shared", "isolated", "dependent"] as const
const faults = ["none", "create", "prompt", "worktree"] as const

for (const mode of modes)
  for (const fault of faults) {
    if (mode === "shared" && fault === "worktree") continue
    test(`${mode} dispatch converges exactly once across duplicate ticks, restart and ${fault} acknowledgement loss`, async () => {
      const f = fixture({
        shared: mode === "shared",
        independent: mode !== "dependent",
        delayed: true,
        commit: true,
        configureGitIdentity: true,
      })
      const id = f.receipt.planID
      let injected = 0
      const loseOnce =
        <T>(operation: (input: T) => Promise<unknown>) =>
        async (input: T) => {
          const receipt = await operation(input)
          if (injected++ === 0) throw new Error(`Lost ${fault} acknowledgement`)
          return receipt
        }
      if (fault === "create") {
        const original = f.host.create
        const loseCreate = loseOnce(original)
        f.host.create = async (input) => {
          await loseCreate(input)
        }
      } else if (fault === "prompt") {
        const original = f.host.prompt
        const losePrompt = loseOnce(original)
        f.host.prompt = async (input) => {
          await losePrompt(input)
        }
      } else if (fault === "worktree") {
        const original = f.host.worktree
        f.host.worktree = async (input) => {
          const receipt = await original(input)
          if (injected++ === 0) throw new Error("Lost worktree acknowledgement")
          return receipt
        }
      }
      await runPlan(f, id, "run-property")
      await runPlan(f, id, "run-property")
      await Promise.all([f.runtime.tick(), f.runtime.tick(), f.runtime.tick()])
      await f.runtime.stop()
      const { runtime, store } = reopenRuntime(f)
      for (let step = 0; step < 18 && store.plan(id)?.state !== "accepted"; step++) {
        const active = store
          .attempts(id)
          .filter((a) => ["preparing", "running", "verifying"].includes(a.state))
        expect(new Set(active.map((a) => a.task_id)).size).toBe(active.length)
        expect(new Set(active.map((a) => a.session_id)).size).toBe(active.length)
        if (mode === "shared") expect(active.length).toBeLessThanOrEqual(1)
        if (mode === "dependent" && active.some((a) => a.task_id === f.tasks[1]!.id)) {
          expect(
            store.latestTransition(id, f.tasks[0]!.id, "TASK_INTEGRATION_RECORDED"),
          ).toBeDefined()
        }
        for (const attempt of active) {
          const session = f.sessions.get(attempt.session_id)
          if (!session) continue
          expect(session.directory).toBe(attempt.workspace)
          expect(session.metadata?.lazersAttemptID).toBe(attempt.id)
          if (session.busy) f.completeWorker(session.id)
        }
        await driveWithTaskSourceLandings(f, 1, id, runtime)
      }
      expect(store.plan(id)?.state, store.plan(id)?.reason ?? "").toBe("accepted")
      expect(store.nodes(id).map((n) => n.state)).toEqual(["accepted", "accepted"])
      expect(store.attempts(id)).toHaveLength(2)
      expect(store.attempts(id).map((a) => a.number)).toEqual([1, 1])
      for (const prefix of ["create:", "prompt:"]) {
        const calls = f.events.filter((event) => event.startsWith(prefix))
        expect(calls).toHaveLength(2)
        expect(new Set(calls).size).toBe(2)
      }
      if (fault !== "none") expect(injected).toBeGreaterThan(0)
    })
  }

for (const shared of [false, true])
  for (const pendingForms of [0, 1])
    for (const pendingPermissions of [0, 1]) {
      if (!pendingForms && !pendingPermissions) continue
      test(`pending form=${pendingForms} permission=${pendingPermissions} shared=${shared} holds the exact worker without repeated dispatch and settles after restart`, async () => {
        const f = fixture({
          shared,
          independent: true,
          delayed: true,
          commit: true,
          taskFiles: [{ name: "a", path: "a.txt" }],
        })
        const id = f.receipt.planID
        await runPlan(f)
        await f.runtime.tick()
        const attempt = f.store.attempts(id)[0]!
        const worker = f.sessions.get(attempt.session_id)!
        f.completeWorker(worker.id)
        worker.pendingInput = false
        worker.pendingForms = pendingForms
        worker.pendingPermissions = pendingPermissions
        await f.runtime.tick()
        expect(f.store.plan(id)?.state).toBe("blocked")
        await f.runtime.stop()
        const { store, runtime } = reopenRuntime(f)
        for (let tick = 0; tick < 20; tick++) await runtime.tick()
        expect(store.plan(id)?.state).toBe("blocked")
        expect(store.attempts(id).map((a) => a.id)).toEqual([attempt.id])
        expect(store.effects(id).some((effect) => effect.kind.startsWith("verify:"))).toBe(false)
        expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
        const notices = f.notifications.map((notice) => notice.id)
        expect(new Set(notices).size).toBe(notices.length)
        worker.pendingForms = 0
        worker.pendingPermissions = 0
        await driveWithTaskSourceLandings(f, 8, id, runtime)
        expect(store.plan(id)?.state, store.plan(id)?.reason ?? "").toBe("accepted")
        expect(store.attempts(id).map((a) => a.id)).toEqual([attempt.id])
        expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
      })
    }
