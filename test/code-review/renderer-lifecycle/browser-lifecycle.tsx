import { batch, createSignal, onCleanup } from "solid-js"
import { render } from "solid-js/web"
import type { WorkerPoolManager } from "@pierre/diffs/worker"
import { ReviewCodeView } from "../../../src/code-review/ui/renderer/code-view.tsx"
import type {
  ReviewCodeViewHandle,
  ReviewItem,
} from "../../../src/code-review/ui/renderer/code-view.tsx"
import { toLineDiff } from "../../../src/code-review/ui/renderer/structural.ts"
import {
  HOST_SYNTAX_THEME,
  registerHostSyntaxTheme,
} from "../../../src/code-review/ui/renderer/theme.ts"

declare global {
  interface Window {
    __REVIEW_ITEMS: ReviewItem[]
    __REVIEW_READY_ITEMS: ReviewItem[]
    __REVIEW_PATHS: string[]
    __RENDERER_ERRORS: string[]
    __RENDERER_RESULT: Promise<RendererLifecycleResult>
  }
}

type RendererLifecycleResult = {
  activeRootsAfterClose: number
  activeRootsAfterReopenClose: number
  displayedIDs: string[]
  disposalsAfterRemove: boolean
  emptyAfterClose: boolean
  errors: string[]
  initialClick: string | undefined
  selectionID: string | undefined
  togetherClick: string | undefined
  updatedClick: string | undefined
}

type RenderedItem = {
  id: string
  element: HTMLElement
  instance: { headerElement?: HTMLElement }
}
type InspectableCodeView = { getRenderedItems(): RenderedItem[] }

function assertHeaderControl(header: HTMLElement, id: string) {
  const control = header.querySelector<HTMLButtonElement>("button")
  if (!header.isConnected || !control?.isConnected)
    throw new Error(`Detached header control for ${id}`)
  if (control.type !== "button" || !control.getAttribute("aria-label"))
    throw new Error(`Inaccessible header control for ${id}`)
}

function assertHeaderOwnership(item: RenderedItem, ids: readonly string[]) {
  const headers = item.element.querySelectorAll<HTMLElement>("[data-lz-review-header]")
  const header = headers[0]
  if (headers.length !== 1 || header?.dataset.lzReviewHeader !== item.id)
    throw new Error(`Header ownership mismatch for ${item.id}`)
  if (!liveHeaders.has(header)) throw new Error(`Mounted a disposed header root for ${item.id}`)
  assertHeaderControl(header, item.id)
  if (
    item.instance.headerElement &&
    item.instance.headerElement.parentNode !== item.element.shadowRoot
  )
    throw new Error(`Pierre cached a detached header for ${item.id}`)
  if (!ids.includes(item.id)) throw new Error(`Rendered a file outside the comparison: ${item.id}`)
}

const reportedErrors = window.__RENDERER_ERRORS
const disposals: string[] = []
const clicks: string[] = []
const liveHeaders = new Set<HTMLElement>()
const paths = window.__REVIEW_PATHS
const initialItems = window.__REVIEW_ITEMS
const readyItems = window.__REVIEW_READY_ITEMS
let activeRoots = 0
registerHostSyntaxTheme()

const failedPool = {
  getStats: () => ({
    managerState: "initialized",
    workersFailed: true,
    totalWorkers: 0,
    busyWorkers: 0,
    queuedTasks: 0,
    activeTasks: 0,
    themeSubscribers: 0,
    fileCacheSize: 0,
    diffCacheSize: 0,
  }),
  isWorkingPool: () => false,
  isInitialized: () => true,
  getFileResultCache: () => undefined,
  getDiffResultCache: () => undefined,
  getFileRenderOptions: () => ({ theme: HOST_SYNTAX_THEME }),
  getDiffRenderOptions: () => ({ theme: HOST_SYNTAX_THEME }),
  getPreferredHighlighter: () => "shiki-js",
  subscribeToThemeChanges: () => () => {},
  unsubscribeToThemeChanges: () => {},
  cleanUpTasks: () => {},
} as unknown as WorkerPoolManager
const replacementPool = { ...failedPool } as WorkerPoolManager

function inspectableView() {
  return (window as unknown as { __INSTANCE?: InspectableCodeView }).__INSTANCE
}

function assertHeaders(ids: readonly string[]) {
  const rendered = inspectableView()?.getRenderedItems() ?? []
  if (!rendered.length) throw new Error("Pierre rendered no items")
  for (const item of rendered) assertHeaderOwnership(item, ids)
}

function assertTheme(id: string, mode: "light" | "dark") {
  const item = inspectableView()
    ?.getRenderedItems()
    .find((rendered) => rendered.id === id)
  const styles =
    item?.element.shadowRoot?.querySelector("style[data-unsafe-css]")?.textContent ?? ""
  const expected = mode === "light" ? "clamp(0, l, 0.56)" : "clamp(0.72, l, 1)"
  if (!styles.includes(expected)) throw new Error(`Missing ${mode} contrast rules for ${id}`)
}

async function settle() {
  await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
  window.dispatchEvent(new Event("resize"))
}

async function untilRendered(id: string, handle: ReviewCodeViewHandle) {
  handle.scrollTo({ type: "item", id, behavior: "instant" })
  for (let attempt = 0; attempt < 500; attempt++) {
    if (handle.renderedIDs().includes(id)) return
    await settle()
  }
  throw new Error(
    `Pierre did not render ${id}; mounted=${handle.renderedIDs().join(",")}; errors=${reportedErrors.join("; ")}`,
  )
}

async function hydrateFiles(handle: ReviewCodeViewHandle, ids: string[]) {
  const displayedIDs = new Set<string>()
  let maxMountedItems = 0
  for (const id of ids) {
    await untilRendered(id, handle)
    assertHeaders(ids)
    displayedIDs.add(id)
    maxMountedItems = Math.max(maxMountedItems, handle.renderedIDs().length)
    const ready = readyItems.find((item) => item.id === id)
    if (!ready) throw new Error(`Missing registered result for ${id}`)
    handle.updateItem(ready)
    await settle()
    assertHeaders(ids)
  }
  if (displayedIDs.size !== 31) throw new Error(`Only displayed ${displayedIDs.size} files`)
  if (maxMountedItems >= ids.length)
    throw new Error(`Expected virtualized rendering, mounted all ${maxMountedItems} items`)
  return { displayedIDs: [...displayedIDs], maxMountedItems }
}

async function clickHeader(handle: ReviewCodeViewHandle, id: string) {
  await untilRendered(id, handle)
  const item = inspectableView()
    ?.getRenderedItems()
    .find((rendered) => rendered.id === id)
  const control = item?.element.querySelector<HTMLButtonElement>("button")
  if (!control) throw new Error(`Missing header control for ${id}`)
  control.click()
  return clicks.at(-1)
}

async function selectReadingAnchor(handle: ReviewCodeViewHandle, id: string) {
  await untilRendered(id, handle)
  handle.scrollTo({ type: "item", id, align: "start", behavior: "instant" })
  await settle()
  await settle()
  handle.select({ id, range: { start: 1, end: 1, side: "additions" } })
}

async function redrawOptions(
  handle: ReviewCodeViewHandle,
  ids: string[],
  anchorID: string,
  setMode: (mode: "light" | "dark") => unknown,
  setSplit: (split: boolean) => unknown,
  setWrap: (wrap: boolean) => unknown,
) {
  const options = [
    { mode: "light" as const, split: false, wrap: false },
    { mode: "dark" as const, split: true, wrap: false },
    { mode: "light" as const, split: true, wrap: true },
    { mode: "dark" as const, split: false, wrap: true },
    { mode: "dark" as const, split: false, wrap: false },
  ]
  for (const option of options) {
    setMode(option.mode)
    setSplit(option.split)
    setWrap(option.wrap)
    await settle()
    await settle()
    assertHeaders(ids)
    assertTheme(anchorID, option.mode)
    if (!handle.renderedIDs().includes(anchorID))
      throw new Error(`Option redraw lost reading anchor ${anchorID}`)
    if (handle.selection()?.id !== anchorID)
      throw new Error(`Option redraw lost selection for ${anchorID}`)
  }
}

async function changeComparison(
  handle: ReviewCodeViewHandle,
  ids: string[],
  setComparisonKey: (key: string) => unknown,
  replaceItems: (items: readonly ReviewItem[]) => void,
) {
  setComparisonKey("attempt-b")
  const changedItems = readyItems.map((item, index) => ({
    ...item,
    fileDiff: toLineDiff(item.id, undefined, {
      base: `export const comparison = ${index}\n`,
      head: `export const comparison = ${index + 1}\n`,
    }),
    version: (item.version ?? 0) + 10,
  }))
  replaceItems(changedItems)
  await settle()
  await untilRendered(ids[0]!, handle)
  assertHeaders(ids)
  const header = inspectableView()
    ?.getRenderedItems()
    .find((item) => item.id === ids[0])
    ?.element.querySelector<HTMLElement>("[data-lz-review-header]")
  const owner = header?.dataset.comparison
  header?.querySelector("button")?.click()
  return { changedItems, owner, updatedClick: clicks.at(-1) }
}

async function changeComparisonTogether(
  handle: ReviewCodeViewHandle,
  ids: string[],
  setComparisonKey: (key: string) => unknown,
  replaceItems: (items: readonly ReviewItem[]) => void,
) {
  const changedItems = readyItems.map((item, index) => ({
    ...item,
    fileDiff: toLineDiff(item.id, undefined, {
      base: `export const together = ${index}\n`,
      head: `export const together = ${index + 1}\n`,
    }),
    version: (item.version ?? 0) + 20,
  }))
  // Items first: the list effect redraws before the owner effect sees the new key.
  batch(() => {
    replaceItems(changedItems)
    setComparisonKey("attempt-c")
  })
  await settle()
  await untilRendered(ids[0]!, handle)
  assertHeaders(ids)
  const header = inspectableView()
    ?.getRenderedItems()
    .find((item) => item.id === ids[0])
    ?.element.querySelector<HTMLElement>("[data-lz-review-header]")
  header?.querySelector("button")?.click()
  return { changedItems, togetherClick: clicks.at(-1) }
}

async function updateAndRemove(
  handle: ReviewCodeViewHandle,
  ids: string[],
  changedItems: readonly ReviewItem[],
  replaceItems: (items: readonly ReviewItem[]) => void,
) {
  const first = changedItems[0]!
  const updated = {
    ...first,
    fileDiff: toLineDiff(ids[0]!, undefined, {
      base: "export const updated = 1\n",
      head: "export const updated = 2\n",
    }),
    version: (first.version ?? 0) + 1,
  }
  handle.updateItem(updated)
  await settle()
  await untilRendered(ids[0]!, handle)
  assertHeaders(ids)

  const removedID = ids[1]!
  replaceItems(changedItems.filter((item) => item.id !== removedID))
  await settle()
  const disposalsAfterRemove = disposals.includes(`attempt-b:${removedID}`)
  replaceItems(changedItems)
  await settle()
  await untilRendered(removedID, handle)
  assertHeaders(ids)
  return disposalsAfterRemove
}

async function replacePools(
  handle: ReviewCodeViewHandle,
  ids: string[],
  setPool: (pool: WorkerPoolManager | undefined) => unknown,
) {
  setPool(failedPool)
  await settle()
  await untilRendered(ids[0]!, handle)
  assertHeaders(ids)
  setPool(replacementPool)
  await settle()
  await untilRendered(ids[0]!, handle)
  assertHeaders(ids)
  return handle.selection()?.id
}

function run() {
  const root = document.createElement("div")
  document.body.append(root)
  const [items, setItems] = createSignal<readonly ReviewItem[]>(initialItems)
  const [mode, setMode] = createSignal<"light" | "dark">("dark")
  const [split, setSplit] = createSignal(false)
  const [wrap, setWrap] = createSignal(false)
  const [pool, setPool] = createSignal<WorkerPoolManager | undefined>()
  const [comparisonKey, setComparisonKey] = createSignal("attempt-a")
  let handle: ReviewCodeViewHandle | undefined
  const header = (id: string) => {
    const owner = comparisonKey()
    activeRoots++
    onCleanup(() => {
      activeRoots--
      disposals.push(`${owner}:${id}`)
    })
    const element = (
      <div data-lz-review-header={id} data-comparison={owner}>
        <button
          type="button"
          aria-label={`Open ${id}`}
          onClick={() => clicks.push(`${owner}:${id}`)}
        >
          {owner}:{id.split("/").at(-1)}
        </button>
      </div>
    ) as HTMLElement
    liveHeaders.add(element)
    onCleanup(() => liveHeaders.delete(element))
    return element
  }
  const close = render(
    () => (
      <ReviewCodeView
        class="retained-review-scroller"
        label="Retained review"
        items={items()}
        headerKey={comparisonKey()}
        fallback={new Set()}
        mode={mode()}
        mono="monospace"
        split={split()}
        wrap={wrap()}
        pool={pool()}
        header={header}
        onSelection={() => {}}
        onRendered={() => {}}
        ref={(value) => (handle = value)}
      />
    ),
    root,
  )
  if (!handle) throw new Error("Review adapter did not expose its handle")
  const host = root.querySelector<HTMLElement>(".retained-review-scroller")
  if (!host) throw new Error("Review adapter did not mount its scroll host")
  host.style.height = "600px"

  return (async () => {
    const { displayedIDs, maxMountedItems } = await hydrateFiles(handle!, paths)
    const initialClick = await clickHeader(handle!, paths[0]!)
    const anchorID = paths[10]!
    await selectReadingAnchor(handle!, anchorID)
    await redrawOptions(handle!, paths, anchorID, setMode, setSplit, setWrap)
    const { changedItems, owner, updatedClick } = await changeComparison(
      handle!,
      paths,
      setComparisonKey,
      (next) => setItems(next),
    )
    const disposalsAfterRemove = await updateAndRemove(handle!, paths, changedItems, (next) =>
      setItems(next),
    )
    const together = await changeComparisonTogether(handle!, paths, setComparisonKey, (next) =>
      setItems(next),
    )
    handle!.select({
      id: paths[0]!,
      range: { start: 1, end: 1, side: "additions" },
    })
    const selectionID = await replacePools(handle!, paths, setPool)
    close()
    const emptyAfterClose = root.childElementCount === 0
    const activeRootsAfterClose = activeRoots
    const reopen = render(
      () => (
        <ReviewCodeView
          label="Retained review reopened"
          items={together.changedItems}
          headerKey={comparisonKey()}
          fallback={new Set()}
          mode="dark"
          mono="monospace"
          split={false}
          wrap={false}
          pool={undefined}
          header={header}
          onSelection={() => {}}
          onRendered={() => {}}
          ref={(value) => (handle = value)}
        />
      ),
      root,
    )
    const reopenHost = root.querySelector<HTMLElement>("[role=region]")!
    reopenHost.style.height = "600px"
    await untilRendered(paths[0]!, handle!)
    assertHeaders(paths)
    reopen()
    await settle()
    const activeRootsAfterReopenClose = activeRoots
    return {
      activeRootsAfterClose,
      activeRootsAfterReopenClose,
      displayedIDs: [...displayedIDs],
      disposalsAfterRemove,
      emptyAfterClose,
      errors: reportedErrors,
      initialClick,
      maxMountedItems,
      selectionID,
      togetherClick: together.togetherClick,
      updatedClick: owner === "attempt-b" ? updatedClick : `stale:${owner}:${updatedClick}`,
    }
  })()
}

window.__RENDERER_RESULT = run()
