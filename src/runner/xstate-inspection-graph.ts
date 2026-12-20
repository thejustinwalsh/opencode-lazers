import { delimiter } from "node:path"

export type InspectionGraph = {
  svg: string
  nodes: { id: string; value: string }[]
  edges: { id: string; from: string; to: string; events: string[] }[]
}

type Transition = string | { target?: string | string[] }
type StateConfig = {
  type?: string
  on?: Record<string, Transition | Transition[]>
}
type MachineConfig = StateConfig & { initial: string; states: Record<string, StateConfig> }

/** The canonical LAZERS machines have flat state values. Delegate placement and routing to dot. */
export function inspectionGraphSource(config: unknown) {
  const machine = config as MachineConfig
  const nodes = Object.keys(machine.states).map((value, index) => ({ id: `node-${index}`, value }))
  const byValue = new Map(nodes.map((node) => [node.value, node.id]))
  const edges: InspectionGraph["edges"] = []
  for (const { value: from } of nodes) {
    const state = machine.states[from]!
    if (state.type === "final") continue
    const transitions = { ...machine.on, ...state.on }
    const byTarget = new Map<string, Set<string>>()
    for (const [event, transition] of Object.entries(transitions)) {
      for (const alternative of Array.isArray(transition) ? transition : [transition]) {
        const targets = typeof alternative === "string" ? alternative : alternative.target
        for (const target of typeof targets === "string" ? [targets] : (targets ?? [])) {
          const to = target.replace(/^\./, "")
          if (!byValue.has(to)) throw new Error(`Unsupported graph target ${target}`)
          const events = byTarget.get(to) ?? new Set<string>()
          events.add(event)
          byTarget.set(to, events)
        }
      }
    }
    for (const [to, events] of byTarget) {
      edges.push({ id: `edge-${edges.length}`, from, to, events: [...events] })
    }
  }
  const quote = (value: string) => JSON.stringify(value)
  const initial = byValue.get(machine.initial)
  const dot = [
    "digraph machine {",
    'graph [bgcolor="transparent", rankdir=LR, pad=0.25, nodesep=0.32, ranksep=0.5, splines=spline];',
    'node [shape=box, style="rounded,filled", fontname="Helvetica", fontsize=13, color="#5a5d66", fillcolor="#202227", fontcolor="#e9e9eb", margin="0.18,0.12"];',
    'edge [color="#646873", fontcolor="#a4a7b0", fontname="Helvetica", fontsize=10, arrowsize=0.65];',
    ...nodes.map(
      ({ id, value }) =>
        `${quote(id)} [id=${quote(id)}, label=${quote(value)}${machine.states[value]?.type === "final" ? ", peripheries=2" : ""}];`,
    ),
    ...(initial
      ? [`start [shape=point, color="#8d99b3", width=0.12]; start -> ${quote(initial)};`]
      : []),
    ...edges.map(
      ({ id, from, to, events }) =>
        `${quote(byValue.get(from)!)} -> ${quote(byValue.get(to)!)} [id=${quote(id)}, xlabel=${quote(events.join(" / "))}${from === to ? ", constraint=false" : ""}];`,
    ),
    "}",
  ].join("\n")
  return { dot, nodes, edges }
}

/** Use the host's Graphviz installation; no cloud API, model calls or bundled renderer. */
export async function renderInspectionGraph(config: unknown): Promise<InspectionGraph> {
  const { dot, nodes, edges } = inspectionGraphSource(config)
  const path = [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin"]
    .filter(Boolean)
    .join(delimiter)
  const executable = Bun.which("dot", { PATH: path })
  if (!executable)
    throw new Error(
      "Graphviz is missing. Install it with brew install graphviz (or your system package manager).",
    )
  const child = Bun.spawn([executable, "-Tsvg"], {
    stdin: new Blob([dot]),
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [svg, diagnostic, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`Graphviz failed: ${diagnostic.trim()}`)
  return { svg: svg.slice(svg.indexOf("<svg")), nodes, edges }
}
