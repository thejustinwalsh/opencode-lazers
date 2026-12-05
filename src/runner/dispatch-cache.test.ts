import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { makeFixture } from "../../test/trajectory/fixture.ts"
import { RunnerStore } from "./store.ts"
import {
  cacheFamily,
  setArchitectRetention,
  managedCacheObservation,
  registerDispatchCache,
} from "./dispatch-cache.ts"

test("extended retention follows the actual route", () => {
  const url = new URL("https://api.openai.com/v1/responses")
  expect(cacheFamily("openai", "gpt-6.2-sol", url)).toBe("responses")
  expect(cacheFamily("openai", "gpt-5.5", url)).toBeUndefined()
  expect(
    cacheFamily("openai", "gpt-6.2-sol", new URL("https://example.org/v1/responses")),
  ).toBeUndefined()
  const body: Record<string, unknown> = {
    prompt_cache_retention: "24h",
    prompt_cache_options: { mode: "explicit" },
  }
  setArchitectRetention(body, "responses")
  expect(body).toEqual({
    prompt_cache_retention: "24h",
    prompt_cache_options: { mode: "explicit" },
  })
  const added: Record<string, unknown> = {}
  expect(setArchitectRetention(added, "responses")).toBe(true)
  expect(added).toEqual({ prompt_cache_options: { ttl: "12h" } })
})

test("Claude extends native cache breakpoints without editing user tool arguments", () => {
  const marker = () => ({ type: "ephemeral", ttl: "5m" })
  const tool = { type: "tool_use", input: { cache_control: marker() } }
  const message = { type: "text", text: "context", cache_control: marker() }
  const body = { messages: [{ content: [tool, message] }] }
  setArchitectRetention(body, "claude")
  expect(message.cache_control.ttl).toBe("1h")
  expect(tool.input.cache_control.ttl).toBe("5m")
  expect(body).not.toHaveProperty("cache_control")
})

test("a task-bound Architect receives the Architect cache policy", async () => {
  const f = makeFixture()
  try {
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET state='running' WHERE session_id=?").run("ses-accepted"),
    )
    const hooks = new Map<string, (event: unknown) => Effect.Effect<void>>()
    const ctx = {
      session: {
        hook: (name: string, fn: (event: unknown) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks.set(name, fn)
          }),
      },
    }
    await Effect.runPromise(
      Effect.scoped(registerDispatchCache(ctx as unknown as Plugin.Context, f.store, () => 10)),
    )
    const event = {
      sessionID: "ses-accepted",
      model: { providerID: "anthropic", id: "claude-opus" },
      kind: "primary",
      agent: "architect",
      request: new Request("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify({ messages: [] }),
      }),
    }
    await Effect.runPromise(hooks.get("http.request")!(event))
    expect(await event.request.clone().json()).toMatchObject({
      cache_control: { type: "ephemeral", ttl: "1h" },
    })
    await Effect.runPromise(
      hooks.get("http.response")!({
        ...event,
        response: new Response(null, { status: 200 }),
      }),
    )
    expect(managedCacheObservation(f.store, event.sessionID, event.model)).toMatchObject({
      ttl_ms: 3600000,
    })
  } finally {
    f.close()
  }
})

test("the persisted cache clock follows the last successful primary request's send time", async () => {
  const f = makeFixture()
  try {
    let time = 10
    const hooks = new Map<string, (event: unknown) => Effect.Effect<void>>()
    const ctx = {
      session: {
        hook: (name: string, fn: (event: unknown) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks.set(name, fn)
          }),
      },
    }
    await Effect.runPromise(
      Effect.scoped(registerDispatchCache(ctx as unknown as Plugin.Context, f.store, () => time)),
    )
    const sessionID = "ses-owner"
    const model = { providerID: "anthropic", id: "claude-opus" }
    const send = async (kind: string) => {
      const event = {
        sessionID,
        model,
        kind,
        agent: "architect",
        request: new Request("https://api.anthropic.com/v1/messages", {
          method: "POST",
          body: "{}",
        }),
      }
      await Effect.runPromise(hooks.get("http.request")!(event))
      return (status: number) =>
        Effect.runPromise(
          hooks.get("http.response")!({ ...event, response: new Response(null, { status }) }),
        )
    }
    const early = await send("primary")
    expect(managedCacheObservation(f.store, sessionID, model)).toBeNull()
    time = 20
    const later = await send("primary")
    time = 1000
    await later(200)
    await early(200)
    await (
      await send("primary")
    )(429)
    await (
      await send("compaction")
    )(200)
    const restored = new RunnerStore(f.repository)
    expect(managedCacheObservation(restored, sessionID, model)).toEqual({
      started_at: 20,
      ttl_ms: 3600000,
      expires_at: 3600020,
    })
    expect(managedCacheObservation(restored, "replacement", model)).toBeNull()
    expect(
      managedCacheObservation(restored, sessionID, { ...model, id: "different-model" }),
    ).toBeNull()

    const invalid = {
      sessionID,
      model,
      kind: "primary",
      agent: "architect",
      request: new Request("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: "invalid JSON",
      }),
    }
    const original = invalid.request
    await Effect.runPromise(hooks.get("http.request")!(invalid))
    expect(invalid.request).toBe(original)
    const worker = f.attempts[1]!
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET state='running' WHERE id=?").run(worker.id),
    )
    for (const [route, url, body, ttlMs] of [
      [
        model,
        "https://api.anthropic.com/v1/messages",
        {
          system: [
            { type: "text", text: "session", cache_control: { type: "ephemeral", ttl: "1h" } },
          ],
        },
        3600000,
      ],
      [{ providerID: "openai", id: "gpt-5.5" }, "https://api.openai.com/v1/responses", {}, 1800000],
      [
        { providerID: "openai", id: "gpt-5.5" },
        "https://api.openai.com/v1/responses",
        { prompt_cache_retention: "24h" },
        86400000,
      ],
      [
        { providerID: "openai", id: "gpt-6.2-sol" },
        "https://api.openai.com/v1/responses",
        { prompt_cache_options: { ttl: "12h" } },
        43200000,
      ],
    ] as const) {
      const request = new Request(url, { method: "POST", body: JSON.stringify(body) })
      const event = {
        sessionID: worker.session_id,
        model: route,
        kind: "primary",
        agent: "lazers-implementor",
        request,
      }
      await Effect.runPromise(hooks.get("http.request")!(event))
      expect(event.request).toBe(request)
      await Effect.runPromise(
        hooks.get("http.response")!({ ...event, response: new Response(null, { status: 200 }) }),
      )
      expect(managedCacheObservation(restored, worker.session_id, route)?.ttl_ms).toBe(ttlMs)
    }
  } finally {
    f.close()
  }
})

test("wire model identity controls extended retention and a scoped rejection stops owned additions", async () => {
  const f = makeFixture()
  try {
    let time = 10
    const hooks = new Map<string, (event: unknown) => Effect.Effect<void>>()
    const ctx = {
      session: {
        hook: (name: string, fn: (event: unknown) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks.set(name, fn)
          }),
      },
    }
    await Effect.runPromise(
      Effect.scoped(registerDispatchCache(ctx as unknown as Plugin.Context, f.store, () => time)),
    )

    const model = { providerID: "openai", id: "gpt-6.2-sol" }
    const request = (body: Record<string, unknown>) =>
      new Request("https://api.openai.com/v1/responses", {
        method: "POST",
        body: JSON.stringify(body),
      })
    const send = async (body: Record<string, unknown>) => {
      const event = {
        sessionID: "ses-owner",
        model,
        kind: "primary",
        agent: "architect",
        request: request(body),
      }
      await Effect.runPromise(hooks.get("http.request")!(event))
      return event
    }

    // A selected alias must not grant cache options to a different wire model.
    const translated = await send({ model: "provider-proxy-model" })
    expect(await translated.request.clone().json()).toEqual({ model: "provider-proxy-model" })

    const owned = await send({})
    expect(await owned.request.clone().json()).toEqual({
      prompt_cache_options: { ttl: "12h" },
    })
    await Effect.runPromise(
      hooks.get("http.response")!({
        ...owned,
        response: new Response(
          JSON.stringify({
            error: { param: "prompt_cache_options", message: "unsupported" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      }),
    )

    const retry = {
      sessionID: "ses-owner",
      model,
      agent: "architect",
      attempt: 1,
      error: {
        type: "provider.invalid-request",
        message: "prompt_cache_options is not supported on this model",
        status: 400,
        response: {
          body: JSON.stringify({ error: { param: "prompt_cache_options" } }),
        },
      },
      decision: { retry: false } as { retry: false } | { retry: true; delay: number },
    }
    await Effect.runPromise(hooks.get("retry")!(retry))
    expect(retry.decision).toEqual({ retry: true, delay: 0 })
    // The rejection is consumed. A second retry, or another parameter, does not get one.
    retry.decision = { retry: false }
    await Effect.runPromise(hooks.get("retry")!(retry))
    expect(retry.decision).toEqual({ retry: false })

    time = 20
    const retried = await send({})
    expect(await retried.request.clone().json()).toEqual({})
    await Effect.runPromise(
      hooks.get("http.response")!({ ...retried, response: new Response(null, { status: 200 }) }),
    )
    expect(managedCacheObservation(f.store, "ses-owner", model)?.ttl_ms).toBe(1_800_000)

    // A caller-owned field remains untouched even after LAZERS learned the route rejection.
    const callerOwned = await send({ prompt_cache_options: { ttl: "12h", mode: "explicit" } })
    expect(await callerOwned.request.clone().json()).toEqual({
      prompt_cache_options: { ttl: "12h", mode: "explicit" },
    })
    await Effect.runPromise(
      hooks.get("http.response")!({
        ...callerOwned,
        response: new Response(JSON.stringify({ error: { param: "prompt_cache_options" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      }),
    )
    const callerRetry = {
      ...retry,
      decision: { retry: false } as { retry: false } | { retry: true; delay: number },
    }
    await Effect.runPromise(hooks.get("retry")!(callerRetry))
    expect(callerRetry.decision).toEqual({ retry: false })
  } finally {
    f.close()
  }
})
