import { expect, test } from "bun:test"
import {
  DEFAULT_ARCHITECT_CACHE_WINDOW_MS,
  routeArchitect,
  routeArchitectStream,
} from "./architect-routing.ts"
import type { HostSession } from "./host.ts"

const options = {
  architectCacheWindowMs: DEFAULT_ARCHITECT_CACHE_WINDOW_MS,
}
const now = 10_000_000

function architect(overrides: Partial<HostSession> = {}): HostSession {
  return {
    id: "ses_owner",
    projectID: "project",
    directory: "/project",
    agent: "architect",
    archived: false,
    busy: false,
    idleAt: now - 60_000,
    activityAt: now - 60_000,
    tokens: 200_000,
    tools: 0,
    cost: null,
    messages: [],
    ...overrides,
  }
}

test("a warm owner is reused", () => {
  expect(routeArchitect(architect(), now, options)).toEqual({
    action: "reuse",
    sessionID: "ses_owner",
    reason: "warm",
  })
})

test("a cold owner with a large context gets a fresh Architect", () => {
  expect(
    routeArchitect(
      architect({ idleAt: now - 10 * 60_000, activityAt: now - 10 * 60_000 }),
      now,
      options,
    ),
  ).toEqual({
    action: "fresh",
    sessionID: null,
    reason: "cache-cold",
  })
})

test("control-only idle timestamps do not keep a cache warm", () => {
  expect(
    routeArchitect(architect({ activityAt: undefined, idleAt: now - 1_000 }), now, options),
  ).toEqual({ action: "fresh", sessionID: null, reason: "cache-cold" })
})

test("unknown context size does not extend cache lifetime", () => {
  expect(
    routeArchitect(
      architect({ idleAt: 1, activityAt: 1, tokens: null, contextTokens: undefined }),
      now,
      options,
    ).reason,
  ).toBe("cache-cold")
})

test("a cold owner renews even with a small context", () => {
  expect(
    routeArchitect(
      architect({ idleAt: 1, activityAt: 1, tokens: 9_000_000, contextTokens: 8_000 }),
      now,
      options,
    ),
  ).toEqual({
    action: "fresh",
    sessionID: null,
    reason: "cache-cold",
  })
})

test("cumulative session spend is never read as the context size", () => {
  const usage = {
    input: 40_000,
    output: 1,
    reasoning: 0,
    cacheRead: 2_300_000_000,
    cacheWrite: 0,
    provenance: "t",
  }
  // A small current prompt does not extend cache lifetime.
  expect(
    routeArchitect(
      architect({ idleAt: 1, activityAt: 1, tokens: 2_300_000_000, usage, contextTokens: 9_000 }),
      now,
      options,
    ).reason,
  ).toBe("cache-cold")
  // Without a measured prompt size the same cache expiry rule applies.
  expect(
    routeArchitect(architect({ idleAt: 1, activityAt: 1, tokens: 1, usage }), now, options).reason,
  ).toBe("cache-cold")
})

test("an archived, foreign-role or missing owner gets a fresh Architect", () => {
  for (const owner of [
    undefined,
    null,
    architect({ archived: true }),
    architect({ agent: "build" }),
  ])
    expect(routeArchitect(owner, now, options)).toEqual({
      action: "fresh",
      sessionID: null,
      reason: "missing",
    })
})

test("a busy warm owner is queued", () => {
  expect(routeArchitect(architect({ busy: true }), now, options)).toEqual({
    action: "queue",
    sessionID: "ses_owner",
    reason: "active",
  })
  expect(routeArchitect(architect({ busy: true, idleAt: undefined }), now, options).action).toBe(
    "queue",
  )
})

test("a busy owner queues without claiming a cache hit", () => {
  expect(
    routeArchitect(architect({ busy: true, activityAt: now - 20 * 60_000 }), now, options),
  ).toEqual({ action: "queue", sessionID: "ses_owner", reason: "active" })
})

test("activityAt takes precedence over idleAt", () => {
  expect(
    routeArchitect(architect({ idleAt: 1, activityAt: now - 1_000 }), now, options).reason,
  ).toBe("warm")
})

test("the cache expiry boundary renews without waiting for a larger prompt", () => {
  expect(
    routeArchitect(
      architect({ activityAt: now - options.architectCacheWindowMs, contextTokens: 1 }),
      now,
      options,
    ),
  ).toEqual({ action: "fresh", sessionID: null, reason: "cache-cold" })
})

test("a provider admission failure reuses the same cold Architect for retry", () => {
  const failed = architect({
    activityAt: now - 10 * 60_000,
    providerFailure: { type: "provider.auth", message: "Operation timed out after 30s" },
  })
  expect(routeArchitect(failed, now, options)).toEqual({
    action: "reuse",
    sessionID: "ses_owner",
    reason: "provider-failure",
  })
  expect(routeArchitect({ ...failed, providerFailure: undefined }, now, options)).toEqual({
    action: "fresh",
    sessionID: null,
    reason: "cache-cold",
  })
})

test("a warm stream outranks a colder failed stream even with less overlap", () => {
  expect(
    routeArchitectStream(
      [
        {
          session: architect({
            id: "failed",
            activityAt: now - 10 * 60_000,
            providerFailure: { type: "provider.auth", message: "offline" },
          }),
          taskIDs: ["task-1", "task-2"],
        },
        {
          session: architect({ id: "warm", activityAt: now - 1_000 }),
          taskIDs: ["task-1"],
        },
      ],
      { projectID: "project", directory: "/project", taskIDs: ["task-1", "task-2"] },
      now,
      options,
    ),
  ).toEqual({ action: "reuse", sessionID: "warm", reason: "warm" })
})

test("an active stream queues before a failed cold stream", () => {
  expect(
    routeArchitectStream(
      [
        {
          session: architect({ id: "active", busy: true, activityAt: now - 10 * 60_000 }),
          taskIDs: ["task-1"],
        },
        {
          session: architect({
            id: "failed",
            activityAt: now - 10 * 60_000,
            providerFailure: { type: "provider.auth", message: "offline" },
          }),
          taskIDs: ["task-2"],
        },
      ],
      { projectID: "project", directory: "/project", taskIDs: ["task-1", "task-2"] },
      now,
      options,
    ),
  ).toEqual({ action: "queue", sessionID: "active", reason: "active" })
})

test("stream routing prefers the warm Architect with the most direct task overlap", () => {
  const stream = {
    projectID: "project",
    directory: "/project",
    taskIDs: ["task-2"],
  }
  expect(
    routeArchitectStream(
      [
        {
          session: architect({ id: "dependent", activityAt: now - 1_000 }),
          taskIDs: ["task-1"],
          dependentTaskIDs: ["task-2"],
        },
        {
          session: architect({ id: "direct", activityAt: now - 1_000 }),
          taskIDs: ["task-2"],
        },
      ],
      stream,
      now,
      options,
    ),
  ).toEqual({ action: "reuse", sessionID: "direct", reason: "warm" })
})

test("stream routing creates a fresh Architect when matching history is cold", () => {
  expect(
    routeArchitectStream(
      [
        {
          session: architect({ id: "cold", activityAt: now - 10 * 60_000 }),
          taskIDs: ["task-1"],
        },
      ],
      { projectID: "project", directory: "/project", taskIDs: ["task-1"] },
      now,
      options,
    ),
  ).toEqual({ action: "fresh", sessionID: null, reason: "cache-cold" })
})

test("stream routing reuses a newly created stream before its first model request", () => {
  expect(
    routeArchitectStream(
      [
        {
          session: architect({ id: "new-stream", activityAt: undefined }),
          taskIDs: ["task-1"],
          initial: true,
        },
      ],
      { projectID: "project", directory: "/project", taskIDs: ["task-1"] },
      now,
      options,
    ),
  ).toEqual({ action: "reuse", sessionID: "new-stream", reason: "initial" })
})

test("stream routing does not reuse another model or project", () => {
  expect(
    routeArchitectStream(
      [
        {
          session: architect({
            id: "other-model",
            activityAt: now - 1_000,
            providerFailure: { type: "provider.chatgpt-limit", message: "limit" },
            model: { providerID: "other", id: "model" },
          }),
          taskIDs: ["task-1"],
        },
        {
          session: architect({
            id: "other-project",
            activityAt: now - 1_000,
            projectID: "other",
          }),
          taskIDs: ["task-1"],
        },
      ],
      {
        projectID: "project",
        directory: "/project",
        taskIDs: ["task-1"],
        model: { providerID: "expected", id: "model" },
      },
      now,
      options,
    ),
  ).toEqual({ action: "fresh", sessionID: null, reason: "missing" })
})

test("a busy Architect already bound to a task keeps its next notice despite a warm neighbour", () => {
  const stream = {
    projectID: "project",
    directory: "/project",
    taskIDs: ["task-1"],
    boundSessionID: "owner",
  }
  const candidates = [
    { session: architect({ id: "owner", busy: true }), taskIDs: ["task-1"] },
    { session: architect({ id: "neighbour" }), taskIDs: ["task-2"], dependentTaskIDs: ["task-1"] },
  ]
  expect(routeArchitectStream(candidates, stream, now, options)).toEqual({
    action: "queue",
    sessionID: "owner",
    reason: "active",
  })
})

test("a bound cold Architect keeps its native ID when the host supports compaction", () => {
  const owner = architect({ activityAt: 1 })
  expect(
    routeArchitectStream(
      [{ session: owner, taskIDs: ["task"] }],
      {
        taskIDs: ["task"],
        projectID: owner.projectID,
        directory: owner.directory,
        boundSessionID: owner.id,
      },
      now,
      { ...options, reuseCold: true },
    ),
  ).toEqual({ action: "reuse", sessionID: owner.id, reason: "cache-cold" })
})
