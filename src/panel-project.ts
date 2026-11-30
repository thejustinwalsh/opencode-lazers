type ProjectRecord = { id: string; canonical: string; sandboxes?: readonly string[] }
/** The shape of a run's folder and what is in it: `<data>/automata/<automata id>/<run id>`. */
const AUTOMATA_FOLDER = /[\\/]automata[\\/][0-9a-f-]{36}[\\/][0-9a-f-]{36}(?:[\\/]|$)/
const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path)

export function panelProjectIdentity(project: { id: string; canonical: string }) {
  return { project: project.canonical, projectID: project.id }
}

export function matchPanelProject<T extends ProjectRecord>(
  projects: readonly T[],
  directory: string,
): T | undefined {
  const target = trimSlash(directory)
  let best: { project: T; length: number } | undefined
  for (const project of projects) {
    const canonical = trimSlash(project.canonical)
    const owned =
      target === canonical ||
      target.startsWith(`${canonical}.worktrees/`) ||
      (project.sandboxes ?? []).some((sandbox) => trimSlash(sandbox) === target)
    if (owned && (!best || canonical.length > best.length))
      best = { project, length: canonical.length }
  }
  return best?.project
}

/** Durable project identity does not require the viewed worker's checkout to still exist. */
export async function resolvePanelProject(
  client: {
    project: {
      list(input?: undefined, options?: { signal?: AbortSignal }): Promise<readonly ProjectRecord[]>
    }
    session?: {
      get(
        input: { sessionID: string },
        options?: { signal?: AbortSignal },
      ): Promise<{ projectID: string; metadata?: Readonly<Record<string, unknown>> }>
    }
  },
  directory: string,
  signal: AbortSignal,
  sessionID?: string,
) {
  const projects = await client.project.list(undefined, { signal })
  // A run in a folder of its own is another OpenCode project; its panels are its Automata's project's.
  // The session names it and its children inherit the name; the project's service decides admission.
  if (sessionID && client.session && AUTOMATA_FOLDER.test(directory)) {
    const { metadata } = await client.session.get({ sessionID }, { signal })
    const owner = projects.find(
      (candidate) => candidate.canonical === metadata?.lazersAutomataProject,
    )
    if (owner) return panelProjectIdentity(owner)
  }
  let project = matchPanelProject(projects, directory)
  if (!project && sessionID && client.session) {
    const session = await client.session.get({ sessionID }, { signal })
    project = projects.find((candidate) => candidate.id === session.projectID)
  }
  if (!project) throw new Error(`No known OpenCode project owns ${directory}.`)
  return panelProjectIdentity(project)
}
