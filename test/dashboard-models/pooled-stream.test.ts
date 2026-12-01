import { expect, test } from "bun:test"
import { registerDecisionViewOpener } from "../../src/models/decision-view-registry.ts"
import { modelViewSource } from "../../src/streams/sources/models.ts"
import type { StreamContext } from "../../src/streams/source.ts"

test("pooled Models streams open a single lease using only admitted checkout membership", async () => {
  const directory = "/dashboard-models-test"
  const requests: unknown[] = []
  const released: number[] = []
  const unregister = registerDecisionViewOpener(directory, {
    datastoreID: "dashboard-fixture",
    open(request) {
      requests.push(request)
      return 31
    },
    release: (id) => released.push(id),
  })
  const unregisterForeign = registerDecisionViewOpener(directory, {
    datastoreID: "foreign",
    open: () => {
      throw new Error("Opened a foreign registry")
    },
    release: () => {
      throw new Error("Released a foreign lease")
    },
  })
  try {
    const context = {
      projectDirectory: directory,
      operatorScope: {
        target: { kind: "all" },
        directories: ["/registered/z", "/registered/a", "/registered/z"],
        coverage: { datastore: { id: "dashboard-fixture" } },
      },
      assertAction: () => {
        throw new Error("No session authorization for operator scope")
      },
    } as unknown as StreamContext
    const filter = await modelViewSource.authorize!(
      {
        projectDirectory: "/forged",
        projectDirectories: ["/forged"],
        viewID: 999,
        operatorViewKey: "forged",
        operatorDatastoreID: "foreign",
        pooled: true,
        view: { filters: { persona: null, taskKind: null, period: { from: null, to: null } } },
      },
      context,
    )
    expect(requests).toEqual([
      {
        projects: ["/registered/a", "/registered/z"],
        filters: { persona: null, taskKind: null, period: { from: null, to: null } },
        taskID: null,
        basis: null,
      },
    ])
    expect(modelViewSource.filter(filter)).toEqual({
      where: "model_decision_views.id = ?",
      params: [31],
    })
    modelViewSource.release?.(filter)
    expect(released).toEqual([31])
  } finally {
    unregisterForeign()
    unregister()
  }
})
