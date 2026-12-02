import { expect, test } from "bun:test"
import { dashboardNavigation } from "../../src/dashboard/navigation.ts"

function navigation(session: (input: unknown) => Promise<{ location: { directory: string } }>) {
  const events: unknown[] = []
  let server = "test"
  const nav = dashboardNavigation(
    {
      sessions: { list: () => [] },
      tabs: { open: (ref: unknown, options: unknown) => events.push([ref, options]) },
      toast: { show: () => events.push("missing") },
    } as never,
    () => server,
    { session: { get: session } } as never,
    new AbortController().signal,
    {
      trajectory: () => events.push("trajectory"),
      review: () => events.push("review"),
      plan: () => events.push("plan"),
    },
    () => events.push("dismiss"),
  )
  return { nav, events, setServer: (value: string) => (server = value) }
}

test("a reveal does not focus an origin in the wrong checkout", async () => {
  const { nav, events } = navigation(async () => ({ location: { directory: "/other" } }))
  await nav.plan("/owner", "planning-id", "origin-session", new AbortController().signal)
  expect(events).toEqual(["missing"])
})

test("a moved session opens its exact ID on the selected server", async () => {
  const lookup = Promise.withResolvers<{ location: { directory: string } }>()
  const { nav, events } = navigation((input) => {
    expect(input).toEqual({ sessionID: "run-session" })
    return lookup.promise
  })
  const pending = nav.openAutomataSession("run-session", new AbortController().signal)
  lookup.resolve({ location: { directory: "/new" } })
  await pending
  expect(events).toEqual([[{ server: "test", id: "run-session" }, { focus: true }], "dismiss"])
})

test("a server change during lookup does not open or dismiss", async () => {
  const lookup = Promise.withResolvers<{ location: { directory: string } }>()
  const { nav, events, setServer } = navigation(() => lookup.promise)
  const pending = nav.openAutomataSession("run-session", new AbortController().signal)
  setServer("other")
  lookup.resolve({ location: { directory: "/new" } })
  await pending
  expect(events).toEqual([])
})

test("a denied or missing session shows an error without opening", async () => {
  const { nav, events } = navigation(async () => {
    throw new Error("not found or denied")
  })
  await nav.openAutomataSession("run-session", new AbortController().signal)
  expect(events).toEqual(["missing"])
})

test("an Automata session reveal is cancelled when the tab's lifetime ends during lookup", async () => {
  const lookup = Promise.withResolvers<{ location: { directory: string } }>()
  const { nav, events } = navigation(() => lookup.promise)
  const tab = new AbortController()
  const pending = nav.openAutomataSession("run-session", tab.signal)
  tab.abort()
  lookup.resolve({ location: { directory: "/run" } })
  await pending
  expect(events).toEqual([])
})
