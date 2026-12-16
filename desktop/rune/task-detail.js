// @ts-check

const ui = require("@opencode/ui")
const controls = require("./tasks-controls")

/** @typedef {import("../../src/tasks/contract").TaskDetail} TaskDetail */
/** @typedef {Extract<TaskDetail, {status: "found"}>} FoundTask */
/** @typedef {{toggleInspector: () => void, toggleSection: (section: string) => void, openSession: (id: string) => void, openPullRequest: (url: string) => void, start: () => void}} Actions */

const label = Object.freeze(/** @type {const} */ ({ size: 12, color: "text-weak", wrap: true }))
const body = Object.freeze(/** @type {const} */ ({ size: 13, wrap: true, shrink: true }))
const title = Object.freeze(/** @type {const} */ ({ ...body, size: 16, weight: "semibold" }))
const row = Object.freeze(
  /** @type {const} */ ({ w: "full", minW: 0, gap: 8, align: "center", wrap: true }),
)
const card = Object.freeze(
  /** @type {const} */ ({
    w: "full",
    minW: 0,
    gap: 7,
    px: 12,
    py: 10,
    fill: "surface-1",
    radius: 7,
  }),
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
  return ui.col({ ...card, key }, [
    ui.text(heading, { ...body, weight: "semibold" }),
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

/** @param {{detail?: TaskDetail, loading: boolean, error: string, pending: boolean, open: boolean, expandedSections: Set<string>}} state @param {Actions} actions */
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
    History:
      task?.activity?.slice(0, 25).map((event) => ui.text(humanize(event.event), label)) ?? [],
    Identifiers: task
      ? [
          ui.text(task.task.id, { ...label, mono: true }),
          ui.text(task.execution?.planID ?? "", { ...label, mono: true }),
        ]
      : [],
  }
  return ui.col(
    { key: "task-detail", w: "full", h: state.open ? "full" : 34, minW: 0, minH: 0, gap: 6 },
    [
      ui.row({ ...row, h: 34, px: 8, fill: "surface-1" }, [
        ui.button({
          key: "task-inspector-toggle",
          text: state.open ? "Collapse details" : "Expand details",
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
          wrap: false,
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
      ]),
      state.open
        ? ui.col(
            {
              key: "detail-scroll",
              w: "full",
              grow: 1,
              minH: 0,
              scrollY: true,
              gap: 10,
              px: 12,
              py: 8,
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
                      row,
                      controls.progress.map((step, index) =>
                        ui.text(step, {
                          ...label,
                          weight: index === task.nativeProgress ? "semibold" : "regular",
                          color: index === task.nativeProgress ? "text-strong" : "text-weak",
                        }),
                      ),
                    ),
                  ])
                : null,
              task ? delivery(task, actions) : null,
              task ? sessions(task, actions) : null,
              acceptedResult
                ? section("result", "Accepted result", [
                    acceptedResult.summary ? ui.text(acceptedResult.summary, body) : null,
                    ...acceptedResult.evidence.map((item, index) =>
                      ui.text(item, { ...label, key: "result:" + index }),
                    ),
                  ])
                : null,
              task?.task.proposal.acceptance.length
                ? section(
                    "acceptance",
                    "Done when",
                    task.task.proposal.acceptance.map((item) =>
                      ui.text(item.assertion, { ...body, key: item.id }),
                    ),
                  )
                : null,
              ...controls.disclosures.flatMap((name) => {
                const content = sections[/** @type {keyof typeof sections} */ (name)]
                if (!content?.length) return []
                const expanded = state.expandedSections.has(name)
                return [
                  ui.col({ key: "disclosure:" + name, w: "full", minW: 0, gap: 6 }, [
                    ui.button({
                      text: (expanded ? "−  " : "+  ") + name,
                      variant: "ghost",
                      onPress: () => actions.toggleSection(name),
                    }),
                    ...(expanded ? content : []),
                  ]),
                ]
              }),
              task ? attempts(task) : null,
            ],
          )
        : null,
    ],
  )
}

module.exports = { renderTaskDetail }
