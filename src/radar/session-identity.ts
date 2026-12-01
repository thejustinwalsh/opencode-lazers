export function radarSessionKey(sessionID: string, ownerDirectory?: string) {
  return ownerDirectory === undefined ? sessionID : JSON.stringify([ownerDirectory, sessionID])
}

export type RadarSessionRef = { key: string; sessionID: string; ownerDirectory?: string }

export function radarSessionRef(row: Record<string, unknown>, qualify: boolean): RadarSessionRef {
  const sessionID = String(row.session_id)
  const ownerDirectory =
    qualify && typeof row.project_directory === "string" ? row.project_directory : undefined
  return { key: radarSessionKey(sessionID, ownerDirectory), sessionID, ownerDirectory }
}

/** A row owner can narrow a resolved operator scope, never enlarge it. */
export function radarOwnerDirectories(directories: readonly string[], ownerDirectory?: string) {
  return ownerDirectory === undefined
    ? directories
    : directories.includes(ownerDirectory)
      ? [ownerDirectory]
      : []
}
