import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { createLatest } from "@opencode/plugin/gui"
import type { CodeReviewHistory, CodeReviewReviewedPage } from "../../contract.ts"
import type { CodeReviewReviewedBaseline } from "../../contract.ts"
import type { ReviewTransport } from "../transport.ts"
import type { Revision } from "../model/request.ts"
import { loadKeysetPage } from "./keyset-page.ts"

type HistoryInput = {
  transport: ReviewTransport
  taskID: string
  refresh: number
}
type BaselineInput = HistoryInput

/** Read one server page at a time; the view only fetches another page on user request. */
export function createRetainedChoices(input: {
  transport: () => ReviewTransport | undefined
  taskID: () => string
  refresh: () => number
}) {
  const historyInput = createMemo<HistoryInput | undefined>(() => {
    const transport = input.transport()
    const taskID = input.taskID()
    return transport && taskID ? { transport, taskID, refresh: input.refresh() } : undefined
  })
  const historyRead = createLatest(historyInput, async (request, signal) => ({
    request,
    page: await request.transport.history(request.taskID, null, signal),
  }))
  const [historyExtra, setHistoryExtra] = createSignal<Revision[]>([])
  const [historyCursor, setHistoryCursor] = createSignal<
    CodeReviewHistory["nextCursor"] | undefined
  >(undefined)
  const [historyMoreLoading, setHistoryMoreLoading] = createSignal(false)
  const [historyMoreError, setHistoryMoreError] = createSignal<string>()
  let historyOwner: HistoryInput | undefined
  let historyMore: AbortController | undefined
  let historyPageOwner: HistoryInput | undefined
  createEffect(() => {
    const current = historyInput()
    if (current === historyOwner) return
    historyOwner = current
    historyMore?.abort()
    historyMore = undefined
    setHistoryExtra([])
    setHistoryCursor(undefined)
    setHistoryMoreLoading(false)
    setHistoryMoreError(undefined)
  })
  createEffect(() => {
    const current = historyInput()
    const latest = historyRead.latest
    if (current && latest?.request === current && historyPageOwner !== current) {
      historyPageOwner = current
      setHistoryCursor(latest.page.nextCursor)
    }
  })
  const historyPage = () => {
    const current = historyInput()
    const latest = historyRead.latest
    return current && latest?.request === current ? latest.page : undefined
  }
  const revisions = () => [
    ...(historyPage()?.revisions ?? []),
    ...(historyOwner === historyInput() ? historyExtra() : []),
  ]
  const loadMoreAttempts = () =>
    loadKeysetPage<HistoryInput, NonNullable<CodeReviewHistory["nextCursor"]>, Revision>({
      current: historyInput,
      cursor: () => historyCursor() ?? undefined,
      controller: () => historyMore,
      setController: (controller) => (historyMore = controller),
      isCurrent: (current) => historyInput() === current,
      async load(current, cursor, signal) {
        const page = await current.transport.history(current.taskID, cursor, signal)
        return { items: page.revisions, cursor: page.nextCursor }
      },
      append: (items) => setHistoryExtra((rows) => [...rows, ...items]),
      setCursor: (cursor) => {
        setHistoryCursor(cursor)
      },
      setLoading: setHistoryMoreLoading,
      setError: setHistoryMoreError,
    })

  const baselineInput = createMemo<BaselineInput | undefined>(() => {
    const transport = input.transport()
    const taskID = input.taskID()
    return transport && taskID ? { transport, taskID, refresh: input.refresh() } : undefined
  })
  const baselineRead = createLatest(baselineInput, async (request, signal) => ({
    request,
    page: await request.transport.reviewed(request.taskID, null, signal),
  }))
  const [baselineExtra, setBaselineExtra] = createSignal<CodeReviewReviewedPage["baselines"]>([])
  const [baselineCursor, setBaselineCursor] = createSignal<
    CodeReviewReviewedPage["nextCursor"] | undefined
  >(undefined)
  const [baselineMoreLoading, setBaselineMoreLoading] = createSignal(false)
  const [baselineMoreError, setBaselineMoreError] = createSignal<string>()
  let baselineOwner: BaselineInput | undefined
  let baselineMore: AbortController | undefined
  let baselinePageOwner: BaselineInput | undefined
  createEffect(() => {
    const current = baselineInput()
    if (current === baselineOwner) return
    baselineOwner = current
    baselineMore?.abort()
    baselineMore = undefined
    setBaselineExtra([])
    setBaselineCursor(undefined)
    setBaselineMoreLoading(false)
    setBaselineMoreError(undefined)
  })
  createEffect(() => {
    const current = baselineInput()
    const latest = baselineRead.latest
    if (current && latest?.request === current && baselinePageOwner !== current) {
      baselinePageOwner = current
      setBaselineCursor(latest.page.nextCursor)
    }
  })
  const baselinePage = () => {
    const current = baselineInput()
    const latest = baselineRead.latest
    return current && latest?.request === current ? latest.page : undefined
  }
  const baselines = () => [
    ...(baselinePage()?.baselines ?? []),
    ...(baselineOwner === baselineInput() ? baselineExtra() : []),
  ]
  const addBaseline = (baseline: CodeReviewReviewedBaseline, expectedTaskID: string) => {
    if (baseline.taskID !== expectedTaskID || baselineInput()?.taskID !== expectedTaskID) return
    if (baselines().some((entry) => entry.baselineID === baseline.baselineID)) return
    setBaselineExtra((rows) => [baseline, ...rows])
  }
  const loadMoreBaselines = () =>
    loadKeysetPage<
      BaselineInput,
      NonNullable<CodeReviewReviewedPage["nextCursor"]>,
      CodeReviewReviewedPage["baselines"][number]
    >({
      current: baselineInput,
      cursor: () => baselineCursor() ?? undefined,
      controller: () => baselineMore,
      setController: (controller) => (baselineMore = controller),
      isCurrent: (current) => baselineInput() === current,
      async load(current, cursor, signal) {
        const page = await current.transport.reviewed(current.taskID, cursor, signal)
        return { items: page.baselines, cursor: page.nextCursor }
      },
      append: (items) => setBaselineExtra((rows) => [...rows, ...items]),
      setCursor: (cursor) => {
        setBaselineCursor(cursor)
      },
      setLoading: setBaselineMoreLoading,
      setError: setBaselineMoreError,
    })

  onCleanup(() => {
    historyMore?.abort()
    baselineMore?.abort()
  })

  return {
    history: historyRead,
    historyPage,
    revisions,
    historyHasMore: () => Boolean(historyCursor()),
    historyMoreLoading,
    historyMoreError,
    loadMoreAttempts,
    reviewed: baselineRead,
    baselinePage,
    baselines,
    addBaseline,
    baselinesHasMore: () => Boolean(baselineCursor()),
    baselineMoreLoading,
    baselineMoreError,
    loadMoreBaselines,
  }
}
