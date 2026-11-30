import { expect, test } from "bun:test"
import { sessionActivity } from "./native-session-activity.ts"

test.each([
  { agent: "architect", model: undefined, busy: 20, idle: 30, expected: {} },
  { agent: "architect", model: 0, busy: 20, idle: 30, expected: { activityAt: 0 } },
  { agent: "architect", model: 10, busy: 20, idle: 30, expected: { activityAt: 10 } },
  { agent: "implementor", model: 90, busy: 20, idle: 30, expected: { activityAt: 30 } },
  { agent: "auditor", model: undefined, busy: 30, idle: 20, expected: { activityAt: 30 } },
  { agent: "implementor", model: 90, busy: 0, idle: 0, expected: {} },
  { agent: undefined, model: 90, busy: 20, idle: 30, expected: { activityAt: 30 } },
])("native $agent activity uses its own clock ($model, $busy, $idle)", (row) => {
  expect(sessionActivity(row.agent, row.model, row.busy, row.idle)).toEqual(row.expected)
})
