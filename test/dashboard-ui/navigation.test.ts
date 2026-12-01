import { expect, test } from "bun:test"
import { dashboardNavigation } from "../../src/dashboard/navigation.ts"

function navigation(session: () => Promise<{ location: { directory: string } }>) {
  const events: string[] = []
  const nav = dashboardNavigation(
    {
      sessions: { list: () => [] },
      tabs: { open: () => events.push("open") },
      toast: { show: () => events.push("missing") },
    } as never,
    () => "test",
    { session: { get: session } } as never,
    new AbortController().signal,
    {
      trajectory: () => events.push("trajectory"),
      review: () => events.push("review"),
      plan: () => events.push("plan"),
    },
    () => events.push("dismiss"),
  )
  return { nav, events }
}

test("a reveal does not focus an origin in the wrong checkout", async () => {
  const { nav, events } = navigation(async () => ({ location: { directory: "/other" } }))
  await nav.plan("/owner", "planning-id", "origin-session", new AbortController().signal)
  expect(events).toEqual(["missing"])
})

test("an Automata session reveal is cancelled when the tab's lifetime ends during lookup", async () => {
  const lookup = Promise.withResolvers<{ location: { directory: string } }>()
  const { nav, events } = navigation(() => lookup.promise)
  const tab = new AbortController()
  const pending = nav.open("run-session", "/run", tab.signal)
  tab.abort()
  lookup.resolve({ location: { directory: "/run" } })
  await pending
  expect(events).toEqual([])
})
