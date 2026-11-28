function settleOnAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const abort = () => {
      signal.removeEventListener("abort", abort)
      reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort)
        reject(error)
      },
    )
  })
}

/** Run at most `limit` operations at once and stop queued work on failure or cancellation. */
export async function mapBounded<T, R>(
  values: readonly T[],
  limit: number,
  signal: AbortSignal,
  run: (value: T, index: number, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  signal.throwIfAborted()
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError("limit must be a positive integer")
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  const results = new Array<R>(values.length)
  let next = 0
  let failure: unknown
  let failed = false

  const worker = async () => {
    while (next < values.length && !combined.aborted) {
      const index = next++
      try {
        results[index] = await settleOnAbort(
          Promise.resolve().then(() => run(values[index]!, index, combined)),
          combined,
        )
      } catch (error) {
        if (!failed) {
          failed = true
          failure = error
        }
        controller.abort(error)
        return
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, () => worker()))
  signal.throwIfAborted()
  if (failed) throw failure
  combined.throwIfAborted()
  return results
}
