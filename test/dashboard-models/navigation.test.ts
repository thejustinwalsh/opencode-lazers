import { expect, test } from "bun:test"
import { createDashboardModelsBinding } from "../../src/models/models-dashboard-binding.ts"
import { modelsInitialPreference } from "../../src/models/panel-shared.ts"
import type { TaskTrajectoryRequest } from "../../src/tasks/panel.tsx"

test("Models sends a contributor in another checkout to the Dashboard reveal owner", () => {
  const target = {
    taskID: "task",
    reference: "LZ-1",
    projectID: "source-project",
    projectDirectory: "/another.worktrees/checkout",
  }
  const requests: TaskTrajectoryRequest[] = []
  const binding = createDashboardModelsBinding({
    dashboard: {} as never,
    client: () =>
      ({ project: { list: async () => [{ id: "other", canonical: "/another" }] } }) as never,
    active: () => true,
    connected: () => true,
    settingsOwner: () => ({
      operator: { kind: "project", key: "source", directory: "/source" },
      projectID: "source-project",
    }),
    target: () => ({ kind: "all" }),
    prefs: () => modelsInitialPreference,
    save: () => {},
    openTrajectory: (request) => requests.push(request),
  })
  binding.openTrajectory(target)
  expect(requests).toEqual([target])
})
