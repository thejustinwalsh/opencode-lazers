import { describe, expect, test } from "bun:test"
import { whenRouted } from "./routing.ts"

describe("whenRouted", () => {
  test("completes immediately only for the exact server and session", async () => {
    await whenRouted(
      () => ({ server: "target", id: "architect" }),
      { server: "target", id: "architect" },
      new AbortController().signal,
    )

    const controller = new AbortController()
    const pending = whenRouted(
      () => ({ server: "other", id: "architect" }),
      { server: "target", id: "architect" },
      controller.signal,
    )
    let routed = false
    void pending.then(() => (routed = true))
    await Promise.resolve()
    expect(routed).toBe(false)
    controller.abort()
    await pending
  })

  test("settles when the route is cancelled", async () => {
    const controller = new AbortController()
    const pending = whenRouted(
      () => ({ server: "other", id: "session" }),
      { server: "target", id: "session" },
      controller.signal,
    )
    controller.abort()
    await pending
  })
})
