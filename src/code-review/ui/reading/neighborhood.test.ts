import { afterEach, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import type { CodeReviewFixtureResources } from "../../analysis/test-fixture.ts"
import { createRegisteredReadingFixture } from "../../../../test/code-review/reading-experience/registered-fixture.ts"
import { ReviewSession } from "../session.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
afterEach(() => {
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("explicit owners survive neighborhood changes; the last cancelled owner releases the read", async () => {
  const { comparison, transport } = await createRegisteredReadingFixture(resources, {
    additionalFiles: 8,
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const signals: AbortSignal[] = []
  const session = new ReviewSession(
    {
      ...transport,
      async shape(source, signal) {
        signals.push(signal)
        await gate
        signal.throwIfAborted()
        return transport.shape(source, signal)
      },
    },
    comparison,
    new AbortController().signal,
  )
  try {
    await session.load()
    const path = session.files().find((file) => file.base && file.head)?.path
    expect(path).toBeDefined()
    const first = new AbortController()
    const second = new AbortController()
    const a = session.ensure(path!, first.signal)
    const b = session.ensure(path!, second.signal)
    await Promise.resolve()
    expect(signals.length).toBeGreaterThan(0)
    session.near([])
    expect(signals.every((signal) => !signal.aborted)).toBe(true)
    first.abort()
    await a
    expect(signals.every((signal) => !signal.aborted)).toBe(true)
    second.abort()
    await b
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(session.view(path!).phase).toBe("waiting")
  } finally {
    release()
    session.dispose()
  }
})

test("source navigation resolves while optional analysis is still pending", async () => {
  const { comparison, transport } = await createRegisteredReadingFixture(resources)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let analysisFinished = false
  const session = new ReviewSession(
    {
      ...transport,
      async analysis(request, signal) {
        await gate
        signal.throwIfAborted()
        analysisFinished = true
        return transport.analysis?.(request, signal)
      },
    },
    comparison,
    new AbortController().signal,
  )
  try {
    await session.load()
    await session.ensureSource("src/z-feature.ts")
    expect(session.view("src/z-feature.ts").phase).toBe("ready")
    expect(session.textsOf("src/z-feature.ts")?.head).toContain("toLowerCase")
    expect(analysisFinished).toBe(false)
  } finally {
    release()
    session.dispose()
  }
})
