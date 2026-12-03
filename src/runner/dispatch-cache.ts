import { architectCacheWindowMs } from "./architect-routing.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { isRecord } from "./runtime-helpers.ts"
import type { RunnerStore } from "./store.ts"
import type { ModelPolicy } from "./schema.ts"

const minute = 60_000
type Family = "claude" | "responses"
type Lifetime = { ttlMs: number; source: "requested" | "default" | "estimate" }

export function cacheFamily(provider: string, model: string, url: URL): Family | undefined {
  const router = provider === "openrouter" && url.hostname === "openrouter.ai"
  const claude = router ? model.startsWith("anthropic/claude-") : model.startsWith("claude-")
  if (
    claude &&
    ((provider === "anthropic" &&
      url.hostname === "api.anthropic.com" &&
      url.pathname === "/v1/messages") ||
      (router && ["/api/v1/messages", "/api/v1/chat/completions"].includes(url.pathname)))
  )
    return "claude"
  const name = router ? model.replace(/^openai\//, "") : model
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(name)
  if (
    version &&
    (+version[1]! > 5 || (+version[1]! === 5 && Number(version[2]) >= 6)) &&
    ((provider === "openai" &&
      url.hostname === "api.openai.com" &&
      url.pathname === "/v1/responses") ||
      (router && model.startsWith("openai/") && url.pathname === "/api/v1/responses"))
  )
    return "responses"
}

function claudeMarkers(body: Record<string, unknown>) {
  // Edit only provider cache breakpoint positions. Tool schemas and tool results are user data.
  const markers: Record<string, unknown>[] = []
  const visit = (block: unknown) => {
    if (
      isRecord(block) &&
      isRecord(block.cache_control) &&
      block.cache_control.type === "ephemeral"
    )
      markers.push(block.cache_control)
  }
  visit(body)
  for (const group of [body.tools, body.system]) if (Array.isArray(group)) group.forEach(visit)
  if (Array.isArray(body.messages))
    for (const message of body.messages)
      if (isRecord(message) && Array.isArray(message.content)) message.content.forEach(visit)
  return markers
}

export function setArchitectRetention(body: Record<string, unknown>, family: Family) {
  if (family === "responses") {
    // OpenCode lowers a configured 24h window to the legacy field. Submit one retention choice.
    delete body.prompt_cache_retention
    const options = isRecord(body.prompt_cache_options) ? body.prompt_cache_options : {}
    body.prompt_cache_options = { ...options, ttl: "12h" }
    return
  }
  const markers = claudeMarkers(body)
  if (!markers.length) body.cache_control = { type: "ephemeral", ttl: "1h" }
  else for (const marker of markers) marker.ttl = "1h"
}

function durationMs(value: unknown) {
  const match = typeof value === "string" && /^(\d+)(ms|s|m|h|d)$/.exec(value)
  if (!match) return undefined
  const unit = { ms: 1, s: 1000, m: minute, h: 60 * minute, d: 24 * 60 * minute }[match[2]!]
  const ms = Number(match[1]) * (unit ?? 0)
  return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined
}

function lifetime(family: Family | undefined, body?: Record<string, unknown>): Lifetime {
  if (body) {
    const values =
      family === "claude"
        ? claudeMarkers(body).map((marker) => marker.ttl)
        : [
            isRecord(body.prompt_cache_options) && body.prompt_cache_options.ttl,
            body.prompt_cache_retention,
          ]
    // Mixed Claude breakpoints can retain a useful prefix until the longest expiry.
    const longest = values.reduce<number>((value, ttl) => Math.max(value, durationMs(ttl) ?? 0), 0)
    if (longest) return { ttlMs: longest, source: "requested" }
  }
  return {
    ttlMs: (family === "responses" ? 30 : 5) * minute,
    source: family ? "default" : "estimate",
  }
}

export function managedCacheObservation(store: RunnerStore, sessionID: string, model: ModelPolicy) {
  return store.read((db) =>
    db
      .query<
        { expires_at: number; started_at: number; ttl_ms: number },
        [string, string, string, string]
      >(
        "SELECT expires_at,started_at,ttl_ms FROM runner_dispatch_cache WHERE project_directory=? AND session_id=? AND provider=? AND model=?",
      )
      .get(store.repository.projectDirectory, sessionID, model.providerID, model.id),
  )
}

export function registerDispatchCache(ctx: Plugin.Context, store: RunnerStore, now = Date.now) {
  type Observation = Lifetime & { startedAt: number }
  const pending = new WeakMap<Request, Observation>()
  const managed = (sessionID: string, architect: boolean) =>
    store.read((db) =>
      architect
        ? db
            .query(
              "SELECT 1 FROM runner_plans WHERE project_directory=? AND owner=? AND state NOT IN ('integrated','incorporated','cancelled') LIMIT 1",
            )
            .get(store.repository.projectDirectory, sessionID)
        : db
            .query(
              "SELECT 1 FROM runner_task_bindings WHERE session_id=? AND state IN ('preparing','running','verifying') LIMIT 1",
            )
            .get(sessionID),
    )
  return Effect.gen(function* () {
    yield* ctx.session.hook("http.request", (event) =>
      Effect.promise(async () => {
        if (event.kind !== "primary" || event.request.method !== "POST") return
        const architect = event.agent === "architect"
        if (!managed(event.sessionID, architect)) return
        const url = new URL(event.request.url)
        const family = cacheFamily(event.model.providerID, event.model.id, url)
        const directResponses =
          event.model.providerID === "openai" &&
          url.origin === "https://api.openai.com" &&
          url.pathname === "/v1/responses"
        let sentLifetime = lifetime(family)
        if (family || directResponses) {
          let body: unknown
          try {
            body = await event.request.clone().json()
          } catch {
            // A consumed or non-JSON request stays under the transport's control.
            return
          }
          if (!isRecord(body)) return
          if (architect && family) {
            setArchitectRetention(body, family)
            const headers = new Headers(event.request.headers)
            headers.delete("content-length")
            event.request = new Request(event.request, { body: JSON.stringify(body), headers })
          }
          sentLifetime = lifetime(family ?? (directResponses ? "responses" : undefined), body)
        }
        if (architect && sentLifetime.source === "estimate")
          sentLifetime.ttlMs = architectCacheWindowMs(
            ctx.options?.architectCacheWindowMs ?? ctx.options?.architectIdleWindowMs,
          )
        pending.set(event.request, {
          ...sentLifetime,
          startedAt: now(),
        })
      }),
    )
    yield* ctx.session.hook("http.response", (event) =>
      Effect.sync(() => {
        const sent = pending.get(event.request)
        pending.delete(event.request)
        if (!sent || !event.response.ok || !managed(event.sessionID, event.agent === "architect"))
          return
        const deadline = sent.startedAt + sent.ttlMs
        store.atomic((db) =>
          db
            .query(
              `INSERT INTO runner_dispatch_cache
        (project_directory,session_id,provider,model,started_at,ttl_ms,expires_at,source) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(project_directory,session_id) DO UPDATE SET provider=excluded.provider,model=excluded.model,
        started_at=excluded.started_at,ttl_ms=excluded.ttl_ms,source=excluded.source,expires_at=excluded.expires_at
        WHERE excluded.started_at>=runner_dispatch_cache.started_at`,
            )
            .run(
              store.repository.projectDirectory,
              event.sessionID,
              event.model.providerID,
              event.model.id,
              sent.startedAt,
              sent.ttlMs,
              deadline,
              sent.source,
            ),
        )
      }),
    )
  })
}
