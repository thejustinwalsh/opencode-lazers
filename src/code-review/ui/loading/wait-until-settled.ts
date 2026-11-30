/** Wait for shared work without cancelling it when this caller leaves. */
export function waitUntilSettled(promise: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise.then(() => undefined)
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
    if (signal.aborted) done()
    void promise.then(done, done)
  })
}
