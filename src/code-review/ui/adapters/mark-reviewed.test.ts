import { describe, expect, test } from "bun:test"
import type { CodeReviewComparison, CodeReviewReviewedBaseline } from "../../contract.ts"
import type { ReviewTransport } from "../transport.ts"
import { markReviewedForTask } from "./mark-reviewed.ts"

const taskA = "11111111-1111-4111-8111-111111111111"
const taskB = "22222222-2222-4222-8222-222222222222"
const baseline = { taskID: taskA } as CodeReviewReviewedBaseline
const comparison = {} as CodeReviewComparison

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

function transport(markReviewed: () => Promise<CodeReviewReviewedBaseline>) {
  return { markReviewed } as unknown as ReviewTransport
}

describe("mark reviewed task ownership", () => {
  test("does not apply a late result after the selected task changes", async () => {
    const pending = deferred<CodeReviewReviewedBaseline>()
    const t = transport(() => pending.promise)
    let currentTaskID: string | undefined = taskA
    const added: CodeReviewReviewedBaseline[] = []
    let succeeded = false
    const work = markReviewedForTask({
      transport: t,
      comparison,
      taskID: taskA,
      signal: new AbortController().signal,
      currentTaskID: () => currentTaskID,
      currentTransport: () => t,
      addBaseline: (value) => added.push(value),
      onSuccess: () => (succeeded = true),
      onError: () => {
        throw new Error("unexpected error")
      },
    })

    currentTaskID = taskB
    pending.resolve(baseline)
    await work

    expect(added).toEqual([])
    expect(succeeded).toBe(false)
  })

  test("adds a reviewed result while its task and transport remain current", async () => {
    const t = transport(async () => baseline)
    const added: Array<{ baseline: CodeReviewReviewedBaseline; taskID: string }> = []
    let succeeded = false
    await markReviewedForTask({
      transport: t,
      comparison,
      taskID: taskA,
      signal: new AbortController().signal,
      currentTaskID: () => taskA,
      currentTransport: () => t,
      addBaseline: (value, taskID) => added.push({ baseline: value, taskID }),
      onSuccess: () => (succeeded = true),
      onError: () => {
        throw new Error("unexpected error")
      },
    })

    expect(added).toEqual([{ baseline, taskID: taskA }])
    expect(succeeded).toBe(true)
  })
})
