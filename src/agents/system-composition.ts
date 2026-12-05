import { legacyAgentID } from "./names.ts"
import { PACKAGED_AGENT_INSTRUCTIONS, type PackagedAgentID } from "./packaged-instructions.ts"

const startMarker = (agentID: string) => `<!-- lazers:packaged-agent:${agentID}:start -->`
const endMarker = (agentID: string) => `<!-- lazers:packaged-agent:${agentID}:end -->`

function stripWrapper(agentID: string, system: string): string {
  let result = system
  const start = startMarker(agentID)
  const end = endMarker(agentID)
  let searchAt = 0
  while (true) {
    const startAt = result.indexOf(start, searchAt)
    if (startAt < 0) break
    const endAt = result.indexOf(end, startAt + start.length)
    if (endAt < 0) break
    const nestedStart = result.indexOf(start, startAt + start.length)
    if (nestedStart >= 0 && nestedStart < endAt) {
      searchAt = nestedStart
      continue
    }
    result = `${result.slice(0, startAt)}${result.slice(endAt + end.length)}`
    searchAt = startAt
  }
  return result
}

/** Remove LAZERS' previous wrapper while leaving any native system text untouched. */
export function nativeAgentSystem(agentID: PackagedAgentID, system: string | undefined): string {
  if (!system) return ""
  const oldID = legacyAgentID(agentID)
  const result = stripWrapper(agentID, oldID ? stripWrapper(oldID, system) : system)
  // An older in-memory registration used the unmarked base alone.
  const legacyBase = PACKAGED_AGENT_INSTRUCTIONS[agentID]
  if (result.trim() === legacyBase.trim()) return ""
  if (result.trim() === "") return ""
  return result.trim()
}

/** Idempotent across transform replays; the native system remains a separate, visible section. */
export function composePackagedAgentSystem(
  agentID: PackagedAgentID,
  base: string,
  existingSystem: string | undefined,
): string {
  const native = nativeAgentSystem(agentID, existingSystem)
  const packaged = `${startMarker(agentID)}\n${base}\n${endMarker(agentID)}`
  return native ? `${packaged}\n\n${native}` : packaged
}
