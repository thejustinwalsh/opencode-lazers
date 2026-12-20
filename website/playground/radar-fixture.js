const leases = new Map()
let demo = { rows: {} }
function rowsFor(request) {
  const filter = request.filter ?? {}
  const rows =
    request.source === "radar.group"
      ? (demo.groups?.[filter.group] ?? demo.rows?.[request.source] ?? [])
      : (demo.rows?.[request.source] ?? [])
  return rows
    .filter(
      (row) =>
        !filter.sessionID ||
        row.session_id === filter.sessionID ||
        row.sessionID === filter.sessionID,
    )
    .filter(
      (row) => !filter.sessionIDs || filter.sessionIDs.includes(row.session_id || row.sessionID),
    )
    .filter(
      (row) =>
        !filter.attemptID ||
        row.attempt_id === filter.attemptID ||
        row.attemptID === filter.attemptID,
    )
}
function info(request) {
  const l = leases.get(request)
  return l && { rows: l.rows, before: 0, after: 0, loaded: true, error: undefined }
}
function read(request, onChange) {
  let l = leases.get(request)
  if (!l) {
    l = { request, rows: rowsFor(request), onChange }
    leases.set(request, l)
  } else {
    l.rows = rowsFor(request)
    if (onChange) l.onChange = onChange
  }
  l.onChange?.(l.rows, request.source, request)
  return Promise.resolve(l.rows)
}
function close(request) {
  leases.delete(request)
}
function move(request) {
  return read(request, leases.get(request)?.onChange)
}
module.exports = {
  now: () => demo.now || Date.now(),
  setRadarDemo(value) {
    demo = value
    const active = [...leases.values()]
    for (const lease of active) lease.rows = rowsFor(lease.request)
    for (const lease of active) lease.onChange?.(lease.rows, lease.request.source, lease.request)
  },
  createRadarStreamManager() {
    return {
      read,
      info,
      close,
      closeAll() {
        leases.clear()
      },
      closeWhere() {},
      slide: move,
      seek: move,
      dispose() {
        leases.clear()
      },
    }
  },
}
