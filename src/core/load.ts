import { TaskRepository, taskDatabasePath, waitForWriteLock } from "../storage.ts"
import { installRequiredDatabase } from "../storage/installation/required.ts"
import { acquireLazersCore } from "./core.ts"
import type { LazersCoreHandle, LazersCoreInfo } from "./core.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { projectsDefaultsOf, setProjectOverviewDefaults } from "../projects/overview-store.ts"
import { acquirePresence } from "../projects/presence.ts"

/**
 * Take the schema installs and upgrades that core construction would run, waiting for the write
 * lock. Another copy's index worker or another process can hold it for a second or more; the
 * synchronous construction only waits 250 ms per statement and a failure there would leave the
 * location without its RPCs. A failed attempt closes its own handle and leaves nothing behind.
 * The returned handle keeps the connection (and its install keys) alive: the caller closes it
 * once the core holds its own, so construction runs no write on a current database.
 */
export function prepareDatabase(
  info: Pick<LazersCoreInfo, "dataDirectory" | "projectDirectory" | "projectID" | "options">,
  options: { deadlineMs?: number } = {},
) {
  const path = taskDatabasePath(info.dataDirectory)
  return waitForWriteLock(() => {
    const repository = new TaskRepository(path, info.projectDirectory, {
      deferSchemaInstallation: true,
    })
    try {
      installRequiredDatabase(repository, info)
      // Process-wide records the core would write: this service's settings defaults and the
      // project's presence. Both follow the committed compatibility preflight.
      setProjectOverviewDefaults(repository, projectsDefaultsOf(info.options))
      const presence = acquirePresence(repository, info.projectDirectory)
      return {
        repository,
        close() {
          presence.release()
          repository.close()
        },
      }
    } catch (error) {
      repository.close()
      throw error
    }
  }, options)
}

/** `acquireLazersCore` after the database is prepared; a failure here registers nothing. */
export async function loadLazersCore(
  ctx: Plugin.Context,
  info: LazersCoreInfo,
  options: { deadlineMs?: number } = {},
): Promise<LazersCoreHandle> {
  const prepared = await prepareDatabase(info, options)
  try {
    return acquireLazersCore(ctx, info)
  } finally {
    prepared.close()
  }
}
