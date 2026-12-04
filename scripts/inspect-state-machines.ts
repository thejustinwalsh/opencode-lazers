import { createActor, transition, type AnyStateMachine } from "xstate"
import { getShortestPaths } from "xstate/graph"
import { routedCompletionMachine } from "../src/runner/routed-completion.ts"
import {
  lifecycleMachines,
  taskPhaseAction,
  taskPhasePolicies,
} from "../src/runner/lifecycle-machines.ts"

function inspectTaskPhaseContract() {
  const machine = lifecycleMachines.taskPhase
  const states = Object.keys(machine.states)
  const contractStates = Object.keys(taskPhasePolicies)
  if (JSON.stringify([...states].sort()) !== JSON.stringify([...contractStates].sort()))
    throw new Error(
      `task-phase contract drift: ${states.join(", ")} != ${contractStates.join(", ")}`,
    )
  for (const [state, config] of Object.entries(machine.config.states ?? {})) {
    const tags = [...(machine.states[state]?.tags ?? [])]
    const action = taskPhaseAction(state as keyof typeof taskPhasePolicies)
    if (tags.length !== 1 || tags[0] !== action)
      throw new Error(`task-phase ${state} must expose action tag ${action}`)
    for (const target of Object.values(config.on ?? {}).flatMap((value) =>
      Array.isArray(value) ? value : [value],
    )) {
      const targetState =
        typeof target === "string" ? target : (target as { target?: string }).target
      if (targetState && !machine.states[targetState])
        throw new Error(`task-phase ${state} points at unknown state ${targetState}`)
    }
  }
  return states.map((state) => ({
    state,
    action: taskPhaseAction(state as keyof typeof taskPhasePolicies),
    ...taskPhasePolicies[state as keyof typeof taskPhasePolicies],
  }))
}

// Diagram the registered models. Also exercise recovery entry states which may
// already exist in the database even when fresh executions cannot enter them.
function inspect(machine: AnyStateMachine, contexts: Record<string, number>[] = [{}]) {
  const paths = getShortestPaths(machine, {
    events: machine.events.map((type) => ({ type })),
    serializeState: (state) =>
      JSON.stringify(contexts.length > 1 ? [state.value, state.context] : state.value),
  })
  const reachable = new Set(paths.map((path) => path.state.value))
  const states = Object.keys(machine.states)
  const aliases = new Map(states.map((state, index) => [state, `s${index}`]))
  const lines = states.map((state) => {
    const tags = [...machine.states[state]!.tags]
    const label = [state, ...tags].join(" · ")
    return `  state "${label}" as ${aliases.get(state)}`
  })
  const actor = createActor(machine)
  lines.push(`  [*] --> ${aliases.get(String(actor.getSnapshot().value))}`)
  let exercised = 0
  for (const state of states) {
    for (const context of contexts) {
      const current = machine.resolveState({ value: state, context })
      const saved = JSON.parse(JSON.stringify(machine.getPersistedSnapshot(current)))
      const restored = createActor(machine, { snapshot: saved }).getSnapshot()
      for (const type of machine.events) {
        const event = { type }
        if (current.can(event) !== restored.can(event))
          throw new Error(`${machine.id}.${state} changed admission for ${type} after restoration`)
        if (!current.can(event)) continue
        const next = transition(machine, current, event)[0]
        const replay = transition(machine, restored, event)[0]
        if (
          JSON.stringify([next.value, next.context]) !==
          JSON.stringify([replay.value, replay.context])
        )
          throw new Error(`${machine.id}.${state} changed target for ${type} after restoration`)
        if (next.value !== state)
          lines.push(`  ${aliases.get(state)} --> ${aliases.get(String(next.value))}: ${type}`)
        exercised++
      }
    }
  }
  return {
    states: states.length,
    reachable: reachable.size,
    exercised,
    other: states.filter((s) => !reachable.has(s)),
    lines: [...new Set(lines)],
  }
}

const result: ({ name: string } & ReturnType<typeof inspect>)[] = Object.entries(
  lifecycleMachines,
).map(([name, m]) => ({ name, ...inspect(m) }))
result.push({
  name: "routedCompletion",
  ...inspect(routedCompletionMachine, [
    { failures: 0, failureLimit: 5 },
    { failures: 4, failureLimit: 5 },
  ]),
})
console.log("# LAZERS runtime state machines\n")
const taskPhaseRows = inspectTaskPhaseContract()
console.log(
  "## Task phase authority contract\n\nThis table is generated from `lifecycleMachines.taskPhase` and its production wake policy. Each task has one bound Architect. Its phase records who owns the current operation. `Session actor` identifies whose work the runtime observes. `Recipient` identifies who can receive the next routed prompt. A decision goes to the bound Architect even when the phase suppresses generic reminders.\n\n| Phase | Action tag | Recipient | Operation owner | Session binding | Session actor | Wake class | Suppress generic Architect reminder | Suppress reminder on running plan | Completion tool required |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
)
for (const row of taskPhaseRows)
  console.log(
    `| \`${row.state}\` | \`${row.action}\` | ${row.recipient} | ${row.operation} | ${row.session} | ${row.sessionActor} | ${row.wake} | ${row.suppressArchitectWake} | ${row.suppressRunningWake} | ${row.requiresCompletionTool ?? false} |`,
  )
console.log(
  "\nContract check: every registered task phase has exactly one action tag, every target is a registered phase, and every phase has an explicit production operation/session/wake policy.\n",
)
console.log(
  "These diagrams come from the registered XState models in this checkout. The runner exercised accepted event types before and after restoring each state. Counts include self-transitions. Diagrams omit self-transitions for readability. Plan guards that take work facts require runtime scenarios to establish their effects.\n",
)
console.log(
  "| Machine | States | Reachable from initial state with type-only events | Restored state/event pairs exercised | Additional states inspected directly |\n| --- | ---: | ---: | ---: | --- |",
)
for (const row of result)
  console.log(
    `| ${row.name} | ${row.states} | ${row.reachable} | ${row.exercised} | ${row.other.join(", ")} |`,
  )
for (const row of result)
  console.log(
    `\n## ${row.name}\n\n\x60\x60\x60mermaid\nstateDiagram-v2\n${row.lines.join("\n")}\n\x60\x60\x60`,
  )
