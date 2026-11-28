/** Coalesce observer measurements and publish them outside the observer delivery cycle. */
export function createDeferredMeasurement<T, Frame>(
  requestFrame: (run: () => void) => Frame,
  cancelFrame: (frame: Frame) => void,
  publish: (value: T) => void,
) {
  let frame: Frame | undefined
  let current: T | undefined
  let pending: T | undefined

  const measure = (value: T) => {
    if (Object.is(value, current)) {
      if (frame !== undefined) cancelFrame(frame)
      frame = undefined
      pending = undefined
      return
    }
    pending = value
    if (frame !== undefined) cancelFrame(frame)
    frame = requestFrame(() => {
      frame = undefined
      if (pending === undefined) return
      current = pending
      pending = undefined
      publish(current)
    })
  }

  const dispose = () => {
    if (frame !== undefined) cancelFrame(frame)
    frame = undefined
    pending = undefined
  }

  return { measure, dispose }
}
