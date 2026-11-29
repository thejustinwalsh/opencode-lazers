import type { ReviewSession } from "../session.ts"

export function ensureNavigationSource(session: ReviewSession, path: string, signal?: AbortSignal) {
  return typeof session.ensureSource === "function"
    ? session.ensureSource(path, signal)
    : session.ensure(path, signal)
}
