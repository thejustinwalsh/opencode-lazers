import { expect, test } from "bun:test"
import { inspectionDefinitions } from "./xstate-inspection-inventory.ts"
import { inspectionGraphSource } from "./xstate-inspection-graph.ts"

test("every discovered machine has a graph derived from its actual states and transitions", () => {
  for (const definition of inspectionDefinitions()) {
    const config = definition.config as { states: Record<string, unknown> }
    const graph = inspectionGraphSource(config)
    expect(graph.nodes.map(({ value }) => value)).toEqual(Object.keys(config.states))
    expect(graph.edges.length).toBeGreaterThan(0)
    expect(
      graph.edges.every(
        ({ from, to }) => Object.hasOwn(config.states, from) && Object.hasOwn(config.states, to),
      ),
    ).toBe(true)
  }
  const definitions = inspectionDefinitions()
  const task = inspectionGraphSource(definitions.find(({ id }) => id === "lazers-task")!.config)
  expect(task.edges).toContainEqual(
    expect.objectContaining({ from: "ready", to: "running", events: ["DISPATCH"] }),
  )
  const delivery = inspectionGraphSource(
    definitions.find(({ id }) => id === "runner-pr-delivery")!.config,
  )
  expect(delivery.edges).toContainEqual(
    expect.objectContaining({ from: "bound", to: "merged", events: ["OBSERVED_MERGED"] }),
  )
})
