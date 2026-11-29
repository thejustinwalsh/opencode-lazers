import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { featureEnabled } from "../../webgpu/features.ts"
import { LocalInference } from "../../webgpu/rpc.ts"
import { SystemOneRequest } from "../../webgpu/system-one.ts"
import type { SystemOneInput } from "../../webgpu/system-one.ts"
import type { ExternalGenerate } from "../../planning/decision/deciders.ts"
import { summarizeSystemOneStudy } from "./report.ts"
import { LOCAL_D1_ROUTE, selectGoDecisionRoutes } from "./routes.ts"
import { runSystemOneStudy } from "./replay.ts"
import type { NativeDecisionCatalogModel } from "./routes.ts"

function argumentValue(args: readonly string[], name: string) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function safeError(error: unknown) {
  const name = error instanceof Error ? error.name : "Error"
  const message = error instanceof Error ? error.message : String(error)
  return `${name}: ${message
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(api[_-]?key|token|secret)=\S+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s)]+/gi, "[url]")
    .slice(0, 500)}`
}

function formatPercent(value: number | null) {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`
}

function renderStudy(
  result: Awaited<ReturnType<typeof runSystemOneStudy>>,
  summary: ReturnType<typeof summarizeSystemOneStudy>,
) {
  return [
    `corpus ${result.corpus.id} r${result.corpus.revision} · ${result.corpus.cases} cases · sha256 ${result.corpus.sha256}`,
    `started ${result.startedAt} · repetitions ${result.repetitions} · native catalog ${result.routeSelection.source}`,
    ...summary.routes.map((entry) => {
      const route = entry.route
      const identity = `${route.providerID}/${route.modelID}${route.variant ? ` [variant=${route.variant}]` : ""}`
      const quality = entry.quality
      const pricing = entry.pricing
      return [
        `${identity}: ${entry.requests.answered}/${entry.requests.scheduled} answered; ${entry.requests.issued} requests issued; unsupported ${entry.requests.unsupported}, malformed ${entry.requests.malformed}, errors ${entry.requests.errors}`,
        `  oracle correctness ${quality.correct.count}/${quality.oracleCases} scheduled (${formatPercent(quality.correct.ofScheduled)}); useful ${quality.useful.count}/${quality.oracleCases} (${formatPercent(quality.useful.ofScheduled)})`,
        `  answer labels ${JSON.stringify(quality.answerLabelDistribution)}; mean typed distributions ${JSON.stringify(quality.meanProbabilitiesByQuestionType)}`,
        `  agreement with local D1 ${entry.agreementWithLocalD1.sameLabel}/${entry.agreementWithLocalD1.compared}; repeat stability ${entry.repeatLabelStability.same}/${entry.repeatLabelStability.compared}`,
        `  issued-request latency p50/p95 ${entry.latencyMs.issuedRequests.p50 ?? "n/a"}/${entry.latencyMs.issuedRequests.p95 ?? "n/a"} ms; input tokens ${entry.usage.input.tokens} observed in ${entry.usage.input.measuredCalls}/${entry.requests.issued}; output tokens ${entry.usage.output.tokens} observed in ${entry.usage.output.measuredCalls}/${entry.requests.issued}`,
        `  uncached catalog estimate ${pricing.knownUncachedSubtotalUSD ?? "n/a"} USD; exact market cost ${pricing.exactMarketCostUSD ?? "unknown"} (${pricing.exactCostLimit})`,
      ].join("\n")
    }),
    ...result.routeSelection.unsupported.map(
      (route) => `unsupported ${route.providerID}/${route.modelID}: ${route.reason}`,
    ),
    ...(result.routeSelection.catalogError
      ? [`native catalog error: ${result.routeSelection.catalogError}`]
      : []),
  ].join("\n")
}

function repetitionsFrom(args: readonly string[]) {
  const value = argumentValue(args, "--repetitions")
  if (args.includes("--repetitions") && value === undefined)
    throw new Error("--repetitions requires a positive integer")
  const repetitions = Number(value ?? "1")
  if (!Number.isInteger(repetitions) || repetitions < 1)
    throw new Error("--repetitions must be a positive integer")
  return repetitions
}

async function openCodeServices() {
  const endpoint = await Service.discover()
  if (!endpoint) return undefined
  const client = OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
  })
  return { client, localRpc: client.rpc(LocalInference) }
}

type OpenCodeServices = Awaited<ReturnType<typeof openCodeServices>>

async function routeSelection(services: OpenCodeServices) {
  const selection = {
    routes: [LOCAL_D1_ROUTE],
    unsupported: [] as { providerID: string; modelID: string; reason: string }[],
    catalogError: undefined as string | undefined,
  }
  if (!services) {
    selection.catalogError = "OpenCode Desktop service is unavailable"
    selection.unsupported.push({
      providerID: "opencode-go",
      modelID: "*",
      reason: "native model.list could not establish route support",
    })
    return selection
  }

  try {
    const catalog = await services.client.model.list({ types: ["decision"] })
    const go = selectGoDecisionRoutes(catalog.data as NativeDecisionCatalogModel[])
    selection.routes.push(...go.routes)
    selection.unsupported = go.unsupported
    if (!go.routes.length && !go.unsupported.length)
      selection.unsupported.push({
        providerID: "opencode-go",
        modelID: "*",
        reason: "no Go decision route was listed by the native catalog",
      })
  } catch (error) {
    selection.catalogError = safeError(error)
    selection.unsupported.push({
      providerID: "opencode-go",
      modelID: "*",
      reason: "native model.list could not establish route support",
    })
  }
  return selection
}

async function localAvailability(services: OpenCodeServices) {
  if (!services) return { attached: false, featureOn: true }
  try {
    const settings = await services.localRpc.settings({})
    return { attached: true, featureOn: featureEnabled(settings, "decisions") }
  } catch {
    return { attached: false, featureOn: true }
  }
}

function studyGenerate(services: OpenCodeServices): ExternalGenerate {
  if (!services)
    return async () => {
      throw new Error("OpenCode Desktop service is unavailable")
    }
  return async (input, signal) =>
    (await services.client.experimental.generate.decisions(input, { signal })) as never
}

function studySystemOne(
  services: OpenCodeServices,
): Parameters<typeof runSystemOneStudy>[0]["systemOne"] {
  if (!services) return async () => ({ error: "OpenCode Desktop service is unavailable" }) as never
  return async (input: SystemOneInput, signal: AbortSignal) =>
    (await services.localRpc.systemOne(SystemOneRequest.parse(input), { signal })) as never
}

/** Run only the committed public synthetic corpus; no recorded planning ask is read or sent. */
export async function runSystemOneStudyCommand(args: readonly string[]) {
  const repetitions = repetitionsFrom(args)
  const services = await openCodeServices()
  const selection = await routeSelection(services)
  const local = await localAvailability(services)
  const result = await runSystemOneStudy({
    generate: studyGenerate(services),
    systemOne: studySystemOne(services),
    routes: selection.routes,
    repetitions,
    unsupportedGoRoutes: selection.unsupported,
    localAttached: () => local.attached,
    localFeatureOn: () => local.featureOn,
  })
  if (selection.catalogError) result.routeSelection.catalogError = selection.catalogError
  const summary = summarizeSystemOneStudy(result)
  console.log(
    args.includes("--json")
      ? JSON.stringify({ study: result, summary }, null, 2)
      : renderStudy(result, summary),
  )
}
