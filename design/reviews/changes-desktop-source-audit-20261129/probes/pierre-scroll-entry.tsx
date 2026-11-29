// Browser half of the LZ-307 Pierre scroll probe; built and evaluated by pierre-scroll.probe.ts.
// It drives the real ReviewCodeView adapter over the installed Pierre CodeView in Happy DOM.
// Geometry is stubbed (a 600 px viewport and a stored scrollTop); Happy DOM has no layout.
import { render } from "solid-js/web"
import {
  ReviewCodeView,
  type ReviewCodeViewHandle,
  type ReviewItem,
} from "../../../../src/code-review/ui/renderer/code-view.tsx"
import { placeholderDiff } from "../../../../src/code-review/ui/session.ts"
import { toLineDiff } from "../../../../src/code-review/ui/renderer/structural.ts"
import { registerHostSyntaxTheme } from "../../../../src/code-review/ui/renderer/theme.ts"
import { captureReadingAnchor } from "../../../../src/code-review/ui/reading/anchor.ts"

type PierreInstance = {
  updateItem(item: ReviewItem): boolean
  render(immediate?: boolean): void
  getScrollTop(): number
  getTopForItem(id: string): number | undefined
  pendingScrollTarget?: unknown
}

declare global {
  interface Window {
    __PROBE_RESULT: Promise<unknown>
    __INSTANCE?: PierreInstance
  }
}

const VIEWPORT = 600
const ids = Array.from(
  { length: 12 },
  (_, index) => `src/file-${String(index).padStart(2, "0")}.ts`,
)
const placeholders: ReviewItem[] = ids.map((id) => ({
  id,
  type: "diff",
  fileDiff: placeholderDiff(id, 60),
  version: 0,
}))
const lines = (count: number, tag: string) =>
  Array.from({ length: count }, (_, index) => `export const ${tag}${index} = ${index}`).join("\n") +
  "\n"
/** A loaded file whose every line changed: much taller than its 60-row placeholder. */
const tallReady = (id: string, version: number): ReviewItem => ({
  id,
  type: "diff",
  fileDiff: toLineDiff(id, undefined, { base: lines(200, "before"), head: lines(200, "after") }),
  version,
})

// Stub layout on the scroll host only.
const scrollTops = new WeakMap<Element, number>()
const isHost = (element: Element) => element.getAttribute?.("role") === "region"
const rect = HTMLElement.prototype.getBoundingClientRect
HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  if (!isHost(this)) return rect.call(this)
  return {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 800,
    bottom: VIEWPORT,
    width: 800,
    height: VIEWPORT,
    toJSON() {},
  } as DOMRect
}
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return isHost(this) ? VIEWPORT : 0
  },
})
const scrollTopDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")
Object.defineProperty(Element.prototype, "scrollTop", {
  configurable: true,
  get(this: Element) {
    return isHost(this) ? (scrollTops.get(this) ?? 0) : (scrollTopDescriptor?.get?.call(this) ?? 0)
  },
  set(this: Element, value: number) {
    if (isHost(this)) scrollTops.set(this, value)
    else scrollTopDescriptor?.set?.call(this, value)
  },
})
Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
  const top = typeof options === "number" ? options : (options?.top ?? 0)
  ;(this as HTMLElement).scrollTop = top
  this.dispatchEvent(new Event("scroll"))
}

registerHostSyntaxTheme()

const frames = async (count = 4) => {
  for (let index = 0; index < count; index++)
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
}
const topPathOf = (handle: ReviewCodeViewHandle, rendered = handle.renderedIDs()) =>
  // Copied verbatim from panel.tsx topPathOf (not exported).
  rendered.find((id) => (handle.topOf(id) ?? -1) + 1 >= handle.scrollTop()) ?? rendered[0] ?? ""

async function run() {
  const root = document.createElement("div")
  document.body.append(root)
  let handle: ReviewCodeViewHandle | undefined
  render(
    () => (
      <ReviewCodeView
        label="Probe"
        items={placeholders}
        fallback={new Set()}
        mode="dark"
        mono="monospace"
        split={false}
        wrap={false}
        pool={undefined}
        header={(id) => (<div data-lz-review-header={id}>{id}</div>) as HTMLElement}
        onSelection={() => {}}
        onRendered={() => {}}
        ref={(value) => (handle = value)}
      />
    ),
    root,
  )
  if (!handle) throw new Error("no handle")
  const h = handle
  const pierre = () => window.__INSTANCE!
  for (let attempt = 0; attempt < 200 && h.renderedIDs().length === 0; attempt++) await frames(1)
  const home = async () => {
    h.scrollTo({ type: "position", position: 0 })
    await frames()
  }
  const result: Record<string, unknown> = {
    tops: Object.fromEntries(ids.map((id) => [id, h.topOf(id)])),
    renderedAtTop: h.renderedIDs(),
  }

  // J1: file-list jump alone.
  await home()
  h.scrollTo({ type: "item", id: ids[8]!, align: "start" })
  await frames()
  result.jumpAlone = { scrollTop: h.scrollTop(), target: h.topOf(ids[8]!) }

  // J2: jump, then a rendered file's load lands before the next frame (adapter updateItem).
  await home()
  h.scrollTo({ type: "item", id: ids[8]!, align: "start" })
  h.updateItem(tallReady(ids[0]!, 1))
  await frames()
  result.jumpThenRenderedUpdate = { scrollTop: h.scrollTop(), target: h.topOf(ids[8]!) }

  // J3: jump, then an offscreen file's load lands before the next frame.
  await home()
  h.scrollTo({ type: "item", id: ids[6]!, align: "start" })
  h.updateItem(tallReady(ids[11]!, 1))
  await frames()
  result.jumpThenOffscreenUpdate = { scrollTop: h.scrollTop(), target: h.topOf(ids[6]!) }

  // A1: reading mid-file; a file above (not mounted) grows through the adapter.
  const reading = ids[7]!
  h.scrollTo({ type: "position", position: h.topOf(reading)! + 300 })
  await frames()
  const before = { scrollTop: h.scrollTop(), offset: h.scrollTop() - h.topOf(reading)! }
  const mountedBefore = h.renderedIDs()
  result.readingPredicates = {
    readingFile: reading,
    topPathOf: topPathOf(h),
    captureReadingAnchorItem: captureReadingAnchor({
      renderedIDs: () => h.renderedIDs(),
      topOf: (id) => h.topOf(id),
      scrollTop: () => h.scrollTop(),
      selection: () => null,
      scrollTo: () => {},
      select: () => {},
    }).itemID,
  }
  h.updateItem(tallReady(ids[2]!, 1))
  await frames()
  result.adapterUpdateAbove = {
    mountedBefore,
    before,
    after: { scrollTop: h.scrollTop(), offset: h.scrollTop() - h.topOf(reading)! },
  }

  // A2: same geometry change through Pierre's own updateItem only (no adapter restore).
  h.scrollTo({ type: "position", position: h.topOf(reading)! + 300 })
  await frames()
  const before2 = { scrollTop: h.scrollTop(), offset: h.scrollTop() - h.topOf(reading)! }
  pierre().updateItem(tallReady(ids[3]!, 1))
  await frames()
  result.pierreOnlyUpdateAbove = {
    before: before2,
    after: { scrollTop: h.scrollTop(), offset: h.scrollTop() - h.topOf(reading)! },
  }
  return result
}

window.__PROBE_RESULT = run().catch((error: unknown) => ({
  error: error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
}))
