import { DashboardModelsPanel, setupModelsPanel } from "../../../src/models/comparison-panel.tsx"
import { createDashboardContext } from "../../../src/dashboard/context.ts"
import type { OpenCodeClient } from "@opencode/client/promise"
import { createSignal, onCleanup } from "solid-js"
import { render } from "solid-js/web"
import { createUi } from "../../../website/demo/src/ui.tsx"
import type { ModelsContext } from "../../../src/models/panel-shared.ts"
import type { OperatorTarget } from "../../../src/projects/operator-contract.ts"
import { modelsInitialPreference, type ModelsPreference } from "../../../src/models/panel-shared.ts"
import { Projects } from "../../../src/projects/contract.ts"
import { Models } from "../../../src/models/contract.ts"
import { Streams } from "../../../src/streams/contract.ts"
import { frameSize, writeFrame, type Columns } from "../../../src/streams/frame.ts"
import {
  MODELS_SOURCES,
  modelAssignmentColumns,
  modelBenchmarkColumns,
  modelCandidateColumns,
  modelCandidateDetail,
  modelCatalogColumns,
  modelContributorColumns,
  modelPointColumns,
  modelPricePolicyColumns,
  modelViewColumns,
  modelViewDetail,
} from "../../../src/streams/sources/models-ref.ts"
import type { ModelComparisonOutput } from "../../../src/models/comparison-schema.ts"
import type { ModelSettingsOutput } from "../../../src/models/contract.ts"
import type { ModelDecisionOverview } from "../../../src/models/decision-contract.ts"
import type { ModelPriceSourcePolicy } from "../../../src/models/price-source-settings.ts"
import { ModelDecisionReferenceEstimateSchema } from "../../../src/models/reference-estimate.ts"
import { mountPanel } from "../../../website/demo/src/host.tsx"
import type { PanelAdapter } from "../../../website/demo/src/adapter.ts"
import { PROJECT, reads, rpc } from "../../../website/demo/src/panels/models-answers.ts"
import type { ModelsData } from "../../../website/demo/src/panels/models-answers.ts"
import story from "../../../website/demo/stories/models.ts"

export { PROJECT, story }

/** The selection a decision view is named by (`ModelViewFilter.view`). */
export type ViewSelection = {
  filters: { persona: string | null; taskKind: string | null }
  basis?: string | null
  taskID?: string | null
}
export type OpenRecord = {
  stream: string
  source: string
  filter: Record<string, unknown>
  window: number
  target?: OperatorTarget
}
type Handlers = Record<string, (input: never) => unknown>

const sourceColumns: Record<string, Columns> = {
  [MODELS_SOURCES.view]: { ...modelViewColumns, ...modelViewDetail },
  [MODELS_SOURCES.points]: modelPointColumns,
  [MODELS_SOURCES.catalog]: modelCatalogColumns,
  [MODELS_SOURCES.benchmark]: modelBenchmarkColumns,
  [MODELS_SOURCES.contributors]: modelContributorColumns,
  [MODELS_SOURCES.assignments]: modelAssignmentColumns,
  [MODELS_SOURCES.pricePolicy]: modelPricePolicyColumns,
  [MODELS_SOURCES.candidates]: { ...modelCandidateColumns, ...modelCandidateDetail },
}
const viewBacked = new Set<string>([
  MODELS_SOURCES.view,
  MODELS_SOURCES.points,
  MODELS_SOURCES.catalog,
  MODELS_SOURCES.benchmark,
  MODELS_SOURCES.contributors,
])

/**
 * What a view the service has created but not yet built is stored as: the view row says
 * `backfilling`, no rows exist, the detail columns are empty. Frames are written with the real codec.
 */
function backfillingFrame(source: string, seq: number) {
  const columns = sourceColumns[source]!
  const rows =
    source === MODELS_SOURCES.view
      ? [
          Object.keys(columns).map((name) =>
            name === "id"
              ? 1
              : name === "state"
                ? "backfilling"
                : ["entry_count", "point_count", "benchmark_count"].includes(name)
                  ? 0
                  : null,
          ),
        ]
      : []
  const bytes = new Uint8Array(frameSize(columns, rows))
  writeFrame(
    bytes.buffer,
    0,
    columns,
    { revision: seq, count: rows.length, before: 0, after: 0 },
    rows,
  )
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return { seq, data: btoa(binary) }
}

/**
 * The overview the service stores holds an OpenRouter reference estimate for each plotted
 * configuration (the demo's mock overview has none): the catalog's observed facts and the
 * projected ranking's token profile come from them.
 */
/**
 * Every point's reference estimate, exact at the point's own value; a model in `partial` gets a
 * partial one instead, a priced subtotal range of 0.8 to 1.5 times that value (total unknown).
 */
function withReferences(
  overview: ModelDecisionOverview,
  partial: readonly string[] = [],
): ModelDecisionOverview {
  const category = (tokens: number) => ({
    tokens,
    status: "observed" as const,
    rateCoverage: "complete" as const,
  })
  return {
    ...overview,
    graph: {
      ...overview.graph,
      referenceEstimates: overview.graph.points.map((point) => {
        const [, route = "", variant = "none"] =
          /^configuration:(.*)::(.*)$/.exec(point.configurationID) ?? []
        const [providerID = "", ...rest] = route.split("/")
        const tokens = point.tokensPerAcceptedTask
        const value = point.currentMarketUSDPerAcceptedTask
        const accepted = point.acceptedTaskCount
        const amounts = partial.some((model) => route.endsWith(`/${model}`))
          ? {
              status: "partial",
              numeratorUSD: null,
              valueUSDPerAcceptedTask: null,
              knownSubtotalRangeUSD: {
                minimum: value * 0.8 * accepted,
                maximum: value * 1.5 * accepted,
              },
              knownSubtotalRangeUSDPerAcceptedTask: { minimum: value * 0.8, maximum: value * 1.5 },
            }
          : {}
        return {
          configurationID: point.configurationID,
          label: point.label,
          tokensPerAcceptedTask: tokens,
          estimate: ModelDecisionReferenceEstimateSchema.parse({
            status: "exact",
            basis: "openrouter-published-model-reference-cost-per-accepted-task",
            route: {
              providerID,
              modelID: rest.join("/"),
              variant: variant === "none" ? null : variant,
            },
            acceptedTaskCount: point.acceptedTaskCount,
            numeratorUSD: point.currentMarketUSDPerAcceptedTask * point.acceptedTaskCount,
            numeratorRangeUSD: null,
            valueUSDPerAcceptedTask: point.currentMarketUSDPerAcceptedTask,
            rangeUSDPerAcceptedTask: null,
            knownSubtotalUSD: null,
            knownSubtotalRangeUSD: null,
            knownSubtotalUSDPerAcceptedTask: null,
            knownSubtotalRangeUSDPerAcceptedTask: null,
            ...amounts,
            identityStatus: "exact",
            provenance: {
              source: "openrouter-models",
              policyRevision: 0,
              availability: "available",
              access: "configured",
              snapshotID: "33333333-3333-4333-8333-333333333333",
              generation: 337,
              retrievedAt: "2026-11-19T17:21:30.333Z",
              sourceURL: "https://openrouter.ai/api/v1/models",
              recordID: route,
              recordIndex: 0,
              freshness: "current",
            },
            coverage: {
              categories: {
                uncachedInput: category(tokens * 0.15),
                output: category(tokens * 0.05),
                reasoning: category(0),
                cacheRead: category(tokens * 0.8),
                cacheWrite: category(0),
              },
              retries: {
                status: "complete",
                attemptCount: point.acceptedTaskCount,
                failedAttemptCount: 0,
                retryAttemptCount: 0,
                attemptsWithCompleteUsage: point.acceptedTaskCount,
                failedAttemptsWithCompleteUsage: 0,
                retryAttemptsWithCompleteUsage: 0,
              },
              attribution: {
                status: "complete",
                relatedTaskCount: point.acceptedTaskCount,
                unknownRouteTaskCount: 0,
                relatedSessionCount: point.acceptedTaskCount,
                matchedRouteSessionCount: point.acceptedTaskCount,
                includedSessionCount: point.acceptedTaskCount,
                otherRouteSessionCount: 0,
                mixedRouteSessionCount: 0,
                unknownRouteSessionCount: 0,
                sharedSessionCount: 0,
                unattributedSessionCount: 0,
              },
            },
            reasons: [],
          }),
        }
      }),
    },
  }
}

/**
 * The Models panel over the demo's streams (real frames from the real view builder), with a
 * service the test steers: `hold` answers matching view selections as backfilling until `release`.
 */
export function harness(
  root: HTMLElement,
  options: {
    /** Changes the candidates the comparison answers. */
    comparison?: (output: ModelComparisonOutput) => ModelComparisonOutput
    /** Changes what the host says about each agent. */
    settings?: (output: ModelSettingsOutput) => ModelSettingsOutput
    /** Starts with views answered as backfilling when this matches the selection. */
    hold?: (view: ViewSelection) => boolean
    data?: ModelsData
    /** Hooks `lazers.models` `refreshSources`: throw to fail the call, return nothing for the demo's answer. */
    refreshSources?: (input: Record<string, unknown>) => unknown
    /** The policy row served through `models.price-policy`. */
    pricePolicy?: () => ModelPriceSourcePolicy
    /** What `configurePriceSources` returns in a conflict/error regression case. */
    configurePriceSources?: (input: Record<string, unknown>) => unknown
    /** Delays or fails the acknowledgment after the mapping has committed and notified streams. */
    mappingAcknowledgment?: (result: unknown) => unknown
    /** What the panel's store held when it opened (a returning user's choices). */
    preferences?: Partial<ModelsPreference>
    /** Models whose reference estimate is partial: a priced subtotal range, total unknown. */
    partial?: string[]
    /** Answers the opens of these sources only after `answer()`: a slow stream. */
    lateSources?: string[]
    dashboard?: boolean
    sharedAssignmentsOnly?: boolean
    canConfigure?: boolean
  } = {},
) {
  let data = options.data ?? story.initial
  let holding = options.hold ?? null
  const opens: OpenRecord[] = []
  const calls: { method: string; input: Record<string, unknown> }[] = []
  /** Every `lazers.models` read of the sources and their order, in call order. */
  const sourceCalls: { method: string; input: Record<string, unknown> }[] = []
  /** What the panel handed its trajectory opener. */
  const trajectories: { session: unknown; target: Record<string, unknown> }[] = []
  const agentSettings: { sessionID: string; agentID: string; instructions: string }[] = []
  const known = new Map<string, OpenRecord>()
  let emit: ((type: string, data: unknown) => void) | undefined
  let heldFrames = 0
  const late = new Set(options.lateSources ?? [])
  const lateAnswers: (() => void)[] = []

  const table = rpc(() => data, {
    overview: (output) => withReferences(output, options.partial),
    ...(options.comparison ? { comparison: options.comparison } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.pricePolicy ? { pricePolicy: options.pricePolicy } : {}),
    ...(options.configurePriceSources
      ? { configurePriceSources: options.configurePriceSources }
      : {}),
  })
  let supplement = "Existing project instructions"
  let revision = 1
  const instructionView = (agentID: string) => ({
    projectKey: "models-fixture",
    agentID,
    revision,
    packagedBase: null,
    nativeSystem: null,
    nativeProvenance: { kind: "none", description: "No native instructions" },
    supplement,
    effectiveInstructions: supplement,
  })
  table[Projects.id] = {
    setupStatus: () => ({ ok: true, key: "models-fixture", code: "MOD" }),
    agentInstructions: ({ agentID }: { agentID: string }) => ({
      ok: true,
      view: instructionView(agentID),
    }),
    setAgentInstructions: (input: (typeof agentSettings)[number]) => {
      agentSettings.push(input)
      supplement = input.instructions
      revision++
      return { ok: true, view: instructionView(input.agentID) }
    },
  } as never
  const inner = table[Streams.id] as unknown as Record<
    string,
    (input: never) => { seq: number; data: string }
  >
  const masked = (stream: string, reply: { seq: number; data: string }) => {
    const open = known.get(stream)
    const view = open?.filter.view as ViewSelection | undefined
    if (!open || !view || !holding || !viewBacked.has(open.source) || !holding(view)) return reply
    heldFrames++
    return backfillingFrame(open.source, reply.seq)
  }
  const open = (input: OpenRecord & { stream: string }) => {
    const record = {
      stream: input.stream,
      source: input.source,
      filter: structuredClone(input.filter),
      window: input.window,
      target: input.target,
    }
    known.set(input.stream, record)
    opens.push(record)
    const reply = () => masked(input.stream, inner.open!(input as never))
    if (!late.has(input.source)) return reply()
    return new Promise((resolve) => lateAnswers.push(() => resolve(reply())))
  }
  const operator = { kind: "project" as const, key: "models-fixture", directory: PROJECT.canonical }
  const streams: Handlers = {
    ...inner,
    open: open as never,
    openOperator: open as never,
    operatorScope: (() => ({
      target: operator,
      directories: [PROJECT.canonical],
      coverage: {
        projects: [
          { key: operator.key, checkouts: [{ directory: PROJECT.canonical, loaded: true }] },
        ],
      },
    })) as never,
    slide: ((input: { stream: string }) =>
      masked(input.stream, inner.slide!(input as never))) as never,
    seek: ((input: { stream: string }) =>
      masked(input.stream, inner.seek!(input as never))) as never,
    read: ((input: { stream: string }) =>
      masked(input.stream, inner.read!(input as never))) as never,
    close: ((input: { stream: string }) => {
      known.delete(input.stream)
      return inner.close!(input as never)
    }) as never,
  }
  const modelsMethods = table[Models.id] as Handlers
  table[Streams.id] = streams as never
  table[Models.id] = {
    ...modelsMethods,
    refreshSources: ((input: Record<string, unknown>) => {
      sourceCalls.push({ method: "refreshSources", input: structuredClone(input) })
      // A hook that answers nothing leaves the demo's answer; it may throw to fail the call.
      const custom = options.refreshSources?.(input)
      return custom !== undefined ? custom : modelsMethods.refreshSources!(input as never)
    }) as never,
    priceSources: ((input: Record<string, unknown>) => {
      sourceCalls.push({ method: "priceSources", input: structuredClone(input) })
      return modelsMethods.priceSources!(input as never)
    }) as never,
    configure: ((input: Record<string, unknown>) => {
      calls.push({ method: "configure", input: structuredClone(input) })
      const result = modelsMethods.configure!(input as never)
      // The revision feed: every open stream re-reads after a write.
      queueMicrotask(pushChanged)
      return options.mappingAcknowledgment ? options.mappingAcknowledgment(result) : result
    }) as never,
    configurePriceSources: ((input: Record<string, unknown>) => {
      calls.push({ method: "configurePriceSources", input: structuredClone(input) })
      const result = modelsMethods.configurePriceSources!(input as never)
      queueMicrotask(pushChanged)
      return result
    }) as never,
  }
  const pushChanged = () => {
    for (const stream of known.keys())
      emit?.("rpc.lazers.streams.changed", { stream, seq: Number.MAX_SAFE_INTEGER })
  }

  const adapter: PanelAdapter<ModelsData> = {
    panelID: "models",
    tabTitle: "Models",
    project: PROJECT,
    setup: (ctx, host) =>
      setupModelsPanel(ctx as never, (session, target) => {
        trajectories.push({ session, target: structuredClone(target) as never })
        host.openPanel("trajectory")
      }),
    rpc: () => table,
    changed: (_data, send) => {
      emit = send
      pushChanged()
    },
    reads,
    stores: {
      modelsView: {
        projects: {
          [PROJECT.canonical]: { ...modelsInitialPreference, ...options.preferences },
        },
      },
    },
  }
  const [active, setActive] = createSignal(true)
  const [ownerRevision, setOwnerRevision] = createSignal(0)
  const mounted = options.dashboard
    ? {
        dispose: render(() => {
          const controller = new AbortController()
          onCleanup(() => controller.abort())
          const client = {
            rpc: (contract: { id: string }) =>
              Object.fromEntries(
                Object.entries(table[contract.id]!).map(([method, fn]) => [
                  method,
                  async (input: never) => fn(input),
                ]),
              ),
          } as unknown as OpenCodeClient
          const [prefs, setPrefs] = createSignal({
            ...modelsInitialPreference,
            ...options.preferences,
          })
          const dashboard = createDashboardContext({
            client: () => client,
            signal: controller.signal,
            preferences: {} as never,
          })
          const ctx = { ui: createUi(), layout: {}, dialogs: {} } as unknown as Pick<
            ModelsContext,
            "ui" | "layout" | "dialogs"
          >
          return (
            <DashboardModelsPanel
              ctx={ctx}
              dashboard={dashboard}
              client={() => client}
              active={active}
              connected={() => true}
              target={() => ({ kind: "all" })}
              canConfigure={() => options.canConfigure ?? true}
              sharedAssignmentsOnly={options.sharedAssignmentsOnly}
              settingsOwner={() => {
                ownerRevision()
                return { operator: { ...operator }, projectID: PROJECT.id }
              }}
              prefs={prefs}
              save={(patch) => setPrefs((previous) => ({ ...previous, ...patch }))}
              openTrajectory={(target) =>
                trajectories.push({ session: null, target: structuredClone(target) })
              }
            />
          )
        }, root),
        changed: () => {},
      }
    : mountPanel(adapter, root, () => data)
  // The host hands its event emitter over on the first change; prime it before any stream opens.
  mounted.changed(data)
  return {
    opens,
    calls,
    sourceCalls,
    trajectories,
    agentSettings,
    setActive,
    reloadOwner: () => setOwnerRevision((revision) => revision + 1),
    openCount: () => known.size,
    /** How many frames were answered as backfilling. */
    heldFrames: () => heldFrames,
    /** The newest open of a source whose filter matches. */
    lastOpen(source: string, match: (open: OpenRecord) => boolean = () => true) {
      return opens.findLast((open) => open.source === source && match(open))
    },
    /** From now on, answer the views `matches` selects as backfilling. */
    hold(matches: (view: ViewSelection) => boolean) {
      holding = matches
    },
    /** Answer the slow sources' opens now, and every later open at once. */
    answer() {
      late.clear()
      for (const resolve of lateAnswers.splice(0)) resolve()
    },
    /** Every held view is built: re-read what was open. */
    release(next?: ModelsData) {
      holding = null
      if (next) data = next
      pushChanged()
    },
    dispose: mounted.dispose,
  }
}
