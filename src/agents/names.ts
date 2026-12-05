const legacyNames: Readonly<Record<string, string>> = {
  implementor: "lazers-implementor",
  verifier: "lazers-verifier",
  planning: "lazers-planning",
  comprehension: "lazers-planning-comprehension",
  readiness: "lazers-planning-readiness",
  grounding: "lazers-planning-grounding",
  critic: "lazers-planning-critic",
  "zoom-out": "lazers-planning-zoom-out",
}

export const renamedAgents = Object.entries(legacyNames)
const currentNames = new Map(renamedAgents.map(([current, legacy]) => [legacy, current]))

export function currentAgentID(id: string) {
  return currentNames.get(id) ?? id
}

export function legacyAgentID(id: string) {
  return Object.hasOwn(legacyNames, id) ? legacyNames[id] : undefined
}
