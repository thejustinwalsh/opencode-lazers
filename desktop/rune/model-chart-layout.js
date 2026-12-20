// @ts-nocheck
// Generated from src/models/chart-layout.ts.
const CHART_FONT = 11.5
const MARK_RADIUS = 4.5
const LABEL_GAP = 3
const SMALL_SAMPLE_TERMINAL_TASKS = 3
function paretoFrontier(items, objectives) {
  const values = items.map((item) => objectives.map((objective) => objective(item)))
  return items.filter((_, index) => {
    const mine = values[index]
    return !values.some((other, otherIndex) => {
      if (otherIndex === index) return false
      let strictly = false
      for (let objective = 0; objective < mine.length; objective++) {
        const a = other[objective]
        const b = mine[objective]
        if (a === null || a === undefined || b === null || b === undefined) continue
        if (a > b) return false
        if (a < b) strictly = true
      }
      return strictly
    })
  })
}
const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value))
function niceAxis(maxValue, intervals) {
  const target = Math.max(1, Math.floor(intervals))
  if (!(maxValue > 0) || !Number.isFinite(maxValue)) return { max: target, interval: 1 }
  const round = (value) => Number(value.toPrecision(10))
  const fit = (count) => {
    const raw = maxValue / count
    const base = 10 ** Math.floor(Math.log10(raw))
    const step = [1, 2, 5, 10].map((unit) => unit * base).find((unit) => unit >= raw * 0.999999)
    const interval = round(step)
    return { max: round(Math.ceil(maxValue / interval - 0.000000001) * interval), interval }
  }
  return [fit(target), fit(target + 1), fit(target + 2)].reduce((best, next) =>
    next.max < best.max ? next : best,
  )
}
const LOG_RATIO = 50
const RANK_LOG_RATIO = 200
function buildScale(options) {
  const positive = options.values.filter((value) => Number.isFinite(value) && value > 0)
  const max = Math.max(0, ...options.values.filter((value) => Number.isFinite(value)))
  const min = positive.length ? Math.min(...positive) : 0
  if (
    options.scale === "auto-log" &&
    positive.length > 1 &&
    max / min > (options.logRatio ?? LOG_RATIO)
  ) {
    const low = 10 ** Math.floor(Math.log10(min))
    const target = max * (1 + options.headroom)
    const all = []
    for (
      let exponent = Math.log10(low);
      all.at(-1) === undefined || all.at(-1) < target;
      exponent++
    )
      all.push(10 ** exponent, Number((3 * 10 ** exponent).toPrecision(10)))
    const covered = all.slice(0, all.findIndex((value) => value >= target) + 1)
    const values =
      covered.length > 7
        ? covered.filter(
            (value) =>
              Math.log10(value) % 1 < 0.000000001 || Math.log10(value) % 1 > 1 - 0.000000001,
          )
        : covered
    const high = values.at(-1) >= target ? values.at(-1) : 10 ** Math.ceil(Math.log10(target))
    if (values.at(-1) < target) values.push(high)
    const at = (value) =>
      (Math.log10(Math.max(value, low)) - Math.log10(low)) / (Math.log10(high) - Math.log10(low))
    return {
      kind: "log",
      min: low,
      max: high,
      at,
      ticks: values.map((value) => ({ value, position: at(value), label: options.format(value) })),
    }
  }
  const axis = niceAxis(max * (1 + options.headroom), options.intervals)
  const ticks = []
  for (let value = 0; value <= axis.max + axis.interval * 0.000001; value += axis.interval) {
    const rounded = Number(value.toPrecision(10))
    ticks.push({ value: rounded, position: rounded / axis.max, label: options.format(rounded) })
  }
  return {
    kind: "linear",
    min: 0,
    max: axis.max,
    at: (value) => value / axis.max,
    ticks,
  }
}
function formatAxisMoney(value) {
  if (Number.isInteger(value)) return `$${value}`
  if (Math.abs(value) < 0.001) return `$${Number(value.toPrecision(3))}`
  return `$${Math.round(value * 100) / 100 === value ? value.toFixed(2) : value.toFixed(3)}`
}
function formatAxisTokens(value) {
  const units = ["", "K", "M", "B", "T"]
  let index = 0
  let amount = value
  while (index < units.length - 1 && Math.abs(amount) >= 999.95) {
    amount /= 1000
    index++
  }
  return `${Number(amount.toFixed(1))}${units[index]}`
}
const CLUSTER_PX = 10
function chartHeight(width) {
  return Math.round(clamp(width * 0.48, 220, 360))
}
function placeLabels(items, box, fontSize = CHART_FONT) {
  const overlaps = (a, b, pad) =>
    a.left < b.right + pad &&
    a.right > b.left - pad &&
    a.top < b.bottom + pad &&
    a.bottom > b.top - pad
  const marks = items.map((item) => ({
    id: item.id,
    left: item.cx - MARK_RADIUS + 0.5,
    right: item.cx + MARK_RADIUS - 0.5,
    top: item.cy - MARK_RADIUS + 0.5,
    bottom: item.cy + MARK_RADIUS - 0.5,
  }))
  const order = {
    right: ["right", "left", "top", "bottom"],
    left: ["left", "right", "top", "bottom"],
    top: ["top", "right", "left", "bottom"],
    bottom: ["bottom", "right", "left", "top"],
  }
  const kept = []
  const placed = new Map()
  for (const item of items.toSorted((a, b) => a.priority - b.priority)) {
    const width = item.text.length * fontSize * 0.54
    const height = fontSize * 1.1
    const rectOn = (side) => {
      const gap = MARK_RADIUS + LABEL_GAP
      const left =
        side === "right"
          ? item.cx + gap
          : side === "left"
            ? item.cx - gap - width
            : item.cx - width / 2
      const top =
        side === "top"
          ? item.cy - gap - 4 - height
          : side === "bottom"
            ? item.cy + gap
            : item.cy - height / 2
      return {
        side,
        rect: { left, right: left + width, top, bottom: top + height },
        label: {
          side,
          anchor: side === "right" ? "start" : side === "left" ? "end" : "middle",
          x: side === "right" ? left : side === "left" ? left + width : item.cx,
          y: top + height * 0.82,
        },
      }
    }
    const inside = (rect) =>
      rect.left >= box.left &&
      rect.right <= box.right &&
      rect.top >= box.top &&
      rect.bottom <= box.bottom
    const candidates = order[item.preferred].map(rectOn)
    const choice =
      candidates.find(
        ({ rect }) =>
          inside(rect) &&
          !kept.some((other) => overlaps(rect, other, 2)) &&
          !marks.some((mark) => mark.id !== item.id && overlaps(rect, mark, 0)),
      ) ??
      (item.priority === 0
        ? (candidates.find(
            ({ rect }) => inside(rect) && !kept.some((other) => overlaps(rect, other, 2)),
          ) ?? candidates[0])
        : undefined)
    if (!choice) continue
    kept.push(choice.rect)
    placed.set(item.id, choice.label)
  }
  return placed
}
function layoutChart(input) {
  const { width } = input
  const height = chartHeight(width)
  const ends = (point, axis) => [
    axis === "x" ? point.x : point.y,
    ...(point.range?.axis === axis ? [point.range.low, point.range.high] : []),
    ...(axis === "x" && point.observed ? [point.observed.low, point.observed.high] : []),
  ]
  const yScale = buildScale({
    values: input.points.flatMap((point) => ends(point, "y")),
    scale: "linear",
    intervals: height < 260 ? 3 : 4,
    format: input.formatY,
    headroom: 0.08,
  })
  const widest = Math.max(...yScale.ticks.map((tick) => tick.label.length))
  const plot = {
    left: Math.max(46, Math.ceil(widest * 6.9 + 28)),
    top: 14,
    right: width - 14,
    bottom: height - 42,
  }
  const xScale = buildScale({
    values: input.points.flatMap((point) => ends(point, "x")),
    scale: input.xScale,
    ...(input.xLogRatio === undefined ? {} : { logRatio: input.xLogRatio }),
    intervals: width < 420 ? 3 : 4,
    format: input.formatX,
    headroom: 0.06,
  })
  const plotWidth = plot.right - plot.left
  const plotHeight = plot.bottom - plot.top
  const px = (value) => plot.left + xScale.at(value) * plotWidth
  const py = (value) => plot.bottom - yScale.at(value) * plotHeight
  const base = input.points.map((point) => {
    const cx = px(point.x)
    const cy = py(point.y)
    const range = point.range
    const observed = point.observed
    return {
      ...point,
      cx,
      cy,
      ...(range
        ? {
            whisker:
              range.axis === "x"
                ? { x1: px(range.low), y1: cy, x2: px(range.high), y2: cy }
                : { x1: cx, y1: py(range.low), x2: cx, y2: py(range.high) },
          }
        : {}),
      ...(observed
        ? {
            ring: {
              cx: px(observed.value),
              cy,
              ...(observed.low === observed.high
                ? {}
                : { whisker: { x1: px(observed.low), y1: cy, x2: px(observed.high), y2: cy } }),
            },
          }
        : {}),
    }
  })
  const placed = placeLabels(
    base.map((point) => ({
      id: point.id,
      cx: point.cx,
      cy: point.cy,
      text: point.label,
      preferred:
        point.id === input.selectedID
          ? "top"
          : point.cx > plot.left + plotWidth * 0.68
            ? "left"
            : "right",
      priority: point.id === input.selectedID ? 0 : point.frontier ? 1 : 2,
    })),
    plot,
  )
  const points = base.map((point) => ({ ...point, place: placed.get(point.id) }))
  const line = points
    .filter((point) => point.frontier)
    .toSorted((a, b) => a.x - b.x || a.y - b.y || (a.id < b.id ? -1 : 1))
  const frontierPath =
    line.length > 1
      ? line
          .map(
            (point, index) => `${index ? "L" : "M"}${point.cx.toFixed(1)} ${point.cy.toFixed(1)}`,
          )
          .join("")
      : ""
  return {
    width,
    height,
    plot,
    xScale,
    yScale,
    points,
    frontierPath,
    clusters: clusterPoints(points),
  }
}
function clusterPoints(points) {
  const parent = new Map(points.map((point) => [point.id, point.id]))
  const find = (id) => {
    const next = parent.get(id)
    return next === id ? id : find(next)
  }
  for (const [index, a] of points.entries())
    for (const b of points.slice(index + 1))
      if (Math.hypot(a.cx - b.cx, a.cy - b.cy) <= CLUSTER_PX) parent.set(find(a.id), find(b.id))
  const groups = new Map()
  for (const point of points)
    groups.set(find(point.id), [...(groups.get(find(point.id)) ?? []), point.id])
  return [...groups.values()].filter((group) => group.length > 1)
}
function fanOut(members, radius = 16) {
  const centre = {
    x: members.reduce((sum, member) => sum + member.cx, 0) / members.length,
    y: members.reduce((sum, member) => sum + member.cy, 0) / members.length,
  }
  return new Map(
    members.map((member, index) => {
      const angle = -Math.PI / 2 + (index / members.length) * Math.PI * 2
      return [
        member.id,
        { cx: centre.x + Math.cos(angle) * radius, cy: centre.y + Math.sin(angle) * radius },
      ]
    }),
  )
}
function nextPointID(points, currentID, key) {
  const order = points.toSorted((a, b) => a.cx - b.cx || b.cy - a.cy)
  if (!order.length) return
  const index = order.findIndex((point) => point.id === currentID)
  if (key === "Home") return order[0].id
  if (key === "End") return order.at(-1).id
  if (key === "ArrowRight" || key === "ArrowDown")
    return order[index < 0 ? 0 : Math.min(order.length - 1, index + 1)].id
  if (key === "ArrowLeft" || key === "ArrowUp") return order[Math.max(0, index - 1)].id
  return
}
const RANK_ROW_HEIGHT = 22
const RANK_VISIBLE_ROWS = 12
function truncateText(value, characters) {
  const chars = Array.from(value)
  return chars.length <= characters
    ? value
    : `${chars.slice(0, Math.max(1, characters - 1)).join("")}…`
}
function layoutRanking(input) {
  const { width } = input
  const labelWidth = Math.round(clamp(width * 0.38, 110, 190))
  const scoreChars = Math.max(
    0,
    ...input.rows.map((row) => (row.score == null ? 0 : `score ${row.score}`.length)),
  )
  const scoreWidth = input.showScore
    ? Math.ceil(Math.max(scoreChars, 8) * CHART_FONT * 0.6) + 10
    : 0
  const plotLeft = labelWidth + 8
  const plotRight = width - 12 - scoreWidth
  const xScale = buildScale({
    values: input.rows.flatMap((row) => [
      row.value,
      ...(row.observed ? [row.observed.low, row.observed.high] : []),
    ]),
    scale: "auto-log",
    logRatio: RANK_LOG_RATIO,
    intervals: width < 420 ? 3 : 4,
    format: formatAxisMoney,
    headroom: 0.18,
  })
  const characters = Math.floor(labelWidth / (CHART_FONT * 0.54))
  return {
    width,
    height: input.rows.length * RANK_ROW_HEIGHT,
    labelWidth,
    plotLeft,
    plotRight,
    scoreWidth,
    xScale,
    rows: input.rows.map((row, index) => {
      const at = (value) => plotLeft + xScale.at(value) * (plotRight - plotLeft)
      const cx = at(row.value)
      const valueText = input.formatValue(row.value)
      return {
        ...row,
        cy: index * RANK_ROW_HEIGHT + RANK_ROW_HEIGHT / 2,
        cx,
        text: truncateText(row.label, characters),
        valueText,
        valueInside: cx + 10 + valueText.length * CHART_FONT * 0.56 > plotRight + scoreWidth + 8,
        ...(row.observed
          ? {
              ring: {
                cx: at(row.observed.value),
                low: at(row.observed.low),
                high: at(row.observed.high),
              },
            }
          : {}),
      }
    }),
  }
}

module.exports = {
  SMALL_SAMPLE_TERMINAL_TASKS,
  paretoFrontier,
  niceAxis,
  LOG_RATIO,
  RANK_LOG_RATIO,
  buildScale,
  formatAxisMoney,
  formatAxisTokens,
  chartHeight,
  placeLabels,
  layoutChart,
  clusterPoints,
  fanOut,
  nextPointID,
  RANK_ROW_HEIGHT,
  RANK_VISIBLE_ROWS,
  truncateText,
  layoutRanking,
}
