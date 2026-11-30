/** One cancellable owner for every navigation and direct user interruption. */
export function createNavigationArbiter() {
  let current = new AbortController()
  return {
    next() {
      current.abort()
      current = new AbortController()
      return current.signal
    },
    cancel() {
      current.abort()
    },
  }
}
