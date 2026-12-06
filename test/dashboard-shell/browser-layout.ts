export function requireLayout(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function find<T extends HTMLElement = HTMLElement>(
  selector: string,
  root: ParentNode = document,
) {
  const element = root.querySelector<T>(selector)
  if (!element) throw new Error(`Missing ${selector}`)
  return element
}

export const slot = (name: string) => `[data-slot="dialog-${name}"]`

function near(actual: number, expected: number, label: string) {
  if (Math.abs(actual - expected) > 1) throw new Error(`${label}: ${actual} ≠ ${expected}`)
}

function reachable(element: HTMLElement) {
  const { left, top, width, height } = element.getBoundingClientRect()
  const hit = document.elementFromPoint(left + width / 2, top + height / 2)
  if (!hit || !element.contains(hit)) throw new Error(`Unreachable: ${element.outerHTML}`)
}

export function measureModal() {
  const dialog = find("#dashboard")
  const modal = find(slot("container"), dialog).getBoundingClientRect()
  const header = find(slot("header"), dialog).getBoundingClientRect()
  const body = find("[data-scrollable]", dialog).getBoundingClientRect()
  const split = find(".lazers-dashboard-split", dialog).getBoundingClientRect()
  return { modal, header, body, split }
}

export function checkLayout() {
  const { modal, header, body, split } = measureModal()
  const titleBar = find("#standard-header").getBoundingClientRect()
  near(modal.left, 16, "left margin")
  near(modal.top - titleBar.bottom, 16, "margin beneath the title bar")
  near(innerWidth - modal.right, 16, "right margin")
  near(innerHeight - modal.bottom, 16, "bottom margin")
  near(split.top, body.top, "panes begin at body top")
  near(split.bottom, body.bottom, "panes reach the bottom edge")
  near(split.left, body.left, "panes reach the left edge")
  near(split.right, body.right, "panes reach the right edge")
  if (split.height < innerHeight - titleBar.height - 120) throw new Error("Collapsed modal body")

  const primary = find(".lazers-dashboard-region:has(> .lazers-dashboard-flow)")
  const companion = find(".lazers-dashboard-region:has(> .lazers-dashboard-companion)")
  const p = primary.getBoundingClientRect()
  const c = companion.getBoundingClientRect()
  if (p.width < 100 || c.width < 100) throw new Error("Collapsed pane width")
  if (split.width < 720) {
    near(c.top, p.bottom, "stacked panes")
    near(p.height + c.height, Math.max(split.height, 420), "stacked pane height")
  } else {
    near(p.height, split.height, "Radar pane fill")
    near(c.height, split.height, "Tasks pane fill")
  }
  near(document.documentElement.scrollWidth, innerWidth, "no document width overflow")
  near(document.documentElement.scrollHeight, innerHeight, "no document height overflow")
  checkHeader(header)
}

function checkHeader(header: DOMRect) {
  if (header.height > 44) throw new Error(`Header is ${header.height}px tall`)
  const dialog = find("#dashboard")
  const title = find(slot("title"), dialog)
  const sample = find(slot("description"), dialog)
  const close = find(slot("close-button"), dialog)
  requireLayout(title.textContent === "LAZERS Dashboard", "Missing Dashboard title")
  requireLayout(/sample data/i.test(sample.textContent ?? ""), "Missing sample data label")
  requireLayout(close.getAttribute("aria-label") === "Close", "Missing accessible Close")
  const elements = [title, sample, close]
  if (getComputedStyle(title).direction === "rtl") elements.reverse()
  let previousRight = header.left
  for (const element of elements) {
    const { left, right, top, bottom, width } = element.getBoundingClientRect()
    if (
      width <= 0 ||
      left < previousRight ||
      right > header.right ||
      top < header.top ||
      bottom > header.bottom ||
      element.scrollWidth > element.clientWidth
    ) {
      throw new Error(`Header overlaps or clips ${element.dataset.slot}`)
    }
    previousRight = right
  }
  reachable(close)
}

export function checkRTL() {
  const root = document.documentElement
  root.dir = "rtl"
  try {
    checkLayout()
    const primary = find(".lazers-dashboard-region:has(> .lazers-dashboard-flow)")
    const companion = find(".lazers-dashboard-region:has(> .lazers-dashboard-companion)")
    const divider = find('[role="separator"][aria-label="Resize dashboard panes"]')
    const original = Number(divider.getAttribute("aria-valuenow"))
    near(primary.getBoundingClientRect().left, divider.getBoundingClientRect().right, "RTL Radar")
    near(companion.getBoundingClientRect().right, divider.getBoundingClientRect().left, "RTL Tasks")
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))
    near(Number(divider.getAttribute("aria-valuenow")), original + 5, "RTL ArrowLeft")
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    near(Number(divider.getAttribute("aria-valuenow")), original, "RTL ArrowRight")
  } finally {
    root.removeAttribute("dir")
  }
}

export function checkShortStack() {
  const split = find(".lazers-dashboard-split")
  const flow = find(".lazers-radar-flow-session")
  requireLayout(split.scrollHeight > split.clientHeight, "short stack needs an internal scroll")
  reachable(flow)
  checkInspector()
  requireLayout(split.scrollTop > 0, "did not scroll from Radar to Tasks")
  find(".lazers-dashboard-flow").scrollIntoView({ block: "start" })
  near(split.scrollTop, 0, "scroll back to Radar")
  reachable(flow)
}

export function checkInspector() {
  const task = find<HTMLButtonElement>(".lazers-dashboard-list button:nth-child(2)")
  const chevron = find<HTMLButtonElement>(".lazers-details-chevron")
  task.scrollIntoView({ block: "center" })
  reachable(task)
  task.click()
  requireLayout(task.getAttribute("aria-pressed") === "true", "task not selected")
  const detail = find(".lazers-details-body")
  requireLayout(
    detail.textContent?.includes("Example task waiting for review"),
    "wrong inspector content",
  )
  const lastDetail = find(".lazers-dashboard-detail:last-child", detail)
  lastDetail.scrollIntoView({ block: "end" })
  near(find(".lazers-dashboard-companion").scrollTop, 0, "inspector needs no hidden scrolling")
  reachable(lastDetail)
  chevron.scrollIntoView({ block: "nearest" })
  reachable(chevron)
  reachable(find(`#dashboard ${slot("close-button")}`))
  chevron.click()
  requireLayout(!document.querySelector(".lazers-details-body"), "inspector did not collapse")
}

export function checkResize(frame: HTMLIFrameElement) {
  const width = innerWidth
  const height = innerHeight
  const panel = find("#dashboard")
  try {
    frame.style.width = "360px"
    near(innerWidth, 360, "resized viewport width")
    near(innerHeight, height, "unchanged viewport height")
    checkLayout()
    frame.style.height = "400px"
    near(innerHeight, 400, "resized viewport height")
    checkLayout()
    requireLayout(find("#dashboard") === panel, "the open dialog did not resize in place")
  } finally {
    frame.style.width = `${width}px`
    frame.style.height = `${height}px`
  }
}

export function otherDialogGeometry() {
  return ["container", "header", "title-group", "description", "body"]
    .map(slot)
    .concat("[data-scrollable]")
    .map((selector) => {
      const element = find(`#other ${selector}`)
      const { x, y, width, height } = element.getBoundingClientRect()
      const { display, flexDirection, overflow, padding } = getComputedStyle(element)
      return { x, y, width, height, display, flexDirection, overflow, padding }
    })
}
