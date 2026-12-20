// @ts-check

const ui = require("@opencode/ui")
const controls = require("./tasks-controls")
const { statusGlyph } = require("./tasks-list")

/** @typedef {import("../../src/tasks/contract").TaskDetail} TaskDetail */
/** @typedef {Extract<TaskDetail, {status: "found"}>} FoundTask */
/** @typedef {{toggleInspector: () => void, toggleSection: (section: string) => void, openSession: (id: string) => void, openRelatedTask?: (id: string) => void, clock: (at: number) => string, eventDate: (at: number) => string, openTrajectory: () => void, openReview?: () => void, moreActions: () => void, openPullRequest: (url: string) => void, start: () => void}} Actions */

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

/** @param {{key: string, text: string, label?: string, startIcon?: string, endIcon?: string, menuTrigger?: boolean, grow?: number, h?: number, px?: number, size?: number, color?: import("@opencode/ui").Color, onPress: () => void}} props */
function textControl(props) {
  return ui.row(
    {
      key: props.key,
      role: "button",
      label: props.label ?? props.text,
      focusable: true,
      cursor: "pointer",
      h: props.h ?? 26,
      px: props.px ?? 0,
      gap: 5,
      align: "center",
      grow: props.grow,
      minW: 0,
      onPress: props.onPress,
      menuTrigger: props.menuTrigger,
      hover: "surface-hover",
      radius: 4,
    },
    [
      props.startIcon ? ui.icon(props.startIcon, { size: 10, color: "icon-weak" }) : null,
      ui.text(props.text, {
        size: props.size ?? 12,
        color: props.color ?? "text-weak",
        shrink: true,
        grow: props.grow,
        minW: 0,
        truncate: true,
        noWrap: true,
      }),
      props.endIcon ? ui.icon(props.endIcon, { size: 10, color: "icon-weak" }) : null,
    ],
  )
}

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
        ui.code({ content: check.command, language: "bash", w: "full", wrap: true, maxLines: 5 }),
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

/** @param {FoundTask} detail @param {Actions} actions */
function dependencySections(detail, actions) {
  const execution = detail.execution
  const waitingOn = execution?.waitingOn ?? []
  const waitingPlans = execution?.waitingOnPlans ?? []
  const activity = detail.activity ?? []
  /** @param {{payload?: string} | undefined} event */
  const parse = (event) => {
    if (typeof event?.payload !== "string") return {}
    try {
      return JSON.parse(event.payload)
    } catch {
      return {}
    }
  }
  const latest = activity.toSorted((a, b) => b.createdAt - a.createdAt || b.id - a.id)
  const report = latest.find((event) => event.event === "SCOPE_REPORTED")
  const amendment = latest.find((event) => event.event === "SCOPE_AMENDED")
  const reportData = parse(report)
  const amendmentData = parse(amendment)
  /** @param {unknown} value */
  const paths = (value) =>
    Array.isArray(value)
      ? value.flatMap((item) =>
          typeof item === "string"
            ? [item]
            : item && typeof item.path === "string"
              ? [item.path]
              : [],
        )
      : []
  const divergences = paths(reportData.divergences)
  const accepted = paths(reportData.accepted)
  const scopeReview =
    divergences.length || accepted.length || amendmentData.reason
      ? section("scope-review", "Scope review", [
          divergences.length
            ? ui.text("Reported divergence", { ...body, color: "status-warning" })
            : null,
          ...divergences.map((path, index) =>
            ui.text(path, { ...label, key: "scope-path:" + index, mono: true }),
          ),
          accepted.length ? ui.text("Accepted changes", body) : null,
          ...accepted.map((path, index) =>
            ui.text(path, { ...label, key: "scope-accepted:" + index, mono: true }),
          ),
          amendmentData.reason ? ui.text("Latest amendment · " + amendmentData.reason, body) : null,
        ])
      : null
  /** @param {string} id @param {string} prefix */
  const relation = (id, prefix) =>
    actions.openRelatedTask
      ? textControl({
          key: prefix + id,
          text: id,
          label: "Open " + prefix.toLowerCase() + " " + id,
          color: "text-interactive",
          onPress: () => actions.openRelatedTask?.(id),
        })
      : ui.text(id, { ...label, mono: true, key: prefix + id })
  const dependency =
    waitingOn.length || waitingPlans.length
      ? section("dependencies", "Dependencies", [
          execution?.reason
            ? ui.text(execution.reason, { ...body, color: "status-warning" })
            : null,
          waitingOn.length
            ? ui.col({ key: "waiting-tasks", ...detailGroup }, [
                ui.text("Waiting on tasks", label),
                ...waitingOn.map((id) => relation(id, "Task ")),
              ])
            : null,
          waitingPlans.length
            ? ui.col({ key: "waiting-plans", ...detailGroup }, [
                ui.text("Waiting on plans", label),
                ...waitingPlans.map((item) =>
                  ui.col({ key: "plan:" + item.planID, gap: 2 }, [
                    ui.text(item.title || item.planID, body),
                    item.state ? ui.text(humanize(item.state), label) : null,
                    item.reason ? ui.text(item.reason, label) : null,
                  ]),
                ),
              ])
            : null,
        ])
      : null
  return [dependency, scopeReview].filter(Boolean)
}

/** @param {NonNullable<FoundTask["nativeLane"]>} lane @param {number} width @param {import("@opencode/ui").Color} ink @param {Actions} actions */
function activityLane(lane, width, ink, actions) {
  const trackWidth = Math.max(0, width - 32)
  const idleWidth = controls.metrics.idleWidth
  const activeWidth = Math.max(
    0,
    trackWidth - lane.segments.filter((segment) => segment.kind === "idle").length * idleWidth,
  )
  const activeWeight =
    lane.segments.reduce(
      (sum, segment) => sum + (segment.kind === "active" ? segment.width : 0),
      0,
    ) || 1
  return ui.col({ key: "task-activity", w: "full", minW: 0, gap: 5 }, [
    ui.row({ ...row, h: 18 }, [
      ui.text("Activity", {
        ...label,
        size: controls.metrics.sectionLabel,
        weight: "regular",
        grow: 1,
      }),
      textControl({
        text: "Open in Trajectory",
        key: "activity-trajectory",
        h: 18,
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
        if (segment.kind === "idle")
          return ui.col(
            {
              key: "idle:" + index,
              w: idleWidth,
              h: "full",
              label: segment.label,
              help: segment.label,
              focusable: true,
            },
            [
              ui.canvas({
                w: "full",
                h: "full",
                viewBox: [idleWidth, controls.metrics.laneHeight],
                shapes: Array.from(
                  { length: Math.ceil((idleWidth + controls.metrics.laneHeight) / 5) },
                  (_, index) => {
                    const x = index * 5 - controls.metrics.laneHeight
                    const top = Math.max(0, -x)
                    const bottom = Math.min(controls.metrics.laneHeight, idleWidth - x)
                    return {
                      kind: "line",
                      from: [x + top, top],
                      to: [x + bottom, bottom],
                      color: "border-base",
                      width: 1,
                    }
                  },
                ),
              }),
            ],
          )
        const part = (segment.width * activeWidth) / activeWeight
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
                  fill: mark.failed ? "status-danger" : ink,
                }),
              ],
            )
          }),
        ])
      }),
    ),
  ])
}

/** @param {{detail?: TaskDetail, loading: boolean, error: string, pending: boolean, open: boolean, expandedSections: Set<string>, width: number, activityInk: import("@opencode/ui").Color}} state @param {Actions} actions */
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
      ? [
          ...(task?.nativeHeading && proposal.objective.trim() !== task.nativeHeading
            ? [section("objective", "Objective", [ui.text(proposal.objective, body)])]
            : []),
          ...(proposal.guidance
            ? [section("advice", "Advice", [ui.text(proposal.guidance, body)])]
            : []),
          ...Object.entries({
            Constraints: proposal.constraints,
            Assumptions: proposal.assumptions,
            Context: proposal.context.map((entry) => entry.reference),
          })
            .filter(([, entries]) => entries.length)
            .map(([key, entries]) =>
              section(
                key,
                key,
                entries.map((entry) => ui.text(entry, body)),
              ),
            ),
          ui.text(
            [
              "Risk " + proposal.requirements.risk,
              ...proposal.requirements.capabilities,
              ...proposal.requirements.skills,
            ].join(" · "),
            label,
          ),
        ]
      : [],
    History: task
      ? [
          ...((task.activity?.length ?? 0) > 25
            ? [ui.text("Showing the latest 25 of " + task.activity?.length, label)]
            : []),
          ...(task.activity?.slice(-25).map((event) => {
            const key = "history:" + event.id
            const expanded = state.expandedSections.has(key)
            return ui.col({ key, w: "full", minW: 0, gap: 4 }, [
              ui.row({ w: "full", minW: 0, gap: 8, align: "center" }, [
                textControl({
                  key: key + ":toggle",
                  text: humanize(event.event.toLowerCase()),
                  grow: 1,
                  startIcon: expanded ? "chevron-down" : "chevron-right",
                  onPress: () => actions.toggleSection(key),
                }),
                ui.text(actions.eventDate(event.createdAt), label),
              ]),
              expanded
                ? ui.code({
                    content: event.payload,
                    language: "json",
                    w: "full",
                    wrap: true,
                    maxLines: 8,
                  })
                : null,
            ])
          }) ?? []),
          attempts(task),
        ]
      : [],
    Identifiers: task
      ? [
          ...Object.entries({
            Task: task.task.id,
            Plan: task.execution?.planID,
            Attempt: task.attempts?.at(-1)?.id,
            "Worker session": task.execution?.handoff?.binding.sessionID,
            Session: task.task.provenance.sessionID,
            Artifact: task.attempts?.at(-1)?.artifact,
            Repository: task.task.provenance.projectDirectory,
            Workspace:
              task.task.provenance.workspaceDirectory === task.task.provenance.projectDirectory
                ? undefined
                : task.task.provenance.workspaceDirectory,
            Created: actions.eventDate(Date.parse(task.task.createdAt)),
          }).flatMap(([key, value]) =>
            value
              ? [
                  ui.row({ ...row, key, align: "start" }, [
                    ui.text(key, { ...label, w: 94 }),
                    ui.text(value, { ...body, mono: true, grow: 1 }),
                  ]),
                ]
              : [],
          ),
          sessions(task, actions),
          acceptedResult?.summary ? ui.text(acceptedResult.summary, body) : null,
          textControl({
            key: "toggle:Specification",
            text: "Specification",
            size: controls.metrics.disclosureText,
            startIcon: state.expandedSections.has("Specification")
              ? "chevron-down"
              : "chevron-right",
            onPress: () => actions.toggleSection("Specification"),
          }),
          state.expandedSections.has("Specification")
            ? ui.code({
                key: "task-specification",
                content: JSON.stringify(task.task, null, 2),
                language: "json",
                w: "full",
                maxLines: 16,
              })
            : null,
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
          task
            ? ui.col({ w: controls.metrics.inspectorIcon + 6, center: true }, [
                statusGlyph(ui, workflow),
              ])
            : null,
          task
            ? ui.text(status, {
                ...label,
                color: workflow === "cancelled" ? "text-weak" : tone(workflow),
              })
            : null,
          ui.text(
            task ? "· " + (task.nativeHeading ?? task.task.proposal.objective) : "No task selected",
            {
              ...label,
              w: 0,
              minW: 0,
              grow: 1,
              shrink: true,
              truncate: true,
              noWrap: true,
              color: "text-base",
            },
          ),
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
          task && !task.availableActions?.includes("start")
            ? state.width >= 440
              ? textControl({
                  key: "task-open-trajectory",
                  text: "Open in Trajectory",
                  px: 4,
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
          task &&
          actions.openReview &&
          (task.attempts?.some((attempt) => attempt.artifact) || task.integrationReviews?.length)
            ? state.width >= 440
              ? textControl({
                  key: "task-open-review",
                  text: "Changes",
                  px: 4,
                  onPress: actions.openReview,
                })
              : ui.iconButton({
                  key: "task-open-review",
                  icon: "review",
                  label: "Open Changes",
                  help: "Open Changes",
                  size: "small",
                  onPress: actions.openReview,
                })
            : null,
          task
            ? ui.row(
                {
                  key: "task-more-actions",
                  label: "More task actions",
                  role: "button",
                  focusable: true,
                  w: 24,
                  h: 24,
                  gap: 2,
                  center: true,
                  hover: "surface-hover",
                  radius: 4,
                  cursor: "pointer",
                  menuTrigger: true,
                  onPress: actions.moreActions,
                },
                [0, 1, 2].map((index) =>
                  ui.col({ key: "dot:" + index, w: 2, h: 2, radius: 1, fill: "icon-weak" }),
                ),
              )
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
                    ui.text(task.nativeHeading ?? task.task.proposal.objective, {
                      ...title,
                      maxLines: 2,
                    }),
                    task.nativeMeta
                      ? ui.text(task.nativeMeta, { ...label, size: controls.metrics.meta })
                      : null,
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
                            ui.progressBar({
                              key: "task-progress-" + index,
                              w: "full",
                              value: index <= (task.nativeProgress ?? -1) ? 1 : 0,
                              max: 1,
                              tone:
                                index !== task.nativeProgress
                                  ? "neutral"
                                  : task.nativeProgressTone === "critical"
                                    ? "danger"
                                    : task.nativeProgressTone === "interactive"
                                      ? "accent"
                                      : (task.nativeProgressTone ?? "neutral"),
                              height: controls.metrics.progressThickness,
                              label: step,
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
                          ui.col(
                            {
                              key: stat.label,
                              gap: 2,
                              w: 0,
                              minW: 0,
                              grow: stat.label === "Model" ? 3.2 : stat.label === "Calls" ? 1.7 : 1,
                            },
                            [
                              ui.text(stat.label, {
                                ...label,
                                size: controls.metrics.statLabel,
                                noWrap: true,
                              }),
                              ui.text(stat.value ?? "", {
                                size: controls.metrics.statValue,
                                w: "full",
                                truncate: true,
                                help: stat.value,
                                mono: true,
                                noWrap: true,
                              }),
                            ],
                          ),
                        ),
                    ),
                    ui.divider(),
                  ])
                : null,
              task?.nativeLane
                ? activityLane(task.nativeLane, state.width, state.activityInk, actions)
                : null,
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
                          textControl({
                            key: key + ":toggle",
                            label:
                              (task.nativeCriteria?.[index] ?? item.id) +
                              (expanded ? ": hide full text" : ": show full text"),
                            text: task.nativeCriteria?.[index] ?? item.assertion,
                            endIcon: expanded ? "chevron-down" : "chevron-right",
                            size: controls.metrics.body,
                            color: "text-base",
                            grow: 1,
                            h: controls.metrics.disclosureHeight,
                            onPress: () => actions.toggleSection(key),
                          }),
                        ]),
                        expanded ? ui.text(item.assertion, { ...body, pl: 22 }) : null,
                      ])
                    }),
                  )
                : null,
              ...(task ? (dependencySections(task, actions) ?? []) : []),
              task
                ? ui.col({ key: "task-disclosures", w: "full", minW: 0 }, [
                    ui.divider(),
                    ...controls.disclosures.flatMap((name) => {
                      const content = sections[/** @type {keyof typeof sections} */ (name)]
                      if (!content?.length) return []
                      const expanded = state.expandedSections.has(name)
                      const count =
                        name === "Checks"
                          ? proposal?.verification.length
                          : name === "History"
                            ? task.activity?.length
                            : name === "Scope"
                              ? content.length
                              : undefined
                      return [
                        ui.col({ key: "disclosure:" + name, w: "full", minW: 0 }, [
                          textControl({
                            key: "toggle:" + name,
                            text: name + (count ? " · " + count : ""),
                            startIcon: expanded ? "chevron-down" : "chevron-right",
                            size: controls.metrics.disclosureText,
                            h: controls.metrics.disclosureHeight,
                            color: "text-base",
                            onPress: () => actions.toggleSection(name),
                          }),
                          expanded
                            ? ui.col({ w: "full", minW: 0, gap: 6, pl: 18, pt: 4, pb: 8 }, content)
                            : null,
                        ]),
                      ]
                    }),
                  ])
                : null,
            ],
          )
        : null,
    ],
  )
}

module.exports = { renderTaskDetail, textControl }
