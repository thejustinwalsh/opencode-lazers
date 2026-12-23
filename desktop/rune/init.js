// @ts-check
/* global task */

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { registerTasks } = require("./tasks")
const { registerReview } = require("./review")
const { registerPlanning } = require("./planning")
const { registerModels } = require("./models")
const { registerRadar } = require("./radar")
const { registerDashboard } = require("./dashboard")
const { registerSettings } = require("./settings")
const { registerGambits } = require("./gambits")
const { registerSetupNotice } = require("./setup-notice")
const { registerReviewAttention } = require("./review-attention")
const { registerSessionMeters } = require("./session-meters")
const { registerSessionTabs } = require("./session-tabs")

const template = {
  toolchains: [],
  verify: [{ id: "check", command: "" }],
  fix: [],
  env: [],
  audit: "off",
  source: { include: ["**/*"], exclude: [] },
}
const muted = Object.freeze(/** @type {const} */ ({ size: 12, color: "text-weak" }))
const heading = Object.freeze(/** @type {const} */ ({ size: 14, weight: "semibold" }))
const row = Object.freeze(/** @type {const} */ ({ w: "full", minW: 0, gap: 8, align: "center" }))

/** @param {string} value */
function note(value) {
  return ui.text(value, muted, { wrap: true, shrink: true })
}

/** @param {string} key @param {string} title @param {string} command @param {any} proof */
function check(key, title, command, proof) {
  const status =
    proof?.outcome === "proven" ? "Passed" : proof?.outcome === "failed" ? "Failed" : "Not run"
  const tone =
    status === "Passed" ? "status-success" : status === "Failed" ? "status-danger" : "text-weak"
  const output = proof?.stderrTail || proof?.stdoutTail || ""
  const lastLine = output.trim().split("\n").pop()
  return ui.col({ key, gap: 4, px: 12, py: 10, radius: 6, fill: "surface-1", w: "full" }, [
    ui.row(row, [
      ui.text(title, { size: 12, weight: "semibold", grow: 1, shrink: true, wrap: true }),
      ui.text(status, { size: 12, color: tone }),
    ]),
    ui.text(command, { size: 12, mono: true, wrap: true, shrink: true }),
    status === "Failed"
      ? note(
          [
            proof.timedOut
              ? "Timed out"
              : proof.exitCode === null
                ? null
                : "Exit " + proof.exitCode,
            lastLine || proof.reason,
          ]
            .filter(Boolean)
            .join(" · "),
        )
      : null,
  ])
}

module.exports = plugin.defineWindow((ctx) => {
  const openReview = registerReview(ctx)
  const openTask = registerTasks(ctx, {
    openReview,
    openRadar: (scope, id) => openRadar(scope, id),
  })
  registerPlanning(ctx, openTask)
  registerModels(ctx)
  const openRadar = registerRadar(ctx, {
    openTask,
    openTrajectory: openTask.trajectory,
    openReview,
  })
  registerDashboard(ctx, { openTask, openTrajectory: openTask.trajectory, openReview })
  registerSettings(ctx)
  registerGambits(ctx)
  registerSetupNotice(ctx)
  registerReviewAttention(ctx)
  registerSessionMeters(ctx)
  registerSessionTabs(ctx)
  const { I18n, Layout, Server, Sessions, Tabs } = ctx.services
  /** @param {number} timestamp */
  const date = (timestamp) => I18n.Date(timestamp, "monthDayYear")
  const changed = ctx.CreateSignal()
  const profileEditor = ctx.CreateEditor()
  const reasonEditor = ctx.CreateEditor()
  /** @type {Pick<Session, "id" | "serverId" | "directory"> | null | undefined} */
  let session
  /** @type {any} */
  let data = null
  let problem = ""
  let notice = ""
  let busy = ""
  let editing = false
  let advanced = false
  /** @type {any} */
  let sourceProfile = template
  /** @type {{ id: Editor, command: Editor }[]} */
  const checkEditors = []
  /** @type {number[]} */
  let checkRows = []
  let details = false
  let generation = 0
  let used = false
  /** @type {{session: NonNullable<typeof session>, details: boolean, profile?: ReturnType<typeof draft>, json?: string, reason?: string} | undefined} */
  let hot
  ctx.BindHotState(
    () =>
      session
        ? {
            session: { id: session.id, serverId: session.serverId, directory: session.directory },
            details,
            ...(editing
              ? {
                  profile: draft(),
                  ...(advanced ? { json: profileEditor.Text() } : {}),
                  reason: reasonEditor.Text(),
                }
              : {}),
          }
        : undefined,
    (state) => {
      hot = state
    },
  )

  /** @param {Pick<Session, "id" | "serverId" | "directory">} target @param {string} method @param {object} input @param {number=} timeout */
  async function rpc(target, method, input, timeout) {
    const result = await Server.RpcAsync("lz.projects", method, input, {
      server: target.serverId,
      directory: target.directory,
      timeout: timeout ?? 12,
    })
    if (!result.ok || !result.json || !("output" in result.json)) {
      throw new Error(
        result.error ||
          "The OpenCode service did not return a verification result (" + result.status + ").",
      )
    }
    return result.json.output
  }

  /** @param {number=} before @param {string=} label */
  async function load(before, label) {
    const target = session
    if (!target) return
    const request = ++generation
    busy = label || (before ? "Loading earlier revisions…" : "Loading profile…")
    problem = ""
    changed.Fire()
    try {
      const result = await rpc(target, "verification", before ? { before } : {})
      if (task.signal.aborted || request !== generation) return
      if (before && result) {
        if (result.summary.revision !== data?.summary.revision) {
          await load()
          return
        }
        result.history = data.history.concat(result.history)
      }
      data = result
    } catch (error) {
      if (!task.signal.aborted && request === generation) problem = String(error)
    } finally {
      if (!task.signal.aborted && request === generation) {
        busy = ""
        changed.Fire()
      }
    }
  }

  /** @param {Pick<Session, "id" | "serverId" | "directory"> | null | undefined} target */
  function useSession(target) {
    if (session?.serverId === target?.serverId && session?.directory === target?.directory) {
      session = target
      return
    }
    generation++
    session = target
    data = null
    problem = ""
    notice = ""
    busy = ""
    editing = false
    details = false
    const retained = hot
    hot = undefined
    if (
      target &&
      retained?.session.serverId === target.serverId &&
      retained.session.directory === target.directory
    ) {
      details = retained.details
      if (retained.profile) {
        setDraft(retained.profile, retained.reason ?? "")
        if (retained.json !== undefined) {
          advanced = true
          profileEditor.SetText(retained.json)
        }
      }
    }
    changed.Fire()
    if (target) return load()
  }

  function selectedSession() {
    const routed = Sessions.Routed()
    if (routed) return routed
    const tabs = Tabs.List()
    const selected = tabs.find((item) => item.active && item.sessionId)
    const retained = tabs.find(
      (item) =>
        item.sessionId === (session ?? hot?.session)?.id &&
        item.server === (session ?? hot?.session)?.serverId,
    )
    const openSessions = tabs.filter((item) => item.sessionId)
    const tab = selected || retained || (openSessions.length === 1 ? openSessions[0] : null)
    return tab?.sessionId
      ? { id: tab.sessionId, serverId: tab.server, directory: tab.directory }
      : null
  }

  /** @param {{id: string, command: string}} [item] */
  function addCheck(item) {
    let index = checkEditors.findIndex((_field, slot) => !checkRows.includes(slot))
    if (index < 0) {
      index = checkEditors.length
      checkEditors.push({ id: ctx.CreateEditor(), command: ctx.CreateEditor() })
    }
    checkEditors[index].id.SetText(item?.id ?? "")
    checkEditors[index].command.SetText(item?.command ?? "")
    checkRows.push(index)
  }

  function draft() {
    return {
      ...sourceProfile,
      verify: checkRows.map((index) => ({
        id: checkEditors[index].id.Text(),
        command: checkEditors[index].command.Text(),
      })),
    }
  }

  /** @param {any} profile @param {string} reason */
  function setDraft(profile, reason) {
    sourceProfile = profile
    checkRows = []
    for (const item of profile.verify) addCheck(item)
    reasonEditor.SetText(reason)
    advanced = false
    editing = true
  }

  function edit() {
    setDraft(data?.active?.profile ?? template, "")
    problem = ""
    notice = ""
    changed.Fire()
    task.defer(() => reasonEditor.Focus())
  }

  function showAdvanced() {
    profileEditor.SetText(JSON.stringify(draft()))
    advanced = true
    reasonEditor.Blur()
    changed.Fire()
    task.defer(() => profileEditor.Focus())
  }

  async function save() {
    const target = session
    if (!target || !data || busy || !Server.CanWrite()) return
    let profile
    try {
      profile = advanced ? JSON.parse(profileEditor.Text()) : draft()
    } catch {
      problem = "Fix the JSON syntax before proving this profile."
      changed.Fire()
      return
    }
    const reason = reasonEditor.Text().trim()
    if (!reason) {
      problem = "Enter a reason for this revision."
      changed.Fire()
      reasonEditor.Focus()
      return
    }
    if (!advanced) {
      const missing = checkRows
        .flatMap((index) => [
          { editor: checkEditors[index].id, message: "Enter an identifier for each check." },
          { editor: checkEditors[index].command, message: "Enter a command for each check." },
        ])
        .find(({ editor }) => !editor.Text().trim())
      if (missing) {
        problem = missing.message
        changed.Fire()
        reasonEditor.Blur()
        for (const fields of checkEditors) {
          fields.id.Blur()
          fields.command.Blur()
        }
        missing.editor.Focus()
        return
      }
    }
    const request = ++generation
    busy = "Proving commands in a separate worktree…"
    problem = ""
    changed.Fire()
    try {
      const result = await rpc(
        target,
        "saveProfile",
        { key: data.summary.key, profile, reason },
        300,
      )
      if (task.signal.aborted || request !== generation) return
      if (!result.ok) {
        problem = result.message
        return
      }
      editing = false
      notice = "Saved revision " + result.revision + "."
      await load(undefined, "Reading saved revision…")
    } catch (error) {
      if (!task.signal.aborted && request === generation)
        problem = String(error) + " Refresh to check whether the revision was saved."
    } finally {
      if (!task.signal.aborted && request === generation) {
        busy = ""
        changed.Fire()
      }
    }
  }

  async function setup() {
    const target = session
    if (!target || busy || !Server.CanWrite()) return
    const request = ++generation
    busy = "Opening Architect setup…"
    problem = ""
    changed.Fire()
    try {
      const result = await rpc(target, "startSetup", { sessionID: target.id })
      if (task.signal.aborted || request !== generation) return
      if (result.ok) Tabs.Open({ server: target.serverId, sessionId: result.sessionID })
      else problem = result.message
    } catch (error) {
      if (!task.signal.aborted && request === generation) problem = String(error)
    } finally {
      if (!task.signal.aborted && request === generation) {
        busy = ""
        changed.Fire()
      }
    }
  }

  function render() {
    if (!session) return note("Open a project session to see its verification profile.")
    const feedback = problem
      ? ui.text(problem, { color: "status-danger", size: 12, wrap: true })
      : note(busy || notice)
    if (!data) {
      return ui.col({ w: "full", gap: 10 }, [
        feedback,
        busy ? null : note("No LAZERS project is available in this session."),
        busy
          ? null
          : ui.button({ text: "Refresh profile", variant: "outline", onPress: () => load() }),
      ])
    }

    const { summary, active, history, next } = data
    const canWrite = Server.CanWrite()
    const counts = summary.proofCounts
    const state =
      summary.state === "invalid-unreadable"
        ? "Saved profile could not be read"
        : active
          ? "Active revision " + summary.revision
          : "Verification is not configured"
    const evidence = active
      ? counts.total
        ? counts.proven +
          " passed · " +
          counts.failed +
          " failed · " +
          counts.notRun +
          " not run" +
          (summary.proofDate ? " · Recorded " + date(summary.proofDate) : "")
        : "No setup proofs recorded."
      : "Start setup with the Architect or enter the project’s verification profile."
    const proofByKey = new Map(
      (active?.proofs ?? []).map(/** @param {any} proof */ (proof) => [proof.key, proof]),
    )
    const config = active?.profile
    return ui.col({ key: "verification", minW: 0, shrink: true, gap: 16 }, [
      ui.col({ gap: 5, pad: 14, fill: "surface-1", radius: 8, w: "full" }, [
        ui.text(summary.name, heading),
        ui.text(state, {
          size: 13,
          weight: "semibold",
          color:
            counts.failed || summary.state === "invalid-unreadable"
              ? "status-danger"
              : "text-strong",
        }),
        note(evidence),
        active && counts.total
          ? note("Recorded setup results. Run setup again after changing the project.")
          : null,
        active?.author
          ? note("Saved by " + active.author.kind + " · " + date(active.createdAt))
          : null,
        active && counts.failed
          ? note("This revision is active. Review the failed commands below.")
          : null,
      ]),
      ui.row(
        { ...row, wrap: true },
        editing
          ? [
              ui.button({
                key: "save-profile",
                text: "Prove and save",
                variant: "primary",
                loading: Boolean(busy),
                onPress: save,
              }),
              ui.button({
                text: "Cancel",
                variant: "ghost",
                disabled: Boolean(busy),
                focusReturn: "edit-profile",
                onPress: () => {
                  editing = false
                  problem = ""
                  changed.Fire()
                },
              }),
            ]
          : [
              ui.button({
                key: "run-setup",
                text: active ? "Run setup again" : "Set up with Architect",
                variant: "primary",
                disabled: !canWrite || Boolean(busy),
                onPress: setup,
              }),
              ui.button({
                key: "edit-profile",
                text: "Edit profile",
                variant: "outline",
                disabled: !canWrite || Boolean(busy),
                onPress: edit,
              }),
              ui.button({
                text: "Refresh",
                variant: "ghost",
                disabled: Boolean(busy),
                onPress: () => load(),
              }),
            ],
      ),
      !canWrite ? note("This connection is read-only.") : null,
      busy || notice || problem ? feedback : null,
      editing
        ? ui.col({ gap: 10, w: "full" }, [
            ui.text("Change reason", heading),
            ui.field({
              key: "revision-reason",
              w: "full",
              editor: reasonEditor,
              label: "Change reason",
              placeholder: "Why are the checks changing?",
              readOnly: Boolean(busy),
            }),
            advanced
              ? ui.col({ gap: 6, w: "full" }, [
                  ui.text("Profile JSON", heading),
                  note(
                    "Paste the complete profile as single-line JSON to change advanced settings.",
                  ),
                  ui.field({
                    key: "profile-json",
                    w: "full",
                    editor: profileEditor,
                    label: "Profile JSON",
                    mono: true,
                    readOnly: Boolean(busy),
                  }),
                ])
              : ui.col({ gap: 8, w: "full" }, [
                  ui.text("Check commands", heading),
                  ...checkRows.map((index, position) =>
                    ui.col(
                      {
                        key: "check-row-" + index,
                        gap: 6,
                        pad: 10,
                        radius: 6,
                        fill: "surface-1",
                        w: "full",
                      },
                      [
                        ui.row(row, [
                          ui.text("Check " + (position + 1), {
                            grow: 1,
                            size: 12,
                            weight: "semibold",
                          }),
                          ui.button({
                            text: "Remove",
                            label: "Remove check " + (position + 1),
                            variant: "ghost",
                            disabled: Boolean(busy) || checkRows.length === 1,
                            onPress: () => {
                              checkRows = checkRows.filter((slot) => slot !== index)
                              changed.Fire()
                            },
                          }),
                        ]),
                        ui.field({
                          key: "check-id-" + index,
                          w: "full",
                          label: "Check identifier",
                          placeholder: "Check identifier",
                          editor: checkEditors[index].id,
                          readOnly: Boolean(busy),
                        }),
                        ui.field({
                          key: "check-command-" + index,
                          w: "full",
                          label: "Check command",
                          placeholder: "Command to verify",
                          mono: true,
                          editor: checkEditors[index].command,
                          readOnly: Boolean(busy),
                        }),
                      ],
                    ),
                  ),
                  ui.row({ ...row, wrap: true }, [
                    ui.button({
                      text: "Add check",
                      variant: "outline",
                      disabled: Boolean(busy),
                      onPress: () => {
                        addCheck()
                        changed.Fire()
                      },
                    }),
                    ui.button({
                      key: "advanced-editor",
                      text: "Edit full profile JSON",
                      variant: "ghost",
                      disabled: Boolean(busy),
                      onPress: showAdvanced,
                    }),
                  ]),
                ]),
          ])
        : null,
      config
        ? ui.col({ gap: 8, w: "full" }, [
            ui.text("Verification checks", heading),
            ...config.verify.map(
              /** @param {{id: string, command: string}} item */ (item) =>
                check(
                  "verify:" + item.id,
                  item.id,
                  item.command,
                  proofByKey.get("verify:" + item.id),
                ),
            ),
          ])
        : null,
      config
        ? ui.col({ gap: 8, w: "full" }, [
            ui.button({
              key: "verification-details",
              text: details ? "Hide profile details" : "Show profile details",
              variant: "ghost",
              pressed: details,
              onPress: () => {
                details = !details
                changed.Fire()
              },
            }),
            details
              ? ui.col({ gap: 8, w: "full" }, [
                  active.reason ? note(active.reason) : null,
                  active.mapPreview
                    ? note(
                        "Repository map · " +
                          active.mapPreview.files +
                          " files · " +
                          active.mapPreview.names +
                          " names · " +
                          active.mapPreview.tokens +
                          " tokens",
                      )
                    : null,
                  note("Toolchains · " + (config.toolchains.join(", ") || "None")),
                  note("Audit · " + (config.audit === "fallow" ? "Fallow" : "Off")),
                  note("Source include · " + config.source.include.join(", ")),
                  note("Source exclude · " + (config.source.exclude.join(", ") || "None")),
                  note(
                    "Environment names · " +
                      (config.env
                        .map(
                          /** @param {string} name */ (name) =>
                            active.credentialLikeEnv.includes(name) ? name + " (credential)" : name,
                        )
                        .join(", ") || "None"),
                  ),
                  config.install
                    ? check("install", "Install", config.install, proofByKey.get("install:0"))
                    : null,
                  ...config.fix.map(
                    /** @param {{command: string, files?: string[]}} item */ (
                      item,
                      /** @type {number} */ index,
                    ) =>
                      check(
                        "fix:" + index,
                        item.files?.join(", ") || "Fix",
                        item.command,
                        proofByKey.get("fix:" + index),
                      ),
                  ),
                ])
              : null,
          ])
        : null,
      history.length
        ? ui.col({ gap: 8, w: "full" }, [
            ui.text("Earlier revisions", heading),
            ...history.map(
              /** @param {{revision: number, author: string, reason: string, createdAt: number}} item */ (
                item,
              ) =>
                ui.col({ key: "revision:" + item.revision, gap: 3, py: 6, minW: 0 }, [
                  ui.text("Revision " + item.revision + " · " + date(item.createdAt), heading),
                  note(item.author + " · " + item.reason),
                ]),
            ),
            next
              ? ui.button({
                  text: "Load earlier revisions",
                  variant: "ghost",
                  disabled: Boolean(busy),
                  onPress: () => load(next),
                })
              : null,
          ])
        : null,
    ])
  }

  ctx.AddSettingsPage({
    id: "verification",
    title: "LAZERS Verification",
    description: "Checks and saved proof for the current project.",
    icon: "check",
    render: (view) => {
      if (!used) {
        used = true
        task.defer(() => useSession(selectedSession()))
      }
      return view.Memo("verification", changed.Version(), render)
    },
  })
  Sessions.RoutedChanged.Connect(() => {
    if (used) return useSession(selectedSession())
  })
  ctx.AddCommand({
    id: "verification",
    title: "LAZERS: Project verification",
    run: () => Layout.OpenSettings("verification"),
  })
})
