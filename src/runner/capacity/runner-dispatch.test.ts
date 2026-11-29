import { expect, test } from "bun:test"
import { dispatchSelectedRunnerCandidates, type RunnerDispatchResult } from "./runner-dispatch.ts"

function recorder(results: Record<string, RunnerDispatchResult[]>) {
  const calls: string[] = []
  const dispatch = async (candidate: string) => {
    calls.push(candidate)
    return results[candidate]!.shift()
  }
  return { calls, dispatch }
}

test("a waiter that lost the race to a peer's admission is retried once, in candidate order", async () => {
  // Within a shared limited scope the younger request can reach admission first and wait.
  const { calls, dispatch } = recorder({
    older: ["admitted"],
    younger: ["waiting", "waiting"],
    blocked: ["waiting", "waiting"],
  })
  await dispatchSelectedRunnerCandidates(["older", "younger", "blocked"], dispatch)
  expect(calls).toEqual(["older", "younger", "blocked", "younger", "blocked"])
})

test("when no peer was admitted, waiters stay queued for the capacity wake", async () => {
  const { calls, dispatch } = recorder({ a: ["waiting"], b: ["stale"], c: [undefined] })
  await dispatchSelectedRunnerCandidates(["a", "b", "c"], dispatch)
  expect(calls).toEqual(["a", "b", "c"])
})
