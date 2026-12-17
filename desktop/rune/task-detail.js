// @ts-check

const ui = require("@opencode/ui")
const controls = require("./tasks-controls")

/** @typedef {import("../../src/tasks/contract").TaskDetail} TaskDetail */
/** @typedef {Extract<TaskDetail, {status: "found"}>} FoundTask */
/** @typedef {{toggleInspector: () => void, toggleSection: (section: string) => void, openSession: (id: string) => void, clock: (at: number) => string, openTrajectory: () => void, moreActions: () => void, openPullRequest: (url: string) => void, start: () => void}} Actions */

const label = Object.freeze(/** @type {const} */ ({ size: 12, color: "text-weak", wrap: true }))
const body = Object.freeze(/** @type {const} */ ({ size: 13, wrap: true, shrink: true }))
const title = Object.freeze(
  /** @type {const} */ ({ ...body, size: controls.metrics.title, weight: "semibold" }),
)
const row = Object.freeze(
  /** @type {const} */ ({ w: "full", minW: 0, gap: 8, align: "center", wrap: true }),
)
const detailGroup = Object.freeze(
  /** @type {const} */ ({ w: "full", minW: 0, gap: controls.metrics.sectionGap }),
)

/** @param {string} value */
function humanize(value) {
  return value.replace(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase())
}

/** @param {string} state @returns {import("@opencode/ui").Color} */
function tone(state) {
  if (["incorporated", "merged", "passed", "succeeded"].includes(state)) return "status-success"
  if (["failed", "exhausted", "cancelled", "closed"].includes(state)) return "status-danger"
  if (["blocked", "reconcile"].includes(state)) return "status-warning"
  return "text-weak"
}

/** @param {string} key @param {string} heading @param {(UiNode | null)[]} children */
function section(key, heading, children) {
  return ui.col({ ...detailGroup, key }, [
    ui.text(heading, { ...label, size: controls.metrics.sectionLabel, weight: "regular" }),
    ...(children ?? []),
  ])
}

/** @param {FoundTask} detail @param {Actions} actions */
function delivery(detail, actions) {
  const target = detail.execution?.handoff?.target
  const receipt = target?.delivery
  const pr = target?.pullRequest
  const url = receipt?.pullRequestURL ?? pr?.url
  if (!url && !target?.publication) return null
  const number = receipt?.pullRequestNumber ?? pr?.number
  const state = receipt?.state ?? target?.publication?.state
  const status =
    state === "merged"
      ? "Merged on GitHub"
      : state === "closed"
        ? "Closed on GitHub"
        : url
          ? "Published on GitHub"
          : "Preparing pull request"
  return section("delivery", "GitHub delivery", [
    ui.text(status, { ...body, color: tone(state ?? "") }),
    receipt?.reason || target?.publication?.reason
      ? ui.text(receipt?.reason || target?.publication?.reason || "", label)
      : null,
    url
      ? ui.button({
          text: number ? "Open PR #" + number : "Open pull request",
          variant: "outline",
          onPress: () => actions.openPullRequest(url),
        })
      : null,
  ])
}

/** @param {FoundTask} detail @param {Actions} actions */
function sessions(detail, actions) {
  const binding = detail.execution?.handoff?.binding
  const architect =
    detail.architectSessionID ?? binding?.architectSessionID ?? detail.task.provenance.sessionID
  const worker = binding?.sessionID || detail.execution?.handoff?.lastFailure?.sessionID
  return section("sessions", "Sessions", [
    ui.row(row, [
      ui.button({
        text: "Open Architect session",
        variant: "ghost",
        onPress: () => actions.openSession(architect),
      }),
      worker && worker !== architect
        ? ui.button({
            text: "Open " + humanize(binding?.role || "worker") + " session",
            variant: "ghost",
            onPress: () => actions.openSession(worker),
          })
        : null,
    ]),
  ])
}

/** @param {FoundTask} detail */
function checks(detail) {
  const evidence = detail.execution?.handoff?.checkEvidence ?? []
  const declared = detail.task.proposal.verification ?? []
  if (!declared.length && !evidence.length) return null
  return section("checks", "Verification", [
    ...declared.map((check) => {
      const run = evidence.find((item) => item.checkID === check.id)
      return ui.col({ key: "declared:" + check.id, w: "full", minW: 0, gap: 4 }, [
        ui.row(row, [
          ui.text(check.id, { ...body, weight: "semibold", grow: 1 }),
          ui.text(run ? humanize(run.outcome) : "Not run", {
            ...label,
            color: tone(run?.outcome ?? ""),
          }),
        ]),
        ui.text(check.command, { ...label, mono: true, shrink: true }),
      ])
    }),
    ...evidence
      .filter((item) => !declared.some((check) => check.id === item.checkID))
      .map((item) =>
        ui.text((item.checkID ?? item.id) + " · " + humanize(item.outcome), {
          ...label,
          key: "extra:" + item.id,
        }),
      ),
  ])
}

/** @param {FoundTask} detail */
function attempts(detail) {
  if (!detail.attempts?.length) return null
  return section(
    "attempts",
    "Attempts",
    detail.attempts.map((attempt) => {
      const model = attempt.model
      const stats = [
        model ? model.providerID + "/" + model.id : "",
        attempt.tokenCount !== null ? attempt.tokenCount.toLocaleString() + " tokens" : "",
        attempt.toolCount.toLocaleString() + " tool calls",
        attempt.summary?.files ? attempt.summary.files + " files changed" : "",
      ].filter(Boolean)
      return ui.col({ key: attempt.id, gap: 4, minW: 0 }, [
        ui.row(row, [
          ui.text("Attempt " + attempt.number, { ...body, grow: 1 }),
          ui.text(humanize(attempt.state), { ...label, color: tone(attempt.state) }),
        ]),
        ui.text(stats.join(" · "), label),
        attempt.artifact
          ? ui.text("Commit " + attempt.artifact.slice(0, 8), { ...label, mono: true })
          : null,
      ])
    }),
  )
}

/** @param {NonNullable<FoundTask["nativeLane"]>} lane @param {number} width @param {Actions} actions */
function activityLane(lane, width, actions) {
  const trackWidth = Math.max(80, width - 32)
  return ui.col({ key: "task-activity", w: "full", minW: 0, gap: 5 }, [
    ui.row(row, [
      ui.text("Activity", {
        ...label,
        size: controls.metrics.sectionLabel,
        weight: "regular",
        grow: 1,
      }),
      ui.button({
        text: "Open in Trajectory",
        key: "activity-trajectory",
        variant: "ghost",
        size: "small",
        onPress: actions.openTrajectory,
      }),
    ]),
    ui.row(
      {
        key: "activity-lane",
        label: lane.count + " tool calls of the latest attempt",
        w: "full",
        h: controls.metrics.laneHeight,
        fill: "surface-1",
        gap: 0,
        align: "center",
      },
      lane.segments.map((segment, index) => {
        const part = (segment.width * trackWidth) / 100
        if (segment.kind === "idle")
          return ui.col(
            {
              key: "idle:" + index,
              w: part,
              h: 22,
              center: true,
              radius: 3,
              fill: "surface-1",
              help: segment.label,
            },
            [ui.text(segment.label, { ...label, size: 9, noWrap: true })],
          )
        return ui.col({ key: "active:" + index, w: part, h: 22 }, [
          ...segment.marks.map((mark, i) => {
            const start = actions.clock(lane.originAt + mark.fromMs)
            const end = actions.clock(lane.originAt + mark.toMs)
            const tip =
              (mark.count === 1 ? "Call" : mark.count + " calls") +
              " · " +
              (start === end ? start : start + " – " + end) +
              (mark.failed ? " · Failed" : "")
            return ui.col(
              {
                key: "call:" + i,
                pin: { left: Math.min(Math.max(0, part - 4), (mark.left * part) / 100), top: 4 },
                w: 5,
                h: 14,
                center: true,
                focusable: true,
                label: tip,
                help: tip,
              },
              [
                ui.col({
                  w: controls.metrics.tickWidth,
                  h: mark.failed ? 16 : controls.metrics.tickHeight,
                  radius: 1,
                  fill: mark.failed ? "status-danger" : "text-interactive",
                }),
              ],
            )
          }),
        ])
      }),
    ),
  ])
}

/** @param {{detail?: TaskDetail, loading: boolean, error: string, pending: boolean, open: boolean, expandedSections: Set<string>, width: number}} state @param {Actions} actions */
function renderTaskDetail(state, actions) {
  const detail = state.detail
  const task = detail?.status === "found" ? detail : null
  const workflow = task?.execution?.state ?? task?.recordedState ?? "submitted"
  const status =
    workflow === "submitted"
      ? "Proposed"
      : workflow === "incorporated"
        ? "Integrated"
        : humanize(workflow)
  /** @type {Record<string, import("@opencode/ui").Color>} */
  const progressColors = {
    interactive: "text-interactive",
    warning: "status-warning",
    critical: "status-danger",
    success: "status-success",
    neutral: "text-base",
  }
  const progressColor = progressColors[task?.nativeProgressTone ?? "neutral"]
  const acceptedResult = task?.execution?.handoff?.acceptedResult?.result
  const proposal = task?.task.proposal
  const sections = {
    Scope: proposal
      ? [
          ...proposal.writeScope,
          ...(proposal.createScope ?? []),
          ...(proposal.protectedScope ?? []),
        ].map((path) =>
          ui.text(typeof path === "string" ? path : path.path, { ...label, mono: true }),
        )
      : [],
    Checks: task && proposal?.verification.length ? [checks(task)] : [],
    Guidance: proposal
      ? [...proposal.constraints, ...proposal.exclusions, ...proposal.assumptions].map((line) =>
          ui.text(line, body),
        )
      : [],
    History: task
      ? [
          ...(task.activity?.slice(0, 25).map((event) => ui.text(humanize(event.event), label)) ??
            []),
          attempts(task),
        ]
      : [],
    Identifiers: task
      ? [
          ui.text(task.task.id, { ...label, mono: true }),
          task.execution ? ui.text(task.execution.planID, { ...label, mono: true }) : null,
          sessions(task, actions),
          acceptedResult?.summary ? ui.text(acceptedResult.summary, body) : null,
        ]
      : [],
  }
  return ui.col(
    {
      key: "task-detail",
      w: "full",
      h: state.open ? "full" : controls.metrics.inspectorBar,
      minW: 0,
      minH: 0,
      gap: 0,
    },
    [
      ui.divider(),
      ui.row(
        {
          ...row,
          wrap: false,
          h: controls.metrics.inspectorBar - 1,
          px: 8,
          gap: 6,
          fill: "bg-base",
        },
        [
          ui.iconButton({
            key: "task-inspector-toggle",
            label: state.open ? "Collapse details" : "Expand details",
            help: state.open ? "Collapse details" : "Expand details",
            icon: state.open ? "chevron-down" : "chevron-up",
            variant: "ghost",
            size: "small",
            onPress: actions.toggleInspector,
          }),
          task ? ui.text(task.reference, { ...label, mono: true }) : null,
          task ? ui.text(status, { ...label, color: tone(workflow) }) : null,
          ui.text(task?.task.proposal.objective ?? "Select a task", {
            ...label,
            grow: 1,
            shrink: true,
            noWrap: true,
            color: "text-base",
          }),
          task?.availableActions?.includes("start")
            ? ui.button({
                key: "start-task",
                text: state.pending ? "Starting…" : "Start task",
                variant: "primary",
                size: "small",
                disabled: state.pending,
                onPress: actions.start,
              })
            : null,
          task
            ? state.width >= 440
              ? ui.button({
                  key: "task-open-trajectory",
                  text: "Open in Trajectory",
                  variant: "ghost",
                  size: "small",
                  onPress: actions.openTrajectory,
                })
              : ui.iconButton({
                  key: "task-open-trajectory",
                  icon: "arrow-up-right",
                  label: "Open in Trajectory",
                  help: "Open in Trajectory",
                  size: "small",
                  onPress: actions.openTrajectory,
                })
            : null,
          task
            ? ui.iconButton({
                key: "task-more-actions",
                label: "More task actions",
                icon: "more-horizontal",
                variant: "ghost",
                size: "small",
                menuTrigger: true,
                onPress: actions.moreActions,
              })
            : null,
        ],
      ),
      state.open
        ? ui.col(
            {
              key: "detail-scroll",
              w: "full",
              grow: 1,
              minH: 0,
              scrollY: true,
              gap: controls.metrics.detailGap,
              px: 16,
              py: 16,
            },
            [
              state.error ? ui.text(state.error, { ...body, color: "status-danger" }) : null,
              state.loading && !task ? ui.loader({}) : null,
              detail && !task ? ui.text("Task details are unavailable.", label) : null,
              task
                ? ui.col({ w: "full", minW: 0, gap: 8 }, [
                    ui.text(task.task.proposal.objective, title),
                    task.execution?.reason ? ui.text(task.execution.reason, label) : null,
                  ])
                : null,
              task
                ? section("progress", "Progress", [
                    ui.row(
                      { ...row, gap: controls.metrics.progressGap, wrap: false },
                      controls.progress.map((step, index) =>
                        ui.col(
                          {
                            key: step,
                            w: 0,
                            minW: 0,
                            grow: 1,
                            gap: controls.metrics.progressStepGap,
                          },
                          [
                            ui.col({
                              h: controls.metrics.progressThickness,
                              w: "full",
                              fill:
                                index === task.nativeProgress
                                  ? progressColor
                                  : index < (task.nativeProgress ?? 0)
                                    ? "text-base"
                                    : "border-base",
                            }),
                            ui.text(step, {
                              ...label,
                              size: controls.metrics.sectionLabel,
                              color:
                                index === task.nativeProgress
                                  ? progressColor
                                  : index < (task.nativeProgress ?? 0)
                                    ? "text-base"
                                    : "text-weak",
                            }),
                          ],
                        ),
                      ),
                    ),
                  ])
                : null,
              task ? delivery(task, actions) : null,
              task?.nativeStats?.some((stat) => stat.value)
                ? ui.col({ key: "stats", w: "full", minW: 0 }, [
                    ui.divider(),
                    ui.row(
                      { ...row, wrap: false, gap: controls.metrics.statGap, py: 10 },
                      task.nativeStats
                        .filter((stat) => stat.value)
                        .slice(0, 4)
                        .map((stat) =>
                          ui.col({ key: stat.label, gap: 2, w: 0, minW: 0, grow: 1 }, [
                            ui.text(stat.label, {
                              ...label,
                              size: controls.metrics.statLabel,
                              noWrap: true,
                            }),
                            ui.text(stat.value ?? "", {
                              size: controls.metrics.statValue,
                              mono: true,
                              noWrap: true,
                            }),
                          ]),
                        ),
                    ),
                    ui.divider(),
                  ])
                : null,
              task?.nativeLane ? activityLane(task.nativeLane, state.width, actions) : null,
              task?.task.proposal.acceptance.length
                ? section(
                    "acceptance",
                    "Done when",
                    task.task.proposal.acceptance.map((item, index) => {
                      const key = "criterion:" + item.id
                      const expanded = state.expandedSections.has(key)
                      return ui.col({ key, w: "full", minW: 0, gap: 4 }, [
                        ui.row({ w: "full", minW: 0, gap: 8, align: "center" }, [
                          ui.col({ w: 14, h: 14, radius: 3, outline: "border-base" }),
                          ui.button({
                            label:
                              (task.nativeCriteria?.[index] ?? item.id) +
                              (expanded ? ": hide full text" : ": show full text"),
                            text: task.nativeCriteria?.[index] ?? item.assertion,
                            icon: expanded ? "chevron-down" : "chevron-right",
                            variant: "ghost",
                            size: "small",
                            grow: 1,
                            onPress: () => actions.toggleSection(key),
                          }),
                        ]),
                        expanded ? ui.text(item.assertion, { ...body, pl: 22 }) : null,
                      ])
                    }),
                  )
                : null,
              ...controls.disclosures.flatMap((name) => {
                const content = sections[/** @type {keyof typeof sections} */ (name)]
                if (!content?.length) return []
                const expanded = state.expandedSections.has(name)
                return [
                  ui.col({ key: "disclosure:" + name, w: "full", minW: 0, gap: 6 }, [
                    ui.button({
                      text:
                        name +
                        (name === "Scope" || name === "History" || name === "Checks"
                          ? " · " +
                            (name === "Checks"
                              ? (proposal?.verification.length ?? 0)
                              : name === "History"
                                ? (task?.activity?.length ?? 0)
                                : content.length)
                          : ""),
                      icon: expanded ? "chevron-down" : "chevron-right",
                      size: "small",
                      variant: "ghost",
                      onPress: () => actions.toggleSection(name),
                    }),
                    ...(expanded ? content : []),
                  ]),
                ]
              }),
            ],
          )
        : null,
    ],
  )
}

module.exports = { renderTaskDetail }
