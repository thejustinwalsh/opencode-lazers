import { createEffect, createRoot, on } from "solid-js"

/** Resolves once `current()` reads the exact server/session, or when `signal` aborts first. */
export function whenRouted(
  current: () => { server: string; id: string } | undefined,
  target: { server: string; id: string },
  signal: AbortSignal,
): Promise<void> {
  const matches = (session: { server: string; id: string } | undefined) =>
    session?.server === target.server && session.id === target.id
  if (matches(current()) || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    createRoot((dispose) => {
      const finish = () => {
        signal.removeEventListener("abort", finish)
        dispose()
        resolve()
      }
      signal.addEventListener("abort", finish, { once: true })
      createEffect(on(current, (session) => matches(session) && finish()))
    })
  })
}
