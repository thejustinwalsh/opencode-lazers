import type { SystemOneStudyRoute, ModelCatalogCost } from "./contract.ts"

export type NativeDecisionCatalogModel = {
  id: string
  providerID: string
  type?: string
  enabled?: boolean
  variants?: readonly { id: string }[]
  cost?: readonly ModelCatalogCost[]
}

export type GoRouteSelection = {
  routes: SystemOneStudyRoute[]
  unsupported: { providerID: string; modelID: string; reason: string }[]
}

export const LOCAL_D1_ROUTE: SystemOneStudyRoute = {
  kind: "local-d1",
  providerID: "local",
  modelID: "d1-omni-2b",
}

export function routeKey(route: SystemOneStudyRoute) {
  return `${route.providerID}/${route.modelID}${route.variant ? `#${route.variant}` : ""}`
}

function rejectRoute(
  unsupported: GoRouteSelection["unsupported"],
  model: NativeDecisionCatalogModel,
  reason: string,
) {
  unsupported.push({ providerID: model.providerID, modelID: model.id, reason })
}

function unsupportedModelReason(model: NativeDecisionCatalogModel) {
  if (model.type !== "decision") {
    return `catalog type is ${model.type ?? "unreported"}, not decision`
  }
  return model.enabled !== true ? "route is not enabled in the native catalog" : undefined
}

function addGoModelRoutes(
  model: NativeDecisionCatalogModel,
  routes: SystemOneStudyRoute[],
  unsupported: GoRouteSelection["unsupported"],
) {
  if (model.providerID !== "opencode-go") return
  const reason = unsupportedModelReason(model)
  if (reason) return rejectRoute(unsupported, model, reason)
  const variants = model.variants?.length ? model.variants : [undefined]
  for (const variant of variants) {
    routes.push({
      kind: "opencode-go",
      providerID: "opencode-go",
      modelID: model.id,
      ...(variant ? { variant: variant.id } : {}),
      ...(model.cost?.length ? { catalogCost: model.cost } : {}),
    })
  }
}

/** Select only explicitly enabled decision models from OpenCode's current native Go catalog. */
export function selectGoDecisionRoutes(
  models: readonly NativeDecisionCatalogModel[],
): GoRouteSelection {
  const routes: SystemOneStudyRoute[] = []
  const unsupported: GoRouteSelection["unsupported"] = []
  for (const model of models) addGoModelRoutes(model, routes, unsupported)
  routes.sort((left, right) => routeKey(left).localeCompare(routeKey(right)))
  const keys = new Set<string>()
  for (const route of routes) {
    const key = routeKey(route)
    if (keys.has(key)) throw new Error(`Duplicate native Go decision route ${key}`)
    keys.add(key)
  }
  return { routes, unsupported }
}
