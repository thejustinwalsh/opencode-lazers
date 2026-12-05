import type { Database } from "bun:sqlite"
import { currentAgentID, legacyAgentID } from "../../agents/names.ts"
import type { TaskRepository } from "../../storage.ts"
import { z } from "zod"

// Native Agent.ID is a branded string; registration is checked by the RPC owner.
const AgentID = z.string()
const Instructions = z.string()
const StoredSupplement = z.strictObject({
  revision: z.int().positive(),
  instructions: Instructions.nullable(),
})

export type ProjectAgentSupplement = {
  revision: number
  instructions: string | null
}

export type ProjectAgentSupplementWrite =
  { ok: true; supplement: ProjectAgentSupplement } | { ok: false; current: ProjectAgentSupplement }

export function projectAgentSupplementName(agentID: string): string {
  return `agentInstructions:${AgentID.parse(agentID)}`
}

function supplementName(db: Database, projectKey: string, id: string) {
  const current = currentAgentID(id)
  const name = projectAgentSupplementName(current)
  const legacy = legacyAgentID(current)
  if (!legacy) return name
  const previous = projectAgentSupplementName(legacy)
  return (
    db
      .query<{ name: string }, [string, string, string, string]>(
        "SELECT name FROM lazers_settings WHERE scope=? AND name IN (?,?) ORDER BY name=? DESC LIMIT 1",
      )
      .get(projectKey, name, previous, name)?.name ?? name
  )
}

function decodeStored(value: string | undefined): ProjectAgentSupplement {
  if (value === undefined) return { revision: 0, instructions: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error("Stored project agent instructions are unreadable")
  }
  const result = StoredSupplement.safeParse(parsed)
  if (!result.success) throw new Error("Stored project agent instructions are invalid")
  return result.data
}

/** The canonical project's stored supplement and per-agent optimistic-concurrency revision. */
export function readProjectAgentSupplement(
  repository: Pick<TaskRepository, "read">,
  projectKey: string,
  agentID: string,
): ProjectAgentSupplement {
  if (!projectKey || projectKey === "global") throw new Error("A project key is required")
  const value = repository.read(
    (db) =>
      db
        .query<{ value: string }, [string, string]>(
          "SELECT value FROM lazers_settings WHERE scope=? AND name=?",
        )
        .get(projectKey, supplementName(db, projectKey, agentID))?.value,
  )
  return decodeStored(value)
}

/** Compare and update only the selected agent's row in canonical project settings. */
export function writeProjectAgentSupplement(
  repository: TaskRepository,
  input: {
    projectKey: string
    agentID: string
    expectedRevision: number
    instructions: string | null
  },
): ProjectAgentSupplementWrite {
  if (!input.projectKey || input.projectKey === "global")
    throw new Error("A project key is required")
  const agentID = AgentID.parse(input.agentID)
  const expectedRevision = z.int().nonnegative().parse(input.expectedRevision)
  const instructions =
    input.instructions === null || input.instructions.trim() === ""
      ? null
      : Instructions.parse(input.instructions)
  return repository.atomic((db) => {
    const name = supplementName(db, input.projectKey, agentID)
    const raw = db
      .query<{ value: string }, [string, string]>(
        "SELECT value FROM lazers_settings WHERE scope=? AND name=?",
      )
      .get(input.projectKey, name)?.value
    const current = decodeStored(raw)
    if (current.revision !== expectedRevision) return { ok: false, current }
    if (current.instructions === instructions) return { ok: true, supplement: current }

    const supplement = { revision: current.revision + 1, instructions }
    db.query(
      `INSERT INTO lazers_settings(scope,name,value,updated_at) VALUES(?,?,?,?)
       ON CONFLICT(scope,name) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
    ).run(input.projectKey, name, JSON.stringify(supplement), Date.now())
    repository.changed()
    return { ok: true, supplement }
  })
}
