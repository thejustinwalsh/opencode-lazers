import { describe, expect, test } from "bun:test"
import { loadKeysetPage } from "./keyset-page.ts"

function pager() {
  let current: string | undefined = "task"
  let controller: AbortController | undefined
  let cursor: number | undefined = 1
  let loading = false
  let error: string | undefined
  const items: string[] = []
  const state = {
    current: () => current,
    cursor: () => cursor,
    controller: () => controller,
    setController: (value: AbortController | undefined) => (controller = value),
    isCurrent: (value: string) => value === current,
    append: (values: readonly string[]) => items.push(...values),
    setCursor: (value: number | null) => (cursor = value ?? undefined),
    setLoading: (value: boolean) => (loading = value),
    setError: (value: string | undefined) => (error = value),
  }
  return {
    state,
    items,
    get loading() {
      return loading
    },
    get error() {
      return error
    },
    get cursor() {
      return cursor
    },
    setCurrent: (value: string | undefined) => (current = value),
  }
}

describe("keyset page loading", () => {
  test("appends a page and advances its cursor", async () => {
    const state = pager()
    await loadKeysetPage({
      ...state.state,
      load: async () => ({ items: ["a", "b"], cursor: 2 }),
    })
    expect(state.items).toEqual(["a", "b"])
    expect(state.cursor).toBe(2)
    expect(state.loading).toBe(false)
  })

  test("does not apply a page after its task changes", async () => {
    const state = pager()
    let release!: () => void
    const pending = loadKeysetPage({
      ...state.state,
      load: () =>
        new Promise<{ items: readonly string[]; cursor: number }>((resolve) => {
          release = () => resolve({ items: ["stale"], cursor: 2 })
        }),
    })
    state.setCurrent("other")
    release()
    await pending
    expect(state.items).toEqual([])
    expect(state.cursor).toBe(1)
  })

  test("stores a non-abort failure for retry", async () => {
    const state = pager()
    await loadKeysetPage({
      ...state.state,
      load: async () => {
        throw new Error("read failed")
      },
    })
    expect(state.error).toBe("read failed")
    expect(state.loading).toBe(false)
  })
})
