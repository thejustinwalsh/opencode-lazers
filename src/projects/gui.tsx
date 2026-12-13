import { Plugin, Style, bindPlugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, For, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { JSX } from "solid-js"
import { Label } from "../details/components.tsx"
import { SettingLabel, settingLabelStyles } from "../settings-label.tsx"
import {
  RepositoryReviewSchema,
  defaultCommentSkipConfidence,
  projectSettingDefs,
  reviewTimingDefs,
  type ReviewTiming,
} from "./setting-schemas.ts"
import { Projects } from "./contract.ts"
import type { ProjectScope, ProjectsListing, ProjectsOutcome, ProjectView } from "./contract.ts"
import { VerificationGroup, verificationStyles } from "./profile-gui.tsx"
import { globalViewOf, projectViewOf } from "./overview-view.ts"
import { Streams } from "../streams/contract.ts"
import { createStream, rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import { projectsRefs } from "../streams/sources/projects-ref.ts"
import { SLICER_CHOICES, planningSettingsView } from "../planning/settings-view.ts"

type Ctx = Parameters<Plugin.Setup>[0]
/** Rows the projects window starts with; it doubles while rows remain after it (3 live). */
const FIRST_WINDOW = 16

const scopeKey = (scope: ProjectScope) => (scope.kind === "global" ? "global" : scope.key)

type PlanWorkspaceMode = ProjectView["settings"]["planWorkspaceMode"]
/** The plan workspace modes in the per-project select, default first: isolated is the PR-based workflow. */
const WORKSPACE_MODE_CHOICES: readonly { value: PlanWorkspaceMode; label: string }[] = [
  { value: "isolated", label: "Isolated" },
  { value: "shared", label: "Shared" },
]

/** A number field that saves as the owner types: a valid number stores it, an empty field clears it. */
function parseField(text: string, whole: boolean): { value: number | null } | { error: string } {
  const trimmed = text.trim()
  if (!trimmed) return { value: null }
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0 || (whole && !Number.isInteger(value)))
    return { error: whole ? "Enter a whole number of 1 or more." : "Enter a number above 0." }
  return { value }
}

/**
 * The minimum-approvals draft as the text to save. Unlike `parseField`, an empty field is not a
 * clear: `Number("")` is 0, which would silently relax the review rules, so a cleared draft answers
 * with an error and the saved count stands until a value is entered. A typed 0 is intentional.
 */
function approvalsField(
  draft: string | undefined,
  saved: number,
): { value: string } | { error: string } {
  if (draft === undefined) return { value: String(saved) }
  if (!draft.trim()) return { error: "Enter a whole number of 0 to 50." }
  return { value: draft }
}

/**
 * The Projects section of the LAZERS settings page: dispatch pause for all projects and for each
 * one, a project's code, and its limit, weight and spend ceiling. The rows are two streams over
 * the stored overview (`projects.list`, `projects.global`), so a write shows when it is stored
 * and an idle page reads nothing.
 */
export function setupProjects(ctx: Ctx) {
  const Ui = ctx.ui
  ctx.add(Style, `${settingLabelStyles}\n${projectsStyles}\n${verificationStyles}`)

  const Section = bindPlugin(() => {
    const [listing, setListing] = createStore<{ value?: ProjectsListing }>({})
    const [unreachable, setUnreachable] = createSignal(false)
    /** A refused write by row key (`global` for the header), shown beside the control. */
    const [refusals, setRefusals] = createSignal<Record<string, string>>({})
    const [drafts, setDrafts] = createSignal<Record<string, string>>({})

    const signal = () => AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)])
    const transport = rpcStreamsTransport(
      () => ctx.client.rpc(Streams) as unknown as StreamsRpc,
      ctx.signal,
    )
    const [window, setWindow] = createSignal(FIRST_WINDOW)
    const list = createStream(transport, projectsRefs.list, () => ({
      filter: {},
      order: "registry",
      window: window(),
    }))
    const global = createStream(transport, projectsRefs.global, () => ({
      filter: {},
      order: "key",
      window: 1,
    }))
    createEffect(() => {
      if (list.loaded() && list.after() !== 0) setWindow((current) => current * 2)
    })
    createEffect(() => {
      setUnreachable(Boolean(list.error() ?? global.error()))
      const head = global.items()[0]
      if (!list.loaded() || !global.loaded() || !head) return
      // Reconciled by key: a project's row keeps its identity, focus and unsent drafts.
      const next: ProjectsListing = {
        projects: list.items().map((row) => projectViewOf(row)),
        ...globalViewOf(head),
      }
      setListing("value", reconcile(next, { key: "key", merge: true }))
    })

    const setDraft = (id: string, text: string | undefined) =>
      setDrafts((all) => {
        const { [id]: _removed, ...rest } = all
        return text === undefined ? rest : { ...rest, [id]: text }
      })
    const refuse = (id: string, message: string | undefined) =>
      setRefusals((all) => {
        const { [id]: _removed, ...rest } = all
        return message === undefined ? rest : { ...rest, [id]: message }
      })
    /** Runs a write and shows a refusal beside `id`; the stored result arrives on the stream. */
    const write = async (id: string, call: () => Promise<ProjectsOutcome>) => {
      try {
        const outcome = await call()
        refuse(id, outcome.ok ? undefined : outcome.message)
        return outcome.ok
      } catch {
        refuse(id, "Could not save. Try again.")
        return false
      }
    }
    const setPause = (scope: ProjectScope, paused: boolean, reason = "") =>
      write(scopeKey(scope), () =>
        ctx.client.rpc(Projects).setPause({ scope, paused, reason }, { signal: signal() }),
      )
    const setSetting = (scope: ProjectScope, name: string, value: boolean | number | null) =>
      write(scopeKey(scope), () =>
        ctx.client.rpc(Projects).setSetting({ scope, name, value }, { signal: signal() }),
      )

    /** A switch that asks for an optional reason before it pauses. */
    const PauseSwitch = (props: {
      label: string
      paused: boolean
      onPause: (reason: string) => void
      onResume: () => void
    }) => {
      const [asking, setAsking] = createSignal(false)
      const [reason, setReason] = createSignal("")
      const confirm = () => {
        props.onPause(reason().trim())
        setAsking(false)
        setReason("")
      }
      return (
        <div class="lazers-projects-controls">
          <Show when={asking()}>
            <Ui.TextInput
              label={`Reason to ${props.label.toLowerCase()}`}
              class="lazers-projects-reason"
              value={reason()}
              onInput={setReason}
              onSubmit={confirm}
            />
            <Ui.Button size="small" onClick={confirm}>
              Pause
            </Ui.Button>
            <Ui.Button size="small" variant="ghost" onClick={() => setAsking(false)}>
              Cancel
            </Ui.Button>
          </Show>
          <Ui.Switch
            label={props.label}
            hideLabel
            checked={props.paused || asking()}
            onChange={(on) => {
              if (on) setAsking(true)
              else if (asking()) setAsking(false)
              else props.onResume()
            }}
          />
        </div>
      )
    }

    const Field = (props: {
      scope: ProjectScope
      name: string
      caption: string
      label: string
      value: number | null
      whole: boolean
    }) => {
      const id = () => `${scopeKey(props.scope)}:${props.name}`
      return (
        <label class="lazers-projects-field">
          <span>{props.caption}</span>
          <span class="lazers-projects-number">
            <Ui.TextInput
              label={props.label}
              class="lazers-settings-number"
              value={drafts()[id()] ?? (props.value === null ? "" : String(props.value))}
              onInput={(text) => {
                setDraft(id(), text)
                const parsed = parseField(text, props.whole)
                if ("error" in parsed) return refuse(scopeKey(props.scope), parsed.error)
                void setSetting(props.scope, props.name, parsed.value).then((ok) => {
                  if (ok && parsed.value === null) setDraft(id(), undefined)
                })
              }}
            />
          </span>
        </label>
      )
    }

    const PauseNote = (props: { pause: { reason: string; by: string } }) => (
      <span class="lazers-projects-note">
        {[props.pause.by, props.pause.reason].filter(Boolean).join(" · ")}
      </span>
    )

    const Row = (props: { project: ProjectView }) => {
      const scope = (): ProjectScope => ({ kind: "project", key: props.project.key })
      const codeID = () => `${props.project.key}:code`
      const code = () => drafts()[codeID()] ?? props.project.code
      const saveCode = async () => {
        const next = code().trim()
        if (next === props.project.code) return setDraft(codeID(), undefined)
        await write(props.project.key, () =>
          ctx.client
            .rpc(Projects)
            .setCode({ key: props.project.key, code: next }, { signal: signal() }),
        )
        // A refused code is dropped with the draft: the stored code stays and the refusal shows.
        setDraft(codeID(), undefined)
      }
      return (
        <Ui.SettingsRow
          title={
            <span class="lazers-projects-title">
              <Ui.TextInput
                label={`Code of ${props.project.name}`}
                class="lazers-projects-code"
                value={code()}
                onInput={(text) => setDraft(codeID(), text)}
                onSubmit={() => void saveCode()}
              />
              <span class="lazers-projects-name">{props.project.name}</span>
              <Show when={props.project.pause}>
                <Label tone="warning">Paused</Label>
              </Show>
              <Show when={props.project.architectContact}>
                <Label tone="warning">Architect wakes paused</Label>
              </Show>
              <Show when={!props.project.loaded}>
                <Label tone="neutral">Not loaded</Label>
              </Show>
            </span>
          }
          description={
            <span class="lazers-projects-detail">
              <For each={props.project.checkouts}>
                {(path) => <span class="lazers-projects-path">{path}</span>}
              </For>
              <Show when={props.project.pause}>{(pause) => <PauseNote pause={pause()} />}</Show>
              <Show when={props.project.architectContact}>
                {(contact) => (
                  <span>
                    Task and review notices stay queued until Architect contact resumes.
                    {contact().reason ? ` ${contact().reason}` : ""}
                  </span>
                )}
              </Show>
              <Show when={refusals()[props.project.key]}>
                {(message) => (
                  <span class="lazers-projects-refusal" role="alert">
                    {message()}
                  </span>
                )}
              </Show>
              <span class="lazers-projects-fields">
                <Field
                  scope={scope()}
                  name="limit"
                  caption="Limit"
                  label={`Limit of ${props.project.name}`}
                  value={props.project.settings.limit}
                  whole
                />
                <Field
                  scope={scope()}
                  name="weight"
                  caption="Weight"
                  label={`Weight of ${props.project.name}`}
                  value={props.project.settings.weight}
                  whole={false}
                />
                <Field
                  scope={scope()}
                  name="spendCeilingTokens"
                  caption="Spend ceiling"
                  label={`Spend ceiling of ${props.project.name}`}
                  value={props.project.settings.spendCeilingTokens}
                  whole
                />
              </span>
            </span>
          }
        >
          <PauseSwitch
            label={`Pause ${props.project.name}`}
            paused={props.project.pause !== null}
            onPause={(reason) => void setPause(scope(), true, reason)}
            onResume={() => void setPause(scope(), false)}
          />
        </Ui.SettingsRow>
      )
    }

    const RepositoryReviewRow = (props: { project: ProjectView }) => {
      const settings = () =>
        props.project.settings.repositoryReview ?? projectSettingDefs.repositoryReview.builtIn
      const [count, setCount] = createSignal<string>()
      const [cutoff, setCutoff] = createSignal<string>()
      const savedCutoff = () =>
        settings().commentSkipConfidence === null
          ? ""
          : String(settings().commentSkipConfidence ?? defaultCommentSkipConfidence)
      const [jobs, setJobs] = createSignal<string>()
      const [draftJobs, setDraftJobs] = createSignal<string>()
      const [mentionApps, setMentionApps] = createSignal<string>()
      const savedMentionApps = () => settings().reviewMentionApps?.join(", ") ?? ""
      const save = async () => {
        const approvalsDraft = approvalsField(count(), settings().requiredHumanApprovals)
        if ("error" in approvalsDraft) return refuse(props.project.key, approvalsDraft.error)
        const approvals = approvalsDraft.value
        const names = jobs() ?? settings().retryTestJobs.join(", ")
        const draftNames = draftJobs() ?? settings().draftChecks?.join(", ") ?? ""
        const confidence = (cutoff() ?? savedCutoff()).trim()
        const mentions = mentionApps() ?? savedMentionApps()
        const policy = RepositoryReviewSchema.safeParse({
          ...settings(),
          requiredHumanApprovals: Number(approvals),
          commentSkipConfidence: confidence ? Number(confidence) : null,
          reviewMentionApps: mentions
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean),
          draftChecks: draftNames
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean),
          retryTestJobs: names
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean),
        })
        if (!policy.success) return refuse(props.project.key, policy.error.issues[0]?.message)
        if (
          await write(props.project.key, () =>
            ctx.client.rpc(Projects).setSetting(
              {
                scope: { kind: "project", key: props.project.key },
                name: "repositoryReview",
                value: policy.data,
              },
              { signal: signal() },
            ),
          )
        ) {
          if ((cutoff() ?? savedCutoff()).trim() === confidence) setCutoff(undefined)
          if ((count() ?? approvals) === approvals) setCount(undefined)
          if ((draftJobs() ?? draftNames) === draftNames) setDraftJobs(undefined)
          if ((jobs() ?? names) === names) setJobs(undefined)
          if ((mentionApps() ?? mentions) === mentions) setMentionApps(undefined)
        }
      }
      return (
        <Ui.SettingsRow
          title={`PR rules for ${props.project.name}`}
          description={
            <span class="lazers-projects-detail">
              <span>
                Set the minimum human approvals and the GitHub Actions test jobs to retry once
                before waking the Architect.
              </span>
              <span class="lazers-projects-fields">
                <label class="lazers-projects-field">
                  <span>Human approvals</span>
                  <span class="lazers-projects-number">
                    <Ui.TextInput
                      label="Minimum human approvals"
                      class="lazers-settings-number"
                      value={count() ?? String(settings().requiredHumanApprovals)}
                      onInput={setCount}
                      onSubmit={save}
                    />
                  </span>
                </label>
                <label class="lazers-projects-field">
                  <span>Required draft checks</span>
                  <span class="lazers-projects-names">
                    <Ui.TextInput
                      label="Required draft check names, separated by commas"
                      value={draftJobs() ?? settings().draftChecks?.join(", ") ?? ""}
                      onInput={setDraftJobs}
                      onSubmit={save}
                    />
                  </span>
                </label>
                <label class="lazers-projects-field">
                  <span>Test jobs</span>
                  <span class="lazers-projects-names">
                    <Ui.TextInput
                      label="Test jobs to retry, separated by commas"
                      value={jobs() ?? settings().retryTestJobs.join(", ")}
                      onInput={setJobs}
                      onSubmit={save}
                    />
                  </span>
                </label>
                <label class="lazers-projects-field">
                  <span>Mention review apps</span>
                  <span class="lazers-projects-names">
                    <Ui.TextInput
                      label="Review app GitHub logins to mention, separated by commas"
                      placeholder="@pullfrog"
                      value={mentionApps() ?? savedMentionApps()}
                      onInput={setMentionApps}
                      onSubmit={save}
                    />
                  </span>
                </label>
                <label class="lazers-projects-field">
                  <span>Comment skip confidence</span>
                  <span class="lazers-projects-number">
                    <Ui.TextInput
                      label="Comment skip confidence (0.5–1, blank to disable)"
                      value={cutoff() ?? savedCutoff()}
                      onInput={setCutoff}
                      onSubmit={save}
                    />
                  </span>
                </label>
              </span>
            </span>
          }
        >
          <div class="lazers-projects-controls">
            <Ui.Button
              size="small"
              disabled={
                count() === undefined &&
                jobs() === undefined &&
                draftJobs() === undefined &&
                mentionApps() === undefined &&
                cutoff() === undefined
              }
              onClick={save}
            >
              Save PR rules
            </Ui.Button>
          </div>
        </Ui.SettingsRow>
      )
    }

    const timingFields: ReadonlyArray<{ name: keyof ReviewTiming; label: string }> = [
      { name: "reviewDebounceSeconds", label: "Comment quiet period" },
      { name: "reviewPollSeconds", label: "Check GitHub every" },
      { name: "reviewDiscoverySeconds", label: "Initial reviewer discovery" },
      { name: "reviewMissingGraceSeconds", label: "Extra wait for missing reviewers or jobs" },
    ]
    const ReviewTimingRows = (props: { settings: ReviewTiming }) => (
      <For each={timingFields}>
        {({ name, label }) => {
          const [draft, setDraft] = createSignal<string>()
          const save = async () => {
            const text = draft()?.trim()
            if (text === undefined) return
            const value = text === "" ? null : Number(text)
            if (value !== null && !reviewTimingDefs[name].schema.safeParse(value).success)
              return refuse(
                name,
                name === "reviewPollSeconds"
                  ? "Enter a positive whole number of seconds."
                  : "Enter a nonnegative whole number of seconds.",
              )
            if (
              (await write(name, () =>
                ctx.client
                  .rpc(Projects)
                  .setSetting({ scope: { kind: "global" }, name, value }, { signal: signal() }),
              )) &&
              draft()?.trim() === text
            )
              setDraft(undefined)
          }
          return (
            <Ui.SettingsRow
              title={label}
              description={
                <Show when={refusals()[name]}>
                  {(message) => <span role="alert">{message()}</span>}
                </Show>
              }
            >
              <Ui.TextInput
                label={label + " in seconds"}
                class="lazers-settings-number"
                value={draft() ?? String(props.settings[name] ?? reviewTimingDefs[name].builtIn)}
                onInput={setDraft}
                onSubmit={save}
              />
              <span>seconds</span>
              <Ui.Button size="small" disabled={draft() === undefined} onClick={save}>
                Save
              </Ui.Button>
            </Ui.SettingsRow>
          )
        }}
      </For>
    )

    const PlanningRows = (props: { settings: ProjectsListing["globalSettings"] }) => {
      type Route = ProjectsListing["globalSettings"]["decisionModel"]
      const view = () =>
        planningSettingsView({
          decisionModel: props.settings.decisionModel,
          decisionSlicer: props.settings.decisionSlicer,
        })
      const [selecting, setSelecting] = createSignal(false)
      const routeKey = (route: Route) =>
        route.kind === "external" ? JSON.stringify([route.providerID, route.modelID]) : route.kind
      const chooseModel = async () => {
        if (selecting()) return
        setSelecting(true)
        refuse("planning", undefined)
        try {
          const catalog = await ctx.client.model
            .list({ types: ["decision"] }, { signal: signal() })
            .catch(() => undefined)
          if (ctx.signal.aborted) return
          if (!catalog) refuse("planning", "Could not load external decision models. Try again.")
          const options = [
            { title: "Architect decides", route: { kind: "architect" } satisfies Route },
            ...(catalog?.data ?? [])
              .filter((model) => model.enabled && model.type === "decision")
              .map((model) => ({
                title: model.name || model.id,
                group: String(model.providerID),
                description: model.id,
                route: {
                  kind: "external",
                  providerID: String(model.providerID),
                  modelID: model.id,
                } satisfies Route,
              })),
          ]
          const current = routeKey(props.settings.decisionModel)
          const chosen = await ctx.dialogs.select({
            title: "Choose a decision model",
            placeholder: "Search model name, provider, or ID",
            current,
            options: options.map(({ route, ...option }) => ({ ...option, value: routeKey(route) })),
          })
          const next = options.find(({ route }) => routeKey(route) === chosen)
          if (!next || chosen === routeKey(props.settings.decisionModel) || ctx.signal.aborted)
            return
          await write("planning", () =>
            ctx.client
              .rpc(Projects)
              .setSetting(
                { scope: { kind: "global" }, name: "decisionModel", value: next.route },
                { signal: signal() },
              ),
          )
        } catch {
          if (!ctx.signal.aborted)
            refuse("planning", "Could not open the decision model picker. Try again.")
        } finally {
          setSelecting(false)
        }
      }
      return (
        <>
          <Ui.SettingsRow
            title={<SettingLabel name="Decision model" hint="sizes each ask for the Architect" />}
            description={
              <span class="lazers-projects-detail">
                <Show when={view().external}>
                  {(external) => <span class="lazers-projects-note">{external().notice}</span>}
                </Show>
                <Show when={refusals().planning}>
                  {(message) => (
                    <span class="lazers-projects-refusal" role="alert">
                      {message()}
                    </span>
                  )}
                </Show>
              </span>
            }
          >
            <Ui.Button size="small" disabled={selecting()} onClick={() => void chooseModel()}>
              {view().external?.modelID ?? view().model.label}
            </Ui.Button>
          </Ui.SettingsRow>
          <Ui.SettingsRow
            title={
              <SettingLabel name="Slicing" hint="how a long ask is cut for the decision model" />
            }
          >
            <Ui.Select
              label="Slicing"
              value={view().slicer.value}
              options={SLICER_CHOICES.map((choice) => ({
                value: choice.value,
                label: choice.label,
              }))}
              onChange={(value) =>
                void write("planning", () =>
                  ctx.client
                    .rpc(Projects)
                    .setSetting(
                      { scope: { kind: "global" }, name: "decisionSlicer", value },
                      { signal: signal() },
                    ),
                )
              }
            />
          </Ui.SettingsRow>
        </>
      )
    }

    const PlanningSwitch = (props: { project: ProjectView }) => (
      <Ui.SettingsRow
        title={
          <SettingLabel
            child
            name="Planning agents run automatically"
            hint={`in ${props.project.name}`}
          />
        }
      >
        <Ui.Switch
          label={`Planning agents run automatically in ${props.project.name}`}
          hideLabel
          checked={props.project.settings.planningAutoDispatch}
          onChange={(on) =>
            void setSetting({ kind: "project", key: props.project.key }, "planningAutoDispatch", on)
          }
        />
      </Ui.SettingsRow>
    )

    const WorktreeCopyOnWriteSwitch = (props: { project: ProjectView }) => (
      <Ui.SettingsRow
        title={
          <SettingLabel
            child
            name="Share tracked files in worktrees"
            hint={`in ${props.project.name}`}
          />
        }
        description="Select LAZERS’ Git strategy for new worktrees and clone eligible tracked files before the start command. This replaces other registered strategies while enabled. Cache seeding is limited to no-start task worktrees."
      >
        <Ui.Switch
          label={`Share tracked files in worktrees for ${props.project.name}`}
          hideLabel
          checked={props.project.settings.worktreeCopyOnWrite}
          onChange={(on) =>
            void setSetting({ kind: "project", key: props.project.key }, "worktreeCopyOnWrite", on)
          }
        />
      </Ui.SettingsRow>
    )

    const PlanWorkspaceModeRow = (props: { project: ProjectView }) => {
      const id = () => `${props.project.key}:planWorkspaceMode`
      return (
        <Ui.SettingsRow
          title={
            <SettingLabel child name="Plan workspace mode" hint={`in ${props.project.name}`} />
          }
          description={
            <span class="lazers-projects-detail">
              <span>
                Where a new plan’s tasks work: isolated gives each task its own worktree, shared
                keeps the plan’s writers serialized in one checkout. A plan that names its own mode
                still wins.
              </span>
              <Show when={refusals()[id()]}>
                {(message) => (
                  <span class="lazers-projects-refusal" role="alert">
                    {message()}
                  </span>
                )}
              </Show>
            </span>
          }
        >
          <Ui.Select
            label={`Plan workspace mode for ${props.project.name}`}
            value={
              props.project.settings.planWorkspaceMode ??
              projectSettingDefs.planWorkspaceMode.builtIn
            }
            options={WORKSPACE_MODE_CHOICES}
            onChange={(value) =>
              void write(id(), () =>
                ctx.client.rpc(Projects).setSetting(
                  {
                    scope: { kind: "project", key: props.project.key },
                    name: "planWorkspaceMode",
                    value,
                  },
                  { signal: signal() },
                ),
              )
            }
          />
        </Ui.SettingsRow>
      )
    }

    return (
      <>
        <Ui.SettingsSection
          title="Projects"
          footer={
            <Show when={unreachable()}>
              <p class="lazers-settings-hint" role="alert">
                Projects are unavailable. Reconnecting…
              </p>
            </Show>
          }
        >
          <Ui.SettingsRow
            title={
              <SettingLabel
                name="Pause all"
                hint={
                  listing.value?.globalPause
                    ? [listing.value!.globalPause!.by, listing.value!.globalPause!.reason]
                        .filter(Boolean)
                        .join(" · ")
                    : "no new dispatch in any project; running work finishes"
                }
              />
            }
            description={
              <Show when={refusals().global}>
                {(message) => (
                  <span class="lazers-projects-refusal" role="alert">
                    {message()}
                  </span>
                )}
              </Show>
            }
          >
            <PauseSwitch
              label="Pause all"
              paused={listing.value?.globalPause != null}
              onPause={(reason) => void setPause({ kind: "global" }, true, reason)}
              onResume={() => void setPause({ kind: "global" }, false)}
            />
          </Ui.SettingsRow>
          <Show when={listing.value}>
            {(current) => <PlanningRows settings={current().globalSettings} />}
          </Show>
          <For each={listing.value?.projects ?? []}>
            {(project) => (
              <>
                <Row project={project} />
                <RepositoryReviewRow project={project} />
                <VerificationGroup ctx={ctx} project={project} transport={transport} />
                <PlanningSwitch project={project} />
                <WorktreeCopyOnWriteSwitch project={project} />
                <PlanWorkspaceModeRow project={project} />
              </>
            )}
          </For>
        </Ui.SettingsSection>
        <Ui.SettingsSection title="Pull request reviews">
          <Show when={listing.value}>
            {(current) => <ReviewTimingRows settings={current().globalSettings} />}
          </Show>
        </Ui.SettingsSection>
      </>
    )
  })
  return Section as () => JSX.Element
}

const projectsStyles = `
.lazers-projects-title { display:inline-flex; align-items:center; flex-wrap:wrap; gap:6px 8px; min-width:0; }
.lazers-projects-code { width:64px; font-family:var(--font-family-mono, ui-monospace, monospace); }
.lazers-projects-name { color:var(--text-strong); }
.lazers-projects-detail { display:flex; flex-direction:column; gap:4px; min-width:0; }
.lazers-projects-fields { display:flex; align-items:center; flex-wrap:wrap; gap:6px 14px; margin-top:4px; }
.lazers-projects-number { display:inline-flex; width:96px; min-width:0; }
.lazers-projects-number > * { width:100%; min-width:0; }
.lazers-projects-names { display:inline-flex; width:200px; max-width:100%; min-width:0; }
.lazers-projects-names > * { width:100%; min-width:0; }
.lazers-projects-path { color:var(--text-weak); font-family:var(--font-family-mono, ui-monospace, monospace); font-size:12px; overflow-wrap:anywhere; }
.lazers-projects-note { color:var(--text-weak); font-size:12px; }
.lazers-projects-refusal { color:var(--text-critical-base, var(--icon-critical-base)); font-size:12px; }
.lazers-projects-controls { display:flex; align-items:center; flex-wrap:wrap; justify-content:flex-end; gap:8px 12px; max-width:100%; }
.lazers-projects-field { display:inline-flex; align-items:center; gap:6px; color:var(--text-weak); font-size:12px; }
.lazers-projects-reason { width:200px; max-width:100%; }
`
