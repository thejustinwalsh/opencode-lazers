const state = require("./models-state")
const leases = new Map()
function setDemo(value) {
  state.demo = value || { rows: {}, settings: { personas: [], agents: [] } }
}
function fixture() {
  return state.demo || { rows: {}, settings: { personas: [], agents: [] } }
}
function read(request, onChange) {
  const value = fixture()
  const rows = value.rows?.[request.source] || []
  let lease = leases.get(request.source)
  if (!lease) {
    lease = { request, rows, onChange }
    leases.set(request.source, lease)
  } else {
    lease.rows = rows
    if (onChange) lease.onChange = onChange
  }
  lease.onChange?.(rows, request.source, request)
  return Promise.resolve(rows)
}
function close(request) {
  leases.delete(request.source)
}
async function rpc(_service, method, input) {
  const demo = fixture()
  if (method === "settings")
    return { ok: true, json: { output: demo.settings || { personas: [], agents: [] } } }
  if (method === "refreshSources") return { ok: true, json: { output: { sources: [] } } }
  if (method === "configure") {
    const settings = demo.settings || { personas: [], agents: [] }
    const item = settings.personas?.find((p) => p.persona === input.persona)
    const scope = input.target?.scope || "project"
    const route = input.route || null
    if (item) {
      const revision = item.layers?.[scope]?.revision || 0
      const mapping = {
        schemaVersion: 1,
        target:
          scope === "shared" ? { scope } : { scope, projectDirectory: "/workspace/lazers-demo" },
        persona: item.persona,
        revision: revision + 1,
        route,
        updatedAt: Date.now(),
      }
      item.layers = item.layers || {}
      item.layers[scope] = mapping
      item.resolution = route
        ? {
            schemaVersion: 1,
            status: "assigned",
            persona: item.persona,
            personaLabel: item.personaLabel,
            route,
            provenance: { target: mapping.target, revision: mapping.revision },
          }
        : {
            schemaVersion: 1,
            status: "unassigned",
            persona: item.persona,
            personaLabel: item.personaLabel,
            route: null,
            provenance: null,
          }
      return { ok: true, json: { output: { status: "updated", mapping } } }
    }
    return { ok: true, json: { output: { status: "updated", mapping: null } } }
  }
  return { ok: true, json: { output: {} } }
}
module.exports = {
  setDemo,
  getDemo: fixture,
  rpc,
  createRadarStreamManager() {
    return {
      read,
      info(request) {
        const lease = leases.get(request.source)
        return lease && { rows: lease.rows, before: 0, after: 0, loaded: true }
      },
      close,
      closeAll() {
        leases.clear()
      },
      closeWhere() {},
      slide: (request, onChange) => read(request, onChange),
      seek: (request, onChange) => read(request, onChange),
      dispose() {
        leases.clear()
      },
    }
  },
}
