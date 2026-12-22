import type { DemoMessageBody } from "../../src/lib/demo-protocol"

export function takeover(
  pause: () => void,
  reset: () => void,
  post: (message: DemoMessageBody) => void,
) {
  let timer = 0
  function release() {
    if (!timer) return
    clearTimeout(timer)
    timer = 0
    document.documentElement.removeAttribute("data-manual")
    post({ type: "control", manual: false })
  }
  function interact(event: Event) {
    if (!event.isTrusted) return
    // Let the browser distinguish a tap from a pan. Scrolling past a panel
    // must not start the 90-second manual session.
    if (!timer && event.type === "wheel") {
      event.stopPropagation()
      return
    }
    if (!timer && event.type === "pointermove") return
    if (
      event instanceof PointerEvent &&
      event.type === "pointerdown" &&
      event.pointerType === "touch"
    )
      return
    if (!timer) {
      document.documentElement.setAttribute("data-manual", "")
      pause()
    }
    if (!timer || event.type === "pointerdown" || event.type === "keydown") {
      post({ type: "control", manual: true })
    }
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      release()
      reset()
    }, 90000)
  }
  for (const type of ["pointerdown", "pointermove", "keydown", "wheel", "click", "input"])
    window.addEventListener(type, interact, { capture: true, passive: true })
  return { release, manual: () => Boolean(timer) }
}
