import { expect, test } from "bun:test"
import type { SQL } from "../source.ts"
import { fillWindowRows } from "./fill.ts"

test("a short start read takes only the available rows from the earlier edge", () => {
  const asked: number[] = []
  const result = fillWindowRows(
    {
      fill: (limit) => ({ sql: "before", params: [limit] }),
    },
    [[3], [4], [5]],
    5,
    (query: SQL) => {
      asked.push(Number(query.params[0]))
      return [[2]]
    },
  )

  expect(asked).toEqual([2])
  expect(result).toEqual({
    rows: [[2], [3], [4], [5]],
    leadCount: 1,
    leadAsked: 2,
    forwardCount: 3,
  })
})

test("a full start read skips top-up, while center reads retain their half-window lead", () => {
  let startReads = 0
  const full = fillWindowRows(
    {
      fill: () => {
        startReads++
        return { sql: "before", params: [] }
      },
    },
    [[10], [11], [12]],
    3,
    () => [],
  )
  expect(startReads).toBe(0)
  expect(full.rows).toEqual([[10], [11], [12]])

  let centerLimit = 0
  const centered = fillWindowRows(
    {
      lead: (limit) => {
        centerLimit = limit
        return { sql: "lead", params: [limit] }
      },
    },
    [[4], [5], [6]],
    6,
    () => [[3], [2], [1]],
  )
  expect(centerLimit).toBe(3)
  expect(centered.rows).toEqual([[1], [2], [3], [4], [5], [6]])
})
