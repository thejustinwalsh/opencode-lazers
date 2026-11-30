import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { realpathSync } from "node:fs"
import { dirname } from "node:path"
import { TaskRepository } from "../storage.ts"
import { registerAutomataAgent } from "./agent.ts"
import { automataRoot, ownedRunFolder } from "./location.ts"
import { AutomataStore } from "./store.ts"
import { nativeHost } from "../runner/native.ts"
import { registerStoppedTurns } from "./stopped-turns.ts"
import { registerAutomataTool } from "./tool.ts"

/** The run whose folder a location is, reading the database's own path as the folders record it. */
export function runOfLocation(databasePath: string, directory: string) {
  const roots = [databasePath, resolved(databasePath)]
  const paths = [directory, resolved(directory)]
  for (const root of roots)
    for (const path of paths) {
      const owned = ownedRunFolder(automataRoot(root), path)
      if (owned) return owned
    }
  return undefined
}

function resolved(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * LAZERS in the folder of one Automata run: the Automata agent, its tool and Stop, nothing else. The
 * folder is temporary work of the Automata's project, so it gets no project core, identity, index
 * or scheduler of its own; the project's core drives the run.
 */
export function registerRunLocation(ctx: Plugin.Context, databasePath: string) {
  return Effect.gen(function* () {
    const repository = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new TaskRepository(databasePath, dirname(databasePath), {
            deferSchemaInstallation: true,
          }),
      ),
      (opened) => Effect.sync(() => opened.close()),
    )
    yield* registerAutomataAgent(ctx)
    yield* registerStoppedTurns(ctx, repository, nativeHost(ctx, repository).messages)
    // The tool finds its run by session, whichever project the Automata belongs to.
    yield* registerAutomataTool(ctx, new AutomataStore(repository))
  })
}
