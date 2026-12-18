// @ts-check
/* global task */

const ui = require("@opencode/ui")

const muted = Object.freeze({ size: 12, color: "text-weak", wrap: true, shrink: true })
const body = Object.freeze({ size: 13, wrap: true, shrink: true })
const row = Object.freeze({ w: "full", minW: 0, gap: 8, align: "center", wrap: true })

/**
 * The owner settings surface for the native plugin. This intentionally composes the existing
 * Projects, Models and Retention RPCs instead of adding a second settings store. The native
 * Agents panel owns model assignment editing; this page gives the owner the project/runtime
 * controls that used to be spread over several Solid settings pages.
 *
 * @param {WindowContext} ctx
 */
function registerSettings(ctx) {
  const { Dialog, Layout, Server, Sessions, System, Tabs } = ctx.services
  const changed = ctx.CreateSignal()
  /** @type {{id: string, serverId: string, directory: string} | undefined} */
  let session
  /** @type {any} */
  let data
  /** @type {any} */
  let retention
  let retentionDays = 30
  /** @type {any} */
  let retentionPreview
  /** @type {any} */
  let models
  /** @type {any} */
  let capacity
  /** @type {any} */
  let globalCapacity
  /** @type {any} */
  let inspectorStatus
  let inspectorTaskReference = ""
  let inspectorRelayURL = ""
  let selectedProjectKey = ""
  let error = ""
  let notice = ""
  let busy = ""
  let request = 0
  let used = false
  let developerUsed = false
  /** @type {{session?: {id: string, serverId: string, directory: string}, selectedProjectKey?: string, inspectorTaskReference?: string, inspectorRelayURL?: string} | undefined} */
  let hot

  ctx.BindHotState(
    () => ({
      ...(session ? { session: { ...session } } : {}),
      selectedProjectKey,
      inspectorTaskReference,
      inspectorRelayURL,
    }),
    (state) => {
      hot = state
    },
  )

  function currentSession() {
    const routed = Sessions.Routed()
    if (routed) return { id: routed.id, serverId: routed.serverId, directory: routed.directory }
    const tabs = Tabs.List()
    const selected =
      tabs.find((item) => item.active && item.sessionId) || tabs.find((item) => item.sessionId)
    return selected?.sessionId
      ? { id: selected.sessionId, serverId: selected.server, directory: selected.directory }
      : undefined
  }

  /** @param {NonNullable<typeof session>} target @param {string} namespace @param {string} method @param {object} input @param {number=} timeout */
  async function rpc(target, namespace, method, input, timeout) {
    const result = await Server.RpcAsync(namespace, method, input, {
      server: target.serverId,
      directory: target.directory,
      timeout: timeout ?? 12,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(
        result.error || "OpenCode did not return a LAZERS settings result (" + result.status + ").",
      )
    return result.json.output
  }

  /** @param {NonNullable<typeof session> | undefined} target @param {any} scope */
  async function loadCapacity(target, scope) {
    if (!target || !scope) return undefined
    const result = await rpc(target, "lz.projects", "capacityStatus", {
      sessionID: target.id,
      scope,
    })
    return result?.ok ? result.status : undefined
  }

  /** @param {NonNullable<typeof session>} target */
  async function refreshInspector(target) {
    try {
      const result = await rpc(target, "lazers.inspector", "status", { sessionID: target.id })
      if (target !== session || task.signal.aborted) return
      inspectorStatus = result
      if (typeof result?.taskRef === "string" && !inspectorTaskReference)
        inspectorTaskReference = result.taskRef
      if (typeof result?.relayURL === "string" && !inspectorRelayURL)
        inspectorRelayURL = result.relayURL
    } catch (cause) {
      if (target !== session || task.signal.aborted) return
      inspectorStatus = {
        enabled: false,
        taskRef: inspectorTaskReference || null,
        relayURL: inspectorRelayURL || null,
        error: String(cause instanceof Error ? cause.message : cause),
      }
    }
  }

  /** @param {string} key */
  async function selectProject(key) {
    selectedProjectKey = key
    try {
      capacity = await loadCapacity(session, { kind: "project", projectKey: key })
      error = ""
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    }
    changed.Fire()
  }

  async function refresh() {
    const target = session
    if (!target) return
    const token = ++request
    busy = "refresh"
    error = ""
    changed.Fire()
    try {
      const [projects, retained, assignments] = await Promise.all([
        rpc(target, "lz.projects", "nativeSettings", { sessionID: target.id }),
        rpc(target, "lz.retention", "status", {}),
        rpc(target, "lazers.models", "settings", { sessionID: target.id }),
      ])
      if (token !== request || task.signal.aborted || target !== session) return
      data = projects
      retention = retained
      if (retained.autoDays) retentionDays = retained.autoDays
      models = assignments
      if (developerUsed) await refreshInspector(target)
      if (token !== request || task.signal.aborted || target !== session) return
      if (
        !selectedProjectKey ||
        !projects.projects.some((/** @type {any} */ item) => item.key === selectedProjectKey)
      )
        selectedProjectKey = projects.projects[0]?.key || ""
      const [projectCapacity, globalCapacityView] = await Promise.all([
        loadCapacity(target, { kind: "project", projectKey: selectedProjectKey }),
        loadCapacity(target, { kind: "global" }),
      ])
      capacity = projectCapacity
      globalCapacity = globalCapacityView
    } catch (cause) {
      if (token === request && !task.signal.aborted && target === session)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (token === request && !task.signal.aborted) {
        busy = ""
        changed.Fire()
      }
    }
  }

  /** @param {{id: string, serverId: string, directory: string} | undefined} next */
  function useSession(next) {
    if (
      session?.id === next?.id &&
      session?.serverId === next?.serverId &&
      session?.directory === next?.directory
    )
      return
    request++
    session = next
    data = undefined
    retention = undefined
    retentionPreview = undefined
    inspectorStatus = undefined
    models = undefined
    capacity = undefined
    globalCapacity = undefined
    error = ""
    notice = ""
    busy = ""
    selectedProjectKey = hot?.selectedProjectKey || ""
    inspectorTaskReference = hot?.inspectorTaskReference || ""
    inspectorRelayURL = hot?.inspectorRelayURL || ""
    changed.Fire()
    if (next && used) void refresh()
    else if (next && developerUsed) void refreshInspector(next).then(() => changed.Fire())
  }

  /** @param {string} namespace @param {string} method @param {object} input @param {string} label */
  async function write(namespace, method, input, label) {
    const target = session
    if (!target || busy || !Server.CanWrite()) return
    busy = label
    error = ""
    notice = ""
    changed.Fire()
    try {
      const result = await rpc(target, namespace, method, input, 30)
      if (result?.ok === false)
        throw new Error(result.message || "The settings change was refused.")
      if (result?.status === "conflict")
        throw new Error("This setting changed elsewhere. Refresh and try again.")
      notice = "Saved."
      await refresh()
    } catch (cause) {
      if (target === session && !task.signal.aborted)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (target === session && !task.signal.aborted) {
        busy = ""
        changed.Fire()
      }
    }
  }

  async function retireRetention() {
    const target = session
    if (!target || busy || !Server.CanWrite()) return
    busy = "retention"
    error = ""
    notice = ""
    changed.Fire()
    try {
      const preview =
        retentionPreview?.days === retentionDays
          ? retentionPreview
          : await rpc(target, "lz.retention", "preview", { days: retentionDays })
      const confirmed = await Dialog.ConfirmAsync({
        title: "Retire old LAZERS records?",
        body: `This removes ${preview.rows} eligible rows (${preview.bytes} bytes) and cannot be undone.`,
        confirmLabel: "Retire",
        destructive: true,
      })
      if (!confirmed) return
      let runID
      let asOf = preview.asOf
      for (let slice = 0; slice < 100; slice++) {
        const result = await rpc(
          target,
          "lz.retention",
          "retire",
          {
            days: retentionDays,
            asOf,
            ...(runID === undefined ? {} : { runID }),
            confirmed: true,
          },
          30,
        )
        if (result.done) {
          notice = "Retention cleanup completed."
          await refresh()
          return
        }
        runID = result.runID
        asOf = result.asOf
      }
      throw new Error(
        "Retention cleanup reached its bounded slice limit; refresh before continuing.",
      )
    } catch (cause) {
      if (target === session && !task.signal.aborted)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (target === session && !task.signal.aborted) {
        busy = ""
        changed.Fire()
      }
    }
  }

  /** @param {any} project @param {string} name @param {any} value */
  function setProject(project, name, value) {
    return write(
      "lz.projects",
      "setSetting",
      { scope: { kind: "project", key: project.key }, name, value },
      name,
    )
  }

  /** @param {string} name @param {any} value */
  function setGlobal(name, value) {
    return write("lz.projects", "setSetting", { scope: { kind: "global" }, name, value }, name)
  }

  /** @param {any} scope @param {string} name @param {any} value */
  function setCapacity(scope, name, value) {
    const target = session
    if (!target) return Promise.resolve()
    return write(
      "lz.projects",
      "setCapacitySetting",
      { sessionID: target.id, scope, name, value },
      name,
    )
  }

  /** @param {string} projectKey @param {string} rootKey @param {number | null} limit */
  function setRootCapacity(projectKey, rootKey, limit) {
    const target = session
    if (!target) return Promise.resolve()
    return write(
      "lz.projects",
      "setRootCapacity",
      { sessionID: target.id, projectKey, rootKey, limit },
      "root capacity",
    )
  }

  /** @param {string} title @param {any} initial @param {number} min @param {number} max */
  async function promptNumber(title, initial, min, max) {
    const value = await Dialog.PromptAsync({
      title,
      initial: String(initial ?? ""),
      placeholder: "Whole number",
    })
    if (value === null || value === undefined) return undefined
    const number = Number(value.trim())
    if (!Number.isInteger(number) || number < min || number > max) {
      await Dialog.AlertAsync({
        title: "Invalid value",
        body: `Enter a whole number from ${min} to ${max}.`,
      })
      return undefined
    }
    return number
  }

  /** @param {string} title @param {any} initial @param {number} min @param {number} max @param {boolean} whole */
  async function promptNullableNumber(title, initial, min, max, whole) {
    const value = await Dialog.PromptAsync({
      title,
      initial: initial === null || initial === undefined ? "" : String(initial),
      placeholder: "Blank clears the override",
    })
    if (value === null || value === undefined) return undefined
    if (!value.trim()) return null
    const number = Number(value.trim())
    if (
      !Number.isFinite(number) ||
      (whole && !Number.isInteger(number)) ||
      number < min ||
      number > max
    ) {
      await Dialog.AlertAsync({
        title: "Invalid value",
        body: `Enter a ${whole ? "whole number" : "number"} from ${min} to ${max}, or leave it blank.`,
      })
      return undefined
    }
    return number
  }

  /** @param {any} project @param {string} field @param {any} value */
  function setReviewField(project, field, value) {
    const current = project.settings.repositoryReview || {
      requiredHumanApprovals: 0,
      retryTestJobs: [],
    }
    return setProject(project, "repositoryReview", { ...current, [field]: value })
  }

  /** @param {any} project @param {string} field @param {string} title @param {string[]} current */
  async function editReviewList(project, field, title, current) {
    const value = await Dialog.PromptAsync({
      title,
      body: "Enter comma-separated values. Leave empty to clear this list.",
      initial: current.join(", "),
      placeholder: "name-one, name-two",
    })
    if (value === null || value === undefined) return
    void setReviewField(
      project,
      field,
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    )
  }

  /** @param {any} item */
  async function editModel(item) {
    const target = session
    if (!target) return
    const current = item?.layers?.project?.route || item?.resolution?.route || null
    const action = await Dialog.SelectAsync({
      title: "Project model override",
      options: [
        {
          value: "set",
          label: "Set a project route",
          description: current
            ? "Replace the current project route"
            : "Choose a provider and model",
        },
        {
          value: "clear",
          label: "Clear override",
          description: "Use the native OpenCode/session route",
        },
      ],
    })
    if (!action) return
    if (action === "clear") {
      await write(
        "lazers.models",
        "configure",
        {
          sessionID: target.id,
          target: { scope: "project" },
          persona: item.persona,
          ...(item.subjectKind ? { subjectKind: item.subjectKind } : {}),
          expectedRevision: item.layers?.project?.revision ?? 0,
          route: null,
        },
        "model",
      )
      return
    }
    const providerID = await Dialog.PromptAsync({
      title: "Model provider",
      initial: current?.providerID || "openai",
      placeholder: "openai",
    })
    if (!providerID) return
    const id = await Dialog.PromptAsync({
      title: "Model ID",
      initial: current?.id || "",
      placeholder: "model-name",
    })
    if (!id) return
    const variant = await Dialog.PromptAsync({
      title: "Reasoning variant (optional)",
      initial: current?.variant || "",
      placeholder: "",
    })
    await write(
      "lazers.models",
      "configure",
      {
        sessionID: target.id,
        target: { scope: "project" },
        persona: item.persona,
        ...(item.subjectKind ? { subjectKind: item.subjectKind } : {}),
        expectedRevision: item.layers?.project?.revision ?? 0,
        route: {
          providerID: providerID.trim(),
          id: id.trim(),
          ...(variant?.trim() ? { variant: variant.trim() } : {}),
        },
      },
      "model",
    )
  }

  /** @param {any} view */
  function modelsView(view) {
    const personas = Array.isArray(models?.personas) ? models.personas.slice(0, 64) : []
    const agents = Array.isArray(models?.agents) ? models.agents.slice(0, 64) : []
    return view.col({ key: "models-section", w: "full", gap: 8 }, [
      view.row(row, [
        view.text("Agent model assignments", { size: 13, weight: "semibold" }),
        view.text("Project overrides", muted),
      ]),
      view.text(
        "These routes are used by LAZERS roles. Clear an override to return to the native OpenCode agent route.",
        muted,
      ),
      ...personas.map((/** @type {any} */ item) => {
        const route = item.resolution?.status === "assigned" ? item.resolution.route : null
        return view.row(
          {
            key: "model:" + item.persona + ":" + (item.subjectKind || "persona"),
            w: "full",
            minW: 0,
            gap: 8,
            px: 10,
            py: 8,
            radius: 5,
            fill: "surface-1",
            align: "center",
          },
          [
            view.col({ grow: 1, minW: 0, gap: 2 }, [
              view.text(item.personaLabel || item.persona, { ...body, weight: "semibold" }),
              view.text(
                route
                  ? route.providerID + "/" + route.id + (route.variant ? " · " + route.variant : "")
                  : "Uses the native/session route",
                muted,
              ),
            ]),
            view.button({
              text: "Change",
              variant: "ghost",
              disabled: Boolean(busy) || !session,
              onPress: () => void editModel(item),
            }),
          ],
        )
      }),
      agents.length ? view.text("Native OpenCode agents", { size: 12, weight: "semibold" }) : null,
      ...agents.map((/** @type {any} */ agent) =>
        view.text(
          agent.label +
            " · " +
            (agent.model ? agent.model.providerID + "/" + agent.model.id : "native route"),
          muted,
        ),
      ),
      personas.length === 0 && agents.length === 0
        ? view.text("No role assignments are available for this session.", muted)
        : null,
    ])
  }

  /** @param {any} view @param {any} project */
  function projectCard(view, project) {
    const settings = project.settings || {}
    const review = settings.repositoryReview || {}
    const paused = Boolean(project.pause)
    return view.col(
      {
        key: "project:" + project.key,
        w: "full",
        gap: 8,
        px: 12,
        py: 10,
        radius: 6,
        fill: "surface-1",
      },
      [
        view.row(row, [
          view.col({ grow: 1, minW: 0, gap: 2 }, [
            view.text(project.name || project.code, {
              size: 13,
              weight: "semibold",
              wrap: true,
              shrink: true,
            }),
            view.text(
              project.code +
                " · " +
                (project.loaded ? "loaded" : "not loaded") +
                " · " +
                project.checkouts.length +
                " checkout(s)",
              muted,
            ),
          ]),
          view.text(paused ? "Paused" : "Running", {
            size: 12,
            color: paused ? "status-warning" : "status-success",
          }),
          view.button({
            text: selectedProjectKey === project.key ? "Selected" : "Select",
            variant: selectedProjectKey === project.key ? "outline" : "ghost",
            disabled: selectedProjectKey === project.key || Boolean(busy),
            onPress: () => void selectProject(project.key),
          }),
        ]),
        project.pause ? view.text(project.pause.reason || "Paused by owner", muted) : null,
        view.text(
          "Capacity " +
            (settings.limit ?? "unlimited") +
            " · weight " +
            settings.weight +
            " · spend ceiling " +
            (settings.spendCeilingTokens ?? "unlimited"),
          muted,
        ),
        view.row({ ...row, wrap: true }, [
          view.button({
            text: paused ? "Resume" : "Pause",
            variant: "outline",
            disabled: Boolean(busy),
            onPress: async () => {
              const reason = paused
                ? ""
                : await Dialog.PromptAsync({
                    title: "Pause project",
                    placeholder: "Why should dispatch pause?",
                  })
              if (!paused && (reason === null || reason === undefined)) return
              void write(
                "lz.projects",
                "setPause",
                {
                  scope: { kind: "project", key: project.key },
                  paused: !paused,
                  ...(paused ? {} : { reason }),
                },
                paused ? "resume" : "pause",
              )
            },
          }),
          view.button({
            text: "Edit code",
            variant: "ghost",
            disabled: Boolean(busy),
            onPress: async () => {
              const code = await Dialog.PromptAsync({
                title: "Project code",
                initial: project.code,
                placeholder: "Short project code",
              })
              if (code && code.trim() !== project.code)
                void write(
                  "lz.projects",
                  "setCode",
                  { key: project.key, code: code.trim() },
                  "code",
                )
            },
          }),
          view.button({
            text: "Verification",
            variant: "ghost",
            onPress: () => Layout.OpenSettings("verification"),
          }),
        ]),
        view.settingsList({ key: "project-controls:" + project.key }, [
          view.settingsRow(
            {
              id: "workspace:" + project.key,
              title: "Plan workspace mode",
              description:
                "Isolated creates independent PR worktrees; shared serializes a plan's writers in one checkout.",
            },
            view.select({
              key: "workspace-select:" + project.key,
              label: "Plan workspace mode for " + project.name,
              value: settings.planWorkspaceMode,
              options: [
                { value: "isolated", label: "Isolated" },
                { value: "shared", label: "Shared" },
              ],
              disabled: Boolean(busy),
              onChange: (/** @type {any} */ event) => {
                if (event?.value) void setProject(project, "planWorkspaceMode", event.value)
              },
            }),
          ),
          view.settingsRow(
            {
              id: "auto-dispatch:" + project.key,
              title: "Planning agents run automatically",
              description: "Admitted plans may dispatch without another prompt.",
            },
            view.switch({
              key: "auto-dispatch-switch:" + project.key,
              label: "Planning agents run automatically in " + project.name,
              checked: settings.planningAutoDispatch,
              disabled: Boolean(busy),
              onChange: (/** @type {any} */ event) =>
                void setProject(project, "planningAutoDispatch", event?.checked === true),
            }),
          ),
          view.settingsRow(
            {
              id: "cow:" + project.key,
              title: "Share tracked files in worktrees",
              description: "Use copy-on-write caches for new native worktrees.",
            },
            view.switch({
              key: "cow-switch:" + project.key,
              label: "Share tracked files in worktrees for " + project.name,
              checked: settings.worktreeCopyOnWrite,
              disabled: Boolean(busy),
              onChange: (/** @type {any} */ event) =>
                void setProject(project, "worktreeCopyOnWrite", event?.checked === true),
            }),
          ),
          view.settingsRow(
            {
              id: "limit:" + project.key,
              title: "Project concurrency limit",
              description:
                "Maximum active and queued task capacity for this project. Blank uses the inherited limit.",
            },
            view.button({
              text: settings.limit === null ? "Inherited" : String(settings.limit),
              variant: "outline",
              disabled: Boolean(busy),
              onPress: async () => {
                const value = await promptNullableNumber(
                  "Project concurrency limit",
                  settings.limit,
                  1,
                  2147483647,
                  true,
                )
                if (value !== undefined) void setProject(project, "limit", value)
              },
            }),
          ),
          view.settingsRow(
            {
              id: "weight:" + project.key,
              title: "Dispatch weight",
              description: "Relative share of global capacity for this project.",
            },
            view.button({
              text: String(settings.weight),
              variant: "outline",
              disabled: Boolean(busy),
              onPress: async () => {
                const value = await promptNullableNumber(
                  "Dispatch weight",
                  settings.weight,
                  0.000001,
                  Number.MAX_SAFE_INTEGER,
                  false,
                )
                if (value !== undefined) void setProject(project, "weight", value)
              },
            }),
          ),
          view.settingsRow(
            {
              id: "spend:" + project.key,
              title: "Spend ceiling",
              description: "Optional token ceiling for project work. Blank clears the override.",
            },
            view.button({
              text:
                settings.spendCeilingTokens === null
                  ? "Unlimited"
                  : String(settings.spendCeilingTokens),
              variant: "outline",
              disabled: Boolean(busy),
              onPress: async () => {
                const value = await promptNullableNumber(
                  "Spend ceiling tokens",
                  settings.spendCeilingTokens,
                  1,
                  2147483647,
                  true,
                )
                if (value !== undefined) void setProject(project, "spendCeilingTokens", value)
              },
            }),
          ),
          view.settingsRow(
            {
              id: "merge-method:" + project.key,
              title: "Fallback merge method",
              description: "Used by runtime delivery when GitHub auto-merge is unavailable.",
            },
            view.select({
              key: "merge-method-select:" + project.key,
              label: "Fallback merge method for " + project.name,
              value: review.autoMergeMethod || "default",
              options: [
                { value: "default", label: "Repository default" },
                { value: "merge", label: "Merge commit" },
                { value: "squash", label: "Squash" },
                { value: "rebase", label: "Rebase" },
              ],
              disabled: Boolean(busy),
              onChange: (/** @type {any} */ event) => {
                if (!event?.value) return
                const { autoMergeMethod: _old, ...withoutMethod } = review
                void setProject(
                  project,
                  "repositoryReview",
                  event.value === "default"
                    ? withoutMethod
                    : { ...review, autoMergeMethod: event.value },
                )
              },
            }),
          ),
          view.settingsRow(
            {
              id: "approvals:" + project.key,
              title: "Required human approvals",
              description: "Minimum approvals before delivery can merge.",
            },
            view.button({
              text: String(review.requiredHumanApprovals ?? 0),
              variant: "outline",
              disabled: Boolean(busy),
              onPress: async () => {
                const value = await promptNumber(
                  "Required human approvals",
                  review.requiredHumanApprovals ?? 0,
                  0,
                  50,
                )
                if (value !== undefined)
                  void setReviewField(project, "requiredHumanApprovals", value)
              },
            }),
          ),
          view.settingsRow(
            {
              id: "reviewers:" + project.key,
              title: "Reviewer apps",
              description: "GitHub app logins to mention when an automatic review is missing.",
            },
            view.button({
              text: (review.reviewMentionApps || []).length
                ? review.reviewMentionApps
                    .map((/** @type {string} */ item) => "@" + item)
                    .join(", ")
                : "Not configured",
              variant: "outline",
              disabled: Boolean(busy),
              onPress: () =>
                void editReviewList(
                  project,
                  "reviewMentionApps",
                  "Reviewer apps",
                  review.reviewMentionApps || [],
                ),
            }),
          ),
          view.settingsRow(
            {
              id: "comment-confidence:" + project.key,
              title: "Comment skip confidence",
              description:
                "Minimum confidence for suppressing informational PR feedback; blank disables classification.",
            },
            view.button({
              text:
                review.commentSkipConfidence === null || review.commentSkipConfidence === undefined
                  ? "Disabled"
                  : String(review.commentSkipConfidence),
              variant: "outline",
              disabled: Boolean(busy),
              onPress: async () => {
                const value = await promptNullableNumber(
                  "Comment skip confidence",
                  review.commentSkipConfidence,
                  0.5,
                  1,
                  false,
                )
                if (value !== undefined)
                  void setReviewField(project, "commentSkipConfidence", value)
              },
            }),
          ),
          view.settingsRow(
            {
              id: "draft-checks:" + project.key,
              title: "Draft checks",
              description: "GitHub Actions jobs that must pass while a PR is still a draft.",
            },
            view.button({
              text: (review.draftChecks || []).length ? review.draftChecks.join(", ") : "None",
              variant: "ghost",
              disabled: Boolean(busy),
              onPress: () =>
                void editReviewList(
                  project,
                  "draftChecks",
                  "Draft checks",
                  review.draftChecks || [],
                ),
            }),
          ),
          view.settingsRow(
            {
              id: "retry-jobs:" + project.key,
              title: "Retry test jobs",
              description: "Jobs the runtime retries before waking the Architect.",
            },
            view.button({
              text: (review.retryTestJobs || []).length ? review.retryTestJobs.join(", ") : "None",
              variant: "ghost",
              disabled: Boolean(busy),
              onPress: () =>
                void editReviewList(
                  project,
                  "retryTestJobs",
                  "Retry test jobs",
                  review.retryTestJobs || [],
                ),
            }),
          ),
        ]),
        view.settingsRow(
          {
            id: "verification-summary:" + project.key,
            title: "Verification profile",
            description:
              project.profile.state === "active"
                ? "Saved source checks are available in LAZERS Verification."
                : "No saved verification profile yet.",
          },
          view.row({ ...row, wrap: true }, [
            view.text(
              project.profile.state === "active"
                ? "Active revision " + (project.profile.revision || "?")
                : "Not configured",
              muted,
            ),
            view.button({
              text: "Open verification",
              variant: "ghost",
              onPress: () => Layout.OpenSettings("verification"),
            }),
          ]),
        ),
      ],
    )
  }

  /** @param {any} view */
  function globalControls(view) {
    const settings = data?.globalSettings || {}
    const pause = data?.globalPause
    const timing = [
      ["reviewPollSeconds", "Review poll", settings.reviewPollSeconds],
      ["reviewDiscoverySeconds", "Review discovery", settings.reviewDiscoverySeconds],
      ["reviewMissingGraceSeconds", "Missing-review grace", settings.reviewMissingGraceSeconds],
      ["reviewDebounceSeconds", "Review debounce", settings.reviewDebounceSeconds],
    ]
    return view.col({ key: "global-controls", w: "full", gap: 8 }, [
      view.row(row, [
        view.col({ grow: 1, minW: 0, gap: 3 }, [
          view.text("Runtime and review", { size: 13, weight: "semibold" }),
          view.text(
            pause ? "All project dispatch is paused: " + pause.reason : "Dispatch is active.",
            muted,
          ),
        ]),
        view.button({
          text: pause ? "Resume all" : "Pause all",
          variant: pause ? "outline" : "ghost",
          disabled: Boolean(busy),
          onPress: async () => {
            const reason = pause
              ? ""
              : await Dialog.PromptAsync({
                  title: "Pause all projects",
                  placeholder: "Why should dispatch pause?",
                })
            if (!pause && (reason === null || reason === undefined)) return
            void write(
              "lz.projects",
              "setPause",
              { scope: { kind: "global" }, paused: !pause, ...(pause ? {} : { reason }) },
              pause ? "resume-all" : "pause-all",
            )
          },
        }),
      ]),
      view.col({ gap: 5, px: 10, py: 8, radius: 5, fill: "surface-1" }, [
        view.text("Decision engine", { size: 12, weight: "semibold" }),
        view.text(
          "Model " +
            (settings.decisionModel?.kind === "architect"
              ? "Architect"
              : settings.decisionModel?.providerID + "/" + settings.decisionModel?.modelID),
          muted,
        ),
        view.text("Slicer " + settings.decisionSlicer, muted),
        view.row({ ...row, wrap: true }, [
          view.button({
            text: "Decision model",
            variant: "ghost",
            disabled: Boolean(busy),
            onPress: async () => {
              const choice = await Dialog.SelectAsync({
                title: "Decision model",
                options: [
                  {
                    value: "architect",
                    label: "Architect",
                    description: "Use the project's Architect route",
                  },
                  {
                    value: "external",
                    label: "External model",
                    description: "Enter a provider and model ID",
                  },
                ],
              })
              if (!choice) return
              if (choice === "architect")
                return void setGlobal("decisionModel", { kind: "architect" })
              const providerID = await Dialog.PromptAsync({
                title: "Decision provider",
                placeholder: "openai",
              })
              if (!providerID) return
              const modelID = await Dialog.PromptAsync({
                title: "Decision model ID",
                placeholder: "model-name",
              })
              if (modelID)
                void setGlobal("decisionModel", {
                  kind: "external",
                  providerID: providerID.trim(),
                  modelID: modelID.trim(),
                })
            },
          }),
          view.button({
            text: "Slicer",
            variant: "ghost",
            disabled: Boolean(busy),
            onPress: async () => {
              const value = await Dialog.SelectAsync({
                title: "Decision slicer",
                options: [
                  { value: "windows", label: "Windows" },
                  { value: "whole", label: "Whole" },
                  { value: "pre-slice", label: "Pre-slice" },
                  { value: "uncertainty", label: "Uncertainty" },
                ],
              })
              if (value) void setGlobal("decisionSlicer", value)
            },
          }),
        ]),
      ]),
      view.col({ gap: 5, px: 10, py: 8, radius: 5, fill: "surface-1" }, [
        view.text("Review timing (seconds)", { size: 12, weight: "semibold" }),
        ...timing.map(([name, label, value]) =>
          view.row({ ...row, key: "timing:" + name }, [
            view.text(label, { ...body, grow: 1 }),
            view.text(String(value), muted),
            view.button({
              text: "Change",
              variant: "ghost",
              disabled: Boolean(busy),
              onPress: async () => {
                const next = await promptNumber(
                  label,
                  value,
                  name === "reviewPollSeconds" ? 1 : 0,
                  2147483,
                )
                if (next !== undefined) void setGlobal(name, next)
              },
            }),
          ]),
        ),
      ]),
    ])
  }

  /** @param {any} view */
  function capacityView(view) {
    const project = data?.projects?.find(
      (/** @type {any} */ item) => item.key === selectedProjectKey,
    )
    if (!project || !capacity)
      return view.text("Select a loaded project to inspect capacity.", muted)
    const globalSettings = data?.globalSettings || {}
    return view.col({ key: "capacity", gap: 5, px: 10, py: 8, radius: 5, fill: "surface-1" }, [
      view.text("Capacity · " + project.code, { size: 12, weight: "semibold" }),
      globalCapacity
        ? view.text(
            "Global effective " +
              (globalCapacity.effectiveLimit ?? "unlimited") +
              " · active " +
              globalCapacity.active +
              " · queued " +
              globalCapacity.queued,
            muted,
          )
        : null,
      view.text(
        "Effective " +
          (capacity.effectiveLimit ?? "unlimited") +
          " · active " +
          capacity.active +
          " · queued " +
          capacity.queued +
          " · blocked " +
          capacity.blocked,
        muted,
      ),
      view.text(
        "Project limit " +
          (project.settings.limit ?? "unlimited") +
          " · remaining " +
          (capacity.remaining ?? "unlimited"),
        muted,
      ),
      view.settingsList({ key: "capacity-global-controls" }, [
        view.settingsRow(
          {
            id: "global-capacity",
            title: "Global total",
            description: "Maximum active and queued work across all LAZERS projects.",
          },
          view.button({
            text:
              globalSettings.globalSlots === null
                ? "Unlimited"
                : String(globalSettings.globalSlots),
            variant: "outline",
            disabled: Boolean(busy),
            onPress: async () => {
              const value = await promptNullableNumber(
                "Global capacity limit",
                globalSettings.globalSlots,
                1,
                2147483647,
                true,
              )
              if (value !== undefined) void setCapacity({ kind: "global" }, "globalSlots", value)
            },
          }),
        ),
        view.settingsRow(
          {
            id: "root-default-capacity",
            title: "Default branch-root limit",
            description: "Default ceiling for each native branch root; blank clears the default.",
          },
          view.button({
            text:
              globalSettings.rootSlots === null ? "Unlimited" : String(globalSettings.rootSlots),
            variant: "outline",
            disabled: Boolean(busy),
            onPress: async () => {
              const value = await promptNullableNumber(
                "Default branch-root limit",
                globalSettings.rootSlots,
                1,
                2147483647,
                true,
              )
              if (value !== undefined) void setCapacity({ kind: "global" }, "rootSlots", value)
            },
          }),
        ),
        view.settingsRow(
          {
            id: "root-override-capacity",
            title: "Branch-root override",
            description: "Set or clear a physical branch-root limit for this project.",
          },
          view.button({
            text: "Set path…",
            variant: "ghost",
            disabled: Boolean(busy),
            onPress: async () => {
              const rootKey = await Dialog.PromptAsync({
                title: "Branch-root path",
                placeholder: "/absolute/path/to/worktrees",
              })
              if (!rootKey?.trim()) return
              const value = await promptNullableNumber(
                "Branch-root limit",
                null,
                1,
                2147483647,
                true,
              )
              if (value !== undefined) void setRootCapacity(project.key, rootKey.trim(), value)
            },
          }),
        ),
      ]),
      view.row({ ...row, wrap: true }, [
        view.button({
          text: "Set project limit",
          variant: "ghost",
          disabled: Boolean(busy),
          onPress: async () => {
            const value = await promptNumber(
              "Project capacity limit",
              project.settings.limit ?? "",
              1,
              2147483647,
            )
            if (value !== undefined) void setProject(project, "limit", value)
          },
        }),
        view.button({
          text: "Clear project limit",
          variant: "ghost",
          disabled: Boolean(busy) || project.settings.limit === null,
          onPress: () => void setProject(project, "limit", null),
        }),
      ]),
    ])
  }

  /** @param {any} view */
  function retentionView(view) {
    if (!retention) return view.text("Retention status is loading…", muted)
    const last = retention.lastRun
      ? " · last run " + new Date(retention.lastRun.at).toLocaleDateString()
      : ""
    return view.col({ key: "retention", gap: 6, px: 10, py: 8, radius: 5, fill: "surface-1" }, [
      view.row(row, [
        view.col({ grow: 1, minW: 0, gap: 2 }, [
          view.text("Retention", { size: 12, weight: "semibold" }),
          view.text(
            "Automatic cleanup " +
              (retention.autoDays ? "after " + retention.autoDays + " days" : "off") +
              last,
            muted,
          ),
        ]),
        view.button({
          text: retention.autoDays ? "Disable auto" : "Enable " + retentionDays + "d auto",
          variant: "ghost",
          disabled: Boolean(busy),
          onPress: () =>
            void write(
              "lz.retention",
              "setAuto",
              { days: retention.autoDays ? null : retentionDays },
              "retention",
            ),
        }),
      ]),
      view.text(
        "Stored " + retention.fileBytes + " bytes · superseded rows " + retention.superseded.rows,
        muted,
      ),
      view.settingsList({ key: "retention-controls" }, [
        view.settingsRow(
          {
            id: "retention-window",
            title: "Retire history older than",
            description: "Finished work only; protected active and recent records stay.",
          },
          view.button({
            text: retentionDays + " days",
            variant: "outline",
            disabled: Boolean(busy),
            onPress: async () => {
              const choice = await Dialog.SelectAsync({
                title: "Retention window",
                options: [7, 14, 30, 60, 90]
                  .map((days) => ({ value: String(days), label: days + " days" }))
                  .concat([{ value: "custom", label: "Custom…" }]),
              })
              if (!choice) return
              if (choice === "custom") {
                const value = await promptNullableNumber(
                  "Retention days",
                  retentionDays,
                  1,
                  3650,
                  true,
                )
                if (value !== undefined && value !== null) retentionDays = value
              } else retentionDays = Number(choice)
              retentionPreview = undefined
              changed.Fire()
            },
          }),
        ),
      ]),
      view.row({ ...row, wrap: true }, [
        view.button({
          text: "Preview " + retentionDays + " days",
          variant: "outline",
          disabled: Boolean(busy),
          onPress: async () => {
            try {
              const target = session
              if (!target) return
              const preview = await rpc(target, "lz.retention", "preview", { days: retentionDays })
              retentionPreview = preview
              notice =
                "Preview: " + preview.rows + " rows / " + preview.bytes + " bytes can be retired."
              changed.Fire()
            } catch (cause) {
              error = String(cause instanceof Error ? cause.message : cause)
              changed.Fire()
            }
          },
        }),
        view.button({
          text: "Retire " + retentionDays + " days",
          variant: "ghost",
          disabled: Boolean(busy),
          onPress: () => void retireRetention(),
        }),
      ]),
      retentionPreview
        ? view.col(
            { key: "retention-preview", gap: 3, px: 8, py: 6, radius: 4, fill: "surface-2" },
            [
              view.text(
                "Preview · " +
                  retentionPreview.rows +
                  " rows · " +
                  retentionPreview.bytes +
                  " bytes",
                body,
              ),
              view.text(
                "Protected: " +
                  (retentionPreview.protected
                    .filter((/** @type {any} */ item) => item.count > 0)
                    .map((/** @type {any} */ item) => item.count + " " + item.noun)
                    .join(", ") || "none"),
                muted,
              ),
              view.text(
                "Worktrees: " +
                  retentionPreview.worktrees.filter(
                    (/** @type {any} */ item) => item.action === "remove",
                  ).length +
                  " removable · " +
                  retentionPreview.worktrees.filter(
                    (/** @type {any} */ item) => item.action === "keep",
                  ).length +
                  " kept",
                muted,
              ),
            ],
          )
        : null,
    ])
  }

  /** @param {string} raw */
  function inspectorBridgeURL(raw) {
    if (!/^wss?:\/\/[^/\s?#]+[^\s]*$/i.test(raw)) return undefined
    return raw.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:")
  }

  async function startInspector() {
    const target = session
    const taskReference = inspectorTaskReference.trim()
    const relayURL = inspectorRelayURL.trim()
    if (!target || !taskReference) {
      error = "Enter a task ID or task reference before starting the watcher."
      changed.Fire()
      return
    }
    if (!inspectorBridgeURL(relayURL)) {
      error = "Relay URL must use ws:// or wss://."
      changed.Fire()
      return
    }
    if (busy || !Server.CanWrite()) return
    busy = "inspector"
    error = ""
    notice = ""
    changed.Fire()
    try {
      const result = await rpc(
        target,
        "lazers.inspector",
        "start",
        { sessionID: target.id, taskReference, relayURL },
        30,
      )
      if (target !== session || task.signal.aborted) return
      inspectorStatus = result
      notice = result?.enabled ? "Stately watcher started." : ""
      await refreshInspector(target)
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (target === session && !task.signal.aborted) {
        busy = ""
        changed.Fire()
      }
    }
  }

  async function stopInspector() {
    const target = session
    if (!target || busy || !Server.CanWrite()) return
    busy = "inspector"
    error = ""
    notice = ""
    changed.Fire()
    try {
      const result = await rpc(target, "lazers.inspector", "stop", { sessionID: target.id }, 30)
      if (target !== session || task.signal.aborted) return
      inspectorStatus = result
      notice = "Stately watcher stopped."
      await refreshInspector(target)
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (target === session && !task.signal.aborted) {
        busy = ""
        changed.Fire()
      }
    }
  }

  /** @param {any} view */
  function developerView(view) {
    const status = inspectorStatus || {}
    const enabled = status.enabled === true
    const taskReference = enabled ? status.taskRef || status.taskReference : inspectorTaskReference
    const relayURL = enabled ? status.relayURL : inspectorRelayURL
    const bridgeURL = inspectorBridgeURL(relayURL)
    const description =
      status.error ||
      (status.connection === "connecting"
        ? "Connecting to relay…"
        : status.connection === "running"
          ? "Connected · watching task"
          : "Stopped")
    return view.col({ key: "developer-section", w: "full", gap: 8 }, [
      view.row(row, [
        view.text("Developer", { size: 13, weight: "semibold" }),
        view.box({ grow: 1 }),
        view.button({
          text: "Refresh status",
          variant: "ghost",
          disabled: Boolean(busy),
          onPress: async () => {
            if (session) await refreshInspector(session)
            changed.Fire()
          },
        }),
      ]),
      view.text(
        "Monitor task state transitions in Stately. Only machine state and event data is sent.",
        muted,
      ),
      view.settingsList({ key: "developer-inspector-settings" }, [
        view.settingsRow(
          {
            id: "stately-watcher",
            title: "Stately watcher",
            description,
          },
          view.switch({
            key: "stately-watcher-switch",
            label: "Enable Stately watcher",
            checked: enabled,
            disabled: Boolean(busy) || !session || !Server.CanWrite(),
            onChange: (/** @type {any} */ event) =>
              event?.checked === true ? void startInspector() : void stopInspector(),
          }),
        ),
        view.settingsRow(
          {
            id: "stately-task",
            title: "Task to inspect",
            description: "Use a durable task ID or an unambiguous task reference.",
          },
          view.button({
            text: taskReference || "Choose task…",
            variant: "outline",
            disabled: Boolean(busy) || enabled,
            onPress: async () => {
              const value = await Dialog.PromptAsync({
                title: "Task to inspect",
                initial: taskReference,
                placeholder: "PROJ-20 or task UUID",
              })
              if (value === null || value === undefined) return
              inspectorTaskReference = value.trim()
              changed.Fire()
            },
          }),
        ),
        view.settingsRow(
          {
            id: "stately-relay",
            title: "Relay WebSocket",
            description: "The ws:// or wss:// endpoint used by the watcher.",
          },
          view.button({
            text: relayURL || "Not configured",
            variant: "outline",
            disabled: Boolean(busy) || enabled,
            onPress: async () => {
              const value = await Dialog.PromptAsync({
                title: "Stately relay WebSocket",
                initial: relayURL,
                placeholder: "wss://lazers-stately.localhost:1355",
              })
              if (value === null || value === undefined) return
              inspectorRelayURL = value.trim()
              error = inspectorBridgeURL(inspectorRelayURL)
                ? ""
                : "Relay URL must use ws:// or wss://."
              changed.Fire()
            },
          }),
        ),
        view.settingsRow(
          {
            id: "stately-open",
            title: "Open Stately Inspector",
            description: bridgeURL
              ? "Opens the HTTP(S) bridge derived from the configured WebSocket relay."
              : "Enter a valid ws:// or wss:// relay URL first.",
          },
          view.button({
            text: "Open Inspector",
            variant: "ghost",
            disabled: !bridgeURL,
            onPress: () => {
              if (bridgeURL) System.OpenExternal(bridgeURL)
            },
          }),
        ),
      ]),
      view.col({ key: "stately-help", gap: 3, px: 10, py: 8, radius: 5, fill: "surface-1" }, [
        view.text("Start the relay if the watcher reports it is unavailable", {
          size: 12,
          weight: "semibold",
        }),
        view.text("bunx --package opencode-lazers lazers-stately", {
          ...muted,
          mono: true,
        }),
        view.text("Then set the relay WebSocket above and enable the watcher again.", muted),
      ]),
    ])
  }

  /** @param {any} view */
  function render(view) {
    const projects = data?.projects || []
    return view.col(
      {
        key: "lazers-settings",
        w: "full",
        h: "full",
        minH: 0,
        minW: 0,
        scrollY: true,
        gap: 16,
        px: 20,
        py: 16,
      },
      [
        view.row(row, [
          view.col({ grow: 1, minW: 0, gap: 3 }, [
            view.text("Projects", { size: 14, weight: "semibold" }),
          ]),
          view.button({
            text: busy === "refresh" ? "Refreshing…" : "Refresh",
            variant: "ghost",
            disabled: !session || Boolean(busy),
            onPress: () => void refresh(),
          }),
        ]),
        !session ? view.text("Open a project session to edit LAZERS settings.", muted) : null,
        error
          ? view.col(
              { key: "settings-error", gap: 5, px: 12, py: 10, radius: 6, fill: "surface-1" },
              [
                view.text("Settings unavailable", { ...body, color: "status-danger" }),
                view.text(error, muted),
                view.button({ text: "Retry", variant: "outline", onPress: () => void refresh() }),
              ],
            )
          : null,
        notice ? view.text(notice, { ...muted, color: "status-success" }) : null,
        data
          ? view.col({ key: "projects-section", w: "full", gap: 8 }, [
              ...projects
                .slice(0, 100)
                .map((/** @type {any} */ project) => projectCard(view, project)),
              projects.length === 0 ? view.text("No LAZERS projects are registered.", muted) : null,
            ])
          : null,
        data
          ? view.col({ key: "capacity-section", w: "full", gap: 8 }, [
              view.row(row, [
                view.text("Capacity", { size: 13, weight: "semibold" }),
                view.button({
                  text: "Select project",
                  variant: "ghost",
                  disabled: Boolean(busy) || projects.length === 0,
                  onPress: async () => {
                    const key = await Dialog.SelectAsync({
                      title: "Capacity project",
                      options: projects.slice(0, 100).map((/** @type {any} */ item) => ({
                        value: item.key,
                        label: item.name || item.code,
                        description: item.code,
                      })),
                    })
                    if (key) await selectProject(key)
                  },
                }),
              ]),
              capacityView(view),
            ])
          : null,
        data ? globalControls(view) : null,
        models ? modelsView(view) : null,
        retentionView(view),
      ],
    )
  }

  function selectedSession() {
    const next = currentSession()
    if (next) return next
    return undefined
  }

  Sessions.RoutedChanged.Connect(() => {
    if (used || developerUsed) useSession(selectedSession())
  })

  ctx.AddSettingsPage({
    id: "lazers",
    title: "LAZERS",
    description: "Project workflow, review and retention settings.",
    icon: "settings-gear",
    render: (view) => {
      if (!used) {
        used = true
        task.defer(() => {
          const next = selectedSession()
          if (
            session &&
            next &&
            session.id === next.id &&
            session.serverId === next.serverId &&
            session.directory === next.directory
          )
            void refresh()
          else useSession(next)
        })
      }
      return view.Memo("lazers-settings", String(changed.Version()), () => render(ui))
    },
  })
  ctx.AddSettingsPage({
    id: "developer",
    title: "LAZERS Developer",
    description: "Connect Stately to inspect live task state transitions.",
    icon: "code",
    render: (view) => {
      if (!developerUsed) {
        developerUsed = true
        task.defer(() => {
          const next = selectedSession()
          if (
            next &&
            session?.id === next.id &&
            session.serverId === next.serverId &&
            session.directory === next.directory
          )
            void refreshInspector(next).then(() => changed.Fire())
          else useSession(next)
        })
      }
      return view.Memo("lazers-developer", String(changed.Version()), () =>
        ui.col(
          {
            key: "lazers-developer-settings",
            w: "full",
            h: "full",
            minW: 0,
            minH: 0,
            scrollY: true,
            px: 20,
            py: 16,
            gap: 12,
          },
          [
            !session ? ui.text("Open a project session to monitor its tasks.", muted) : null,
            error ? ui.text(error, { ...muted, color: "status-danger" }) : null,
            notice ? ui.text(notice, { ...muted, color: "status-success" }) : null,
            developerView(ui),
          ],
        ),
      )
    },
  })
  ctx.AddCommand({
    id: "lazers-developer",
    title: "LAZERS: Developer settings",
    run: () => Layout.OpenSettings("developer"),
  })
  ctx.AddCommand({
    id: "lazers-settings",
    title: "LAZERS: Settings",
    run: () => Layout.OpenSettings("lazers"),
  })
}

module.exports = { registerSettings }
