import { createComponent, createRoot } from "solid-js"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { PluginContext } from "../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { setupProjects } from "../../src/projects/gui.tsx"
import {
  RepositoryReviewSchema,
  type RepositoryReview,
} from "../../src/projects/setting-schemas.ts"
import { frameSize, writeFrame, type Columns } from "../../src/streams/frame.ts"
import {
  PROJECTS_SOURCES,
  projectGlobalColumns,
  projectListColumns,
  projectProofColumns,
  projectRevisionColumns,
  projectRevisionDetail,
  projectSetupColumns,
} from "../../src/streams/sources/projects-ref.ts"
import type {
  ProfileOutcomeView,
  ProfileView,
  ProjectScope,
  ProjectsListing,
  ProjectsOutcome,
  ProjectView,
} from "../../src/projects/contract.ts"

type Call = { method: string; input: Record<string, unknown> }
const CODE = /^[A-Z]{2,4}\d*$/

/** An in-memory stand-in for `lz.projects`: same inputs and outputs, no database. */
export function harness(
  root: HTMLElement,
  seed: ProjectView[],
  options: {
    reachable?: boolean
    decisionPicker?: {
      catalog: { id: string; providerID: string; name: string; enabled: boolean; type: string }[]
      choose(options: { title: string; value: string }[]): string | undefined
    }
    /** Profile views by project key; anything else reads as no profile. */
    profiles?: Record<string, ProfileView>
    /** What `saveProfile` answers. */
    save?: ProfileOutcomeView
    /** Sessions of open tabs, for starting setup from Settings. */
    sessions?: { id: string; directory: string }[]
    /** What a `setSetting` write answers instead of storing, to exercise a refused write. */
    settingRefusal?: ProjectsOutcome
  } = {},
) {
  const tabs: { id: string; focus?: boolean }[] = []
  const confirms: { title: string; description?: string }[] = []
  const toasts: { title: string; open: boolean }[] = []
  const projects = structuredClone(seed)
  let globalPause: ProjectsListing["globalPause"] = null
  let reachable = options.reachable ?? true
  const calls: Call[] = []
  const settings: ProjectsListing["globalSettings"] = {
    globalSlots: null,
    agingMs: 600_000,
    decisionModel: { kind: "architect" as const },
    decisionSlicer: "windows" as const,
  }
  const ok: ProjectsOutcome = { ok: true }
  const find = (scope: ProjectScope) =>
    scope.kind === "project" ? projects.find((p) => p.key === scope.key) : undefined
  const methods = {
    profile: (input: { key: string }): ProfileView =>
      structuredClone(
        options.profiles?.[input.key] ?? { key: input.key, history: [], setupDismissedAt: null },
      ),
    saveProfile: (_input: Record<string, unknown>): ProfileOutcomeView =>
      options.save ?? {
        ok: false,
        refusal: "PROFILE_INVALID",
        message: "verify: A profile needs at least one verify command",
      },
    startSetup: () => ({ ok: true as const, sessionID: "setup-1" }),
    list: (): ProjectsListing => ({
      projects: structuredClone(projects),
      globalPause,
      globalSettings: settings,
    }),
    setCode: (input: { key: string; code: string }): ProjectsOutcome => {
      if (!CODE.test(input.code))
        return {
          ok: false,
          refusal: "PROJECT_CODE_INVALID",
          message: "Use 2 to 4 capital letters.",
        }
      if (projects.some((p) => p.code === input.code && p.key !== input.key))
        return {
          ok: false,
          refusal: "PROJECT_CODE_TAKEN",
          message: "Another project already uses that code.",
        }
      find({ kind: "project", key: input.key })!.code = input.code
      return ok
    },
    setPause: (input: {
      scope: ProjectScope
      paused: boolean
      reason?: string
    }): ProjectsOutcome => {
      const pause = input.paused ? { reason: input.reason ?? "", by: "owner", at: 1 } : null
      if (input.scope.kind === "global") globalPause = pause
      else find(input.scope)!.pause = pause
      return ok
    },
    setSetting: (input: {
      scope: ProjectScope
      name: string
      value:
        | number
        | string
        | null
        | ProjectsListing["globalSettings"]["decisionModel"]
        | RepositoryReview
    }): ProjectsOutcome => {
      if (
        input.scope.kind === "global" &&
        input.name === "decisionModel" &&
        typeof input.value === "object" &&
        input.value
      ) {
        settings.decisionModel = input.value
        return ok
      }
      if (input.name === "repositoryReview") {
        const parsed = RepositoryReviewSchema.safeParse(input.value)
        if (!parsed.success)
          return {
            ok: false,
            refusal: "SETTING_INVALID",
            message: `Invalid repositoryReview: ${parsed.error.issues[0]?.message}`,
          }
        find(input.scope)!.settings.repositoryReview = parsed.data
        return ok
      }
      if (options.settingRefusal) return options.settingRefusal
      const project = find(input.scope)!
      const defaults: Record<string, number | null> = {
        limit: null,
        weight: 1,
        spendCeilingTokens: 5000,
      }
      ;(project.settings as Record<string, number | string | null>)[input.name] =
        typeof input.value === "number" || typeof input.value === "string"
          ? input.value
          : (defaults[input.name] ?? null)
      return ok
    },
  }
  /**
   * The Projects section reads `projects.list` and `projects.global` streams: frames written with
   * the real codec from the in-memory projects. Opening or re-reading the list counts as a `list`
   * call; a write pushes a change to every open stream, as the server's revision feed does.
   */
  const streams = new Map<
    string,
    { source: string; window: number; filter: Record<string, unknown> }
  >()
  const listeners = new Set<(event: { data: { stream: string; seq: number } }) => void>()
  let seq = 0
  const encode = (columns: Columns, rows: Record<string, unknown>[]) => {
    const names = Object.keys(columns)
    const cells = rows.map((row) => names.map((name) => row[name] ?? null))
    const bytes = new Uint8Array(frameSize(columns, cells))
    writeFrame(
      bytes.buffer,
      0,
      columns,
      { revision: ++seq, count: cells.length, before: 0, after: 0 },
      cells,
    )
    let binary = ""
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return { seq, data: btoa(binary) }
  }
  const pauseColumns = (pause: ProjectsListing["globalPause"]) => ({
    paused: pause !== null,
    pause_reason: pause?.reason ?? null,
    pause_by: pause?.by ?? null,
    pause_at: pause?.at ?? null,
  })
  /** Revision rows of a project: the active one (id 1) and earlier ones (ids from 2). */
  const revisionRows = (key: string) => {
    const view = options.profiles?.[key]
    if (!view) return []
    return [...(view.active ? [view.active] : []), ...view.history].map((revision, index) => ({
      id: revision.state === "active" ? 1 : index + 2,
      revision: revision.revision,
      state: revision.state,
      author_kind: revision.author.kind,
      session_id: revision.author.sessionID ?? null,
      reason: revision.reason,
      created_at: revision.createdAt,
      decided_at: revision.supersededAt ?? null,
      payload: revision.profile,
      map_preview: revision.mapPreview ?? null,
      proofs: revision.proofs,
    }))
  }
  const frameOf = (id: string) => {
    const open = streams.get(id)!
    const source = open.source
    if (source === PROJECTS_SOURCES.global)
      return encode(projectGlobalColumns, [{ id: 1, ...pauseColumns(globalPause), settings }])
    if (source === PROJECTS_SOURCES.setup) {
      const project = projects.find((item) => item.key === open.filter.key)
      if (!project) return encode(projectSetupColumns, [])
      const active = options.profiles?.[project.key]?.active
      const proofs = active?.proofs ?? []
      return encode(projectSetupColumns, [
        {
          key: project.key,
          code: project.code,
          name: project.name,
          checkouts: project.checkouts,
          state: active ? "active" : "no-profile",
          revision: active?.revision ?? null,
          proofDate: proofs.length ? Math.max(...proofs.map((proof) => proof.ranAt)) : null,
          proofCounts: {
            total: proofs.length,
            proven: proofs.filter((proof) => proof.outcome === "proven").length,
            failed: proofs.filter((proof) => proof.outcome === "failed").length,
            notRun: proofs.filter((proof) => proof.outcome === "not-run").length,
          },
        },
      ])
    }
    if (source === PROJECTS_SOURCES.revisions) {
      const rows = revisionRows(String(open.filter.key))
        .filter((row) => !open.filter.state || row.state === open.filter.state)
        .sort((a, b) => b.revision - a.revision)
        .slice(0, open.window)
      return encode(
        open.window === 1
          ? { ...projectRevisionColumns, ...projectRevisionDetail }
          : projectRevisionColumns,
        rows,
      )
    }
    if (source === PROJECTS_SOURCES.proofs) {
      const revision = Object.keys(options.profiles ?? {})
        .flatMap(revisionRows)
        .find((row) => row.id === open.filter.revisionID && row.state === "active")
      return encode(
        projectProofColumns,
        (revision?.proofs ?? []).map((proof, index) => ({
          ord: index + 1,
          command_key: proof.key,
          command: proof.command,
          effective_command: proof.effectiveCommand ?? null,
          outcome: proof.outcome,
          exit_code: proof.exitCode,
          timed_out: proof.timedOut,
          duration_ms: proof.durationMs,
          reason: proof.reason ?? null,
          stdout_tail: proof.stdoutTail,
          stderr_tail: proof.stderrTail,
          tool_version: proof.toolVersion ?? null,
          ran_at: proof.ranAt,
        })),
      )
    }
    calls.push({ method: "list", input: {} })
    return encode(
      projectListColumns,
      projects.map((project, index) => ({
        id: index + 1,
        key: project.key,
        code: project.code,
        name: project.name,
        created_at: "",
        checkouts: project.checkouts,
        loaded: project.loaded,
        ...pauseColumns(project.pause),
        architect_contact: project.architectContact !== null,
        architect_contact_reason: project.architectContact?.reason ?? null,
        settings: project.settings,
        profile_state: project.profile.state,
        profile_revision: project.profile.revision ?? null,
      })),
    )
  }
  const changed = () => {
    for (const stream of streams.keys())
      for (const listener of [...listeners]) listener({ data: { stream, seq: seq + 1 } })
  }
  const streamMethods: Record<string, (input: Record<string, unknown>) => unknown> = {
    open: (input) => {
      streams.set(String(input.stream), {
        source: String(input.source),
        window: Number(input.window),
        filter: (input.filter ?? {}) as Record<string, unknown>,
      })
      return frameOf(String(input.stream))
    },
    read: (input) => frameOf(String(input.stream)),
    slide: (input) => frameOf(String(input.stream)),
    seek: (input) => frameOf(String(input.stream)),
    touch: (input) => ({ alive: streams.has(String(input.stream)) }),
    close: (input) => ({ closed: streams.delete(String(input.stream)) }),
  }
  const events = {
    subscribe: (_name: string, opts: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        if (!reachable) throw new Error("offline")
        const queue: { data: { stream: string; seq: number } }[] = []
        let wake: (() => void) | undefined
        const listener = (event: { data: { stream: string; seq: number } }) => {
          queue.push(event)
          wake?.()
        }
        listeners.add(listener)
        try {
          while (!opts.signal.aborted) {
            while (queue.length) yield queue.shift()!
            await new Promise<void>((resolve) => (wake = resolve))
          }
        } finally {
          listeners.delete(listener)
        }
      },
    }),
  }
  const ctx = {
    id: "lazers",
    signal: new AbortController().signal,
    client: {
      model: {
        list: async (input: Record<string, unknown>) => {
          calls.push({ method: "model.list", input })
          return { data: options.decisionPicker?.catalog ?? [] }
        },
      },
      rpc: () =>
        new Proxy(
          {},
          {
            get: (_, method: string) =>
              method === "events"
                ? events
                : async (input: Record<string, unknown>) => {
                    if (!reachable) throw new Error("offline")
                    if (method in streamMethods) return streamMethods[method]!(input)
                    calls.push({ method, input })
                    const result = (methods as Record<string, (i: never) => unknown>)[method]!(
                      input as never,
                    )
                    if (method.startsWith("set") || method === "saveProfile")
                      queueMicrotask(changed)
                    return result
                  },
          },
        ),
    },
    ui: {
      SettingsSection: (props: { title?: string; children: JSX.Element; footer?: JSX.Element }) => (
        <section aria-label={props.title}>
          <h2>{props.title}</h2>
          {props.children}
          {props.footer}
        </section>
      ),
      SettingsRow: (props: {
        title: JSX.Element
        description?: JSX.Element
        children?: JSX.Element
      }) => (
        <div class="fixture-row">
          <div class="fixture-title">{props.title}</div>
          <div class="fixture-description">{props.description}</div>
          {props.children}
        </div>
      ),
      TextInput: (props: {
        label: string
        value: string
        onInput(value: string): void
        onSubmit?(value: string): void
      }) => (
        <input
          aria-label={props.label}
          value={props.value}
          onInput={(e) => props.onInput(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") props.onSubmit?.(e.currentTarget.value)
          }}
        />
      ),
      Switch: (props: { label: string; checked: boolean; onChange(value: boolean): void }) => (
        <input
          aria-label={props.label}
          type="checkbox"
          role="switch"
          checked={props.checked}
          onChange={(e) => props.onChange(e.currentTarget.checked)}
        />
      ),
      Select: (props: {
        label: string
        value: string
        options: readonly { value: string; label: string }[]
        onChange(value: string): void
      }) => (
        <select
          aria-label={props.label}
          value={props.value}
          onChange={(e) => props.onChange(e.currentTarget.value)}
        >
          {props.options.map((option) => (
            <option value={option.value} selected={option.value === props.value}>
              {option.label}
            </option>
          ))}
        </select>
      ),
      Button: (props: { children: JSX.Element; onClick?(): void }) => (
        <button type="button" onClick={() => props.onClick?.()}>
          {props.children}
        </button>
      ),
    },
    sessions: {
      list: () =>
        (options.sessions ?? []).map((session) => ({
          id: session.id,
          server: { id: "srv", client: { rpc: () => ctx.client.rpc() } },
          location: { directory: session.directory },
        })),
    },
    tabs: {
      open: (session: { id: string }, opts?: { focus?: boolean }) =>
        void tabs.push({ id: session.id, ...(opts?.focus ? { focus: true } : {}) }),
    },
    dialogs: {
      select: async (dialog: { options: { title: string; value: string }[] }) =>
        options.decisionPicker?.choose(dialog.options),
      confirm: async (dialog: { title: string; description?: string }) => {
        confirms.push(dialog)
        return true
      },
    },
    toast: {
      show: (toast: { title: string }) => {
        const record = { title: toast.title, open: true }
        toasts.push(record)
        return {
          dismiss: () => {
            record.open = false
          },
        }
      },
    },
    add: () => {},
  }
  let Section!: () => JSX.Element
  const setupDispose = createRoot((dispose) => {
    createComponent(PluginContext.Provider, {
      value: ctx as never,
      get children() {
        Section = setupProjects(ctx as never)
        return null
      },
    })
    return dispose
  })
  const dispose = render(
    () =>
      createComponent(PluginContext.Provider, {
        value: ctx as never,
        get children() {
          return <Section />
        },
      }),
    root,
  )
  return {
    calls,
    /** The stored project as the next `list` read would return it. */
    stored: (key: string): ProjectView =>
      structuredClone(projects.find((project) => project.key === key)!),
    /** A change the server pushed with nothing changed (a revision on a table it reads). */
    push: changed,
    confirms,
    toasts,
    tabs,
    setReachable: (value: boolean) => {
      reachable = value
    },
    dispose() {
      dispose()
      setupDispose()
    },
  }
}
