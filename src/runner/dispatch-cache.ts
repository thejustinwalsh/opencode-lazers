import { architectCacheWindowMs } from "./architect-routing.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { isRecord } from "./runtime-helpers.ts"
import type { RunnerStore } from "./store.ts"
import type { ModelPolicy } from "./schema.ts"

const minute = 60_000
type Family = "claude" | "responses"
type Lifetime = { ttlMs: number; source: "requested" | "default" | "estimate" }

type CacheRoute = {
  provider: string
  model: string
  origin: string
  pathname: string
}

function routeKey(route: CacheRoute) {
  return `${route.provider}\u0000${route.model}\u0000${route.origin}\u0000${route.pathname}`
}

function wireModel(body: Record<string, unknown>, selected: string) {
  return typeof body.model === "string" && body.model.length > 0 ? body.model : selected
}

function rejectedParameter(body: string | undefined) {
  if (body === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(body)
    const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined
    return typeof error?.param === "string" ? error.param : undefined
  } catch {
    return undefined
  }
}

function retryKey(sessionID: string, provider: string, model: string, parameter: string) {
  return `${sessionID}\u0000${provider}\u0000${model}\u0000${parameter}`
}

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
    // Respect a retention field that was already on the wire. It may have been
    // supplied by OpenCode or the provider adapter and is not ours to replace.
    if (body.prompt_cache_retention !== undefined || body.prompt_cache_options !== undefined)
      return false
    body.prompt_cache_options = { ttl: "12h" }
    return true
  }
  const markers = claudeMarkers(body)
  if (!markers.length) body.cache_control = { type: "ephemeral", ttl: "1h" }
  else for (const marker of markers) marker.ttl = "1h"
  return true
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
  type Observation = Lifetime & {
    startedAt: number
    route?: string
    ownsPromptCacheOptions?: boolean
  }
  const pending = new WeakMap<Request, Observation>()
  // Provider rejections are scoped to the exact wire route. A model label is
  // not enough evidence to disable retention for every route using that label.
  const rejectedPromptCacheOptions = new Set<string>()
  const retryableRejections = new Set<string>()
  const managed = (sessionID: string, architect: boolean) =>
    store.read((db) => {
      const task = db
        .query(
          "SELECT 1 FROM runner_task_bindings WHERE session_id=? AND state IN ('preparing','running','verifying') LIMIT 1",
        )
        .get(sessionID)
      if (task || !architect) return task

      return db
        .query(
          "SELECT 1 FROM runner_plans WHERE project_directory=? AND owner=? AND state NOT IN ('integrated','incorporated','cancelled') LIMIT 1",
        )
        .get(store.repository.projectDirectory, sessionID)
    })
  return Effect.gen(function* () {
    yield* ctx.session.hook("http.request", (event) =>
      Effect.promise(async () => {
        if (event.kind !== "primary" || event.request.method !== "POST") return
        const architect = event.agent === "architect"
        if (!managed(event.sessionID, architect)) return
        const url = new URL(event.request.url)
        const directResponses =
          event.model.providerID === "openai" &&
          url.origin === "https://api.openai.com" &&
          url.pathname === "/v1/responses"
        let body: Record<string, unknown> | undefined
        const selectedFamily = cacheFamily(event.model.providerID, event.model.id, url)
        if (directResponses || selectedFamily) {
          try {
            const parsed: unknown = await event.request.clone().json()
            if (isRecord(parsed)) body = parsed
          } catch {
            // A consumed or non-JSON request stays under the transport's control.
            if (directResponses || selectedFamily) return
          }
          if (!body && (directResponses || selectedFamily)) return
        }
        const selectedModel = wireModel(body ?? {}, event.model.id)
        const family = cacheFamily(event.model.providerID, selectedModel, url)
        const route = routeKey({
          provider: event.model.providerID,
          model: selectedModel,
          origin: url.origin,
          pathname: url.pathname,
        })
        const canAddPromptCacheOptions =
          family === "responses" && !rejectedPromptCacheOptions.has(route)
        let ownsPromptCacheOptions = false
        if (architect && family === "responses" && canAddPromptCacheOptions && body) {
          ownsPromptCacheOptions = setArchitectRetention(body, family)
          if (ownsPromptCacheOptions) {
            const headers = new Headers(event.request.headers)
            headers.delete("content-length")
            event.request = new Request(event.request, { body: JSON.stringify(body), headers })
          }
        } else if (architect && family === "claude" && body) {
          setArchitectRetention(body, family)
          const headers = new Headers(event.request.headers)
          headers.delete("content-length")
          event.request = new Request(event.request, { body: JSON.stringify(body), headers })
        }
        const sentLifetime = lifetime(family ?? (directResponses ? "responses" : undefined), body)
        if (architect && sentLifetime.source === "estimate")
          sentLifetime.ttlMs = architectCacheWindowMs(
            ctx.options?.architectCacheWindowMs ?? ctx.options?.architectIdleWindowMs,
          )
        pending.set(event.request, {
          ...sentLifetime,
          startedAt: now(),
          route: family === "responses" ? route : undefined,
          ownsPromptCacheOptions,
        })
      }),
    )
    yield* ctx.session.hook("http.response", (event) =>
      Effect.promise(async () => {
        const sent = pending.get(event.request)
        pending.delete(event.request)
        if (!sent) return
        if (sent.ownsPromptCacheOptions && sent.route && event.response.status === 400) {
          try {
            const responseBody = await event.response.clone().text()
            const parameter = rejectedParameter(responseBody)
            if (parameter === "prompt_cache_options") {
              rejectedPromptCacheOptions.add(sent.route)
              retryableRejections.add(
                retryKey(event.sessionID, event.model.providerID, event.model.id, parameter),
              )
            }
          } catch {
            // A non-JSON error cannot establish a scoped parameter rejection.
          }
        }
        if (!event.response.ok || !managed(event.sessionID, event.agent === "architect")) return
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
    yield* ctx.session.hook("retry", (event) =>
      Effect.sync(() => {
        if (event.error.status !== 400) return
        const parameter = rejectedParameter(event.error.response?.body)
        if (parameter !== "prompt_cache_options") return
        const key = retryKey(event.sessionID, event.model.providerID, event.model.id, parameter)
        if (!retryableRejections.delete(key)) return
        event.decision = { retry: true, delay: 0 }
      }),
    )
  })
}
