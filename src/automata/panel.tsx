import {
  Command,
  MenuItem,
  Panel,
  Style,
  bindPlugin,
  createLatest,
  usePanel,
} from "@opencode/plugin/gui"
import type { PanelProps } from "@opencode/plugin/gui"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { unwrap } from "solid-js/store"
import { DetailsPane } from "../details-pane.tsx"
import { DETAILS_DEFAULT_SIZE } from "../details-pane.ts"
import { panelErrorMessage } from "../panel-error.ts"
import { resolvePanelProject } from "../panel-project.ts"
import { createPanelStatus, PanelStatus } from "../panel-status.tsx"
import { Streams } from "../streams/contract.ts"
import { rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import { automataRefs } from "../streams/sources/automata-ref.ts"
import { AutomataRpc, type AutomataConfig } from "./contract.ts"
import { AutomataDetail, type AutomataRowView, type RunCommands } from "./detail.tsx"
import { AutomataEditor } from "./editor.tsx"
import { openLink, type LinkOpeners } from "./navigation.ts"
import css from "./panel.css?inline"
import {
  StateGlyph,
  automataCommand,
  automataStream,
  createKeyedRows,
  sameAutomataOwner,
  type AutomataContext,
  type AutomataUi,
  type Connection,
} from "./panel-shared.tsx"
import type { AutomataView } from "./panel-stores.ts"
import { describeSchedule, type AutomataSchedule } from "./schedule.ts"
import { automataStateView, isLiveRun, rowTime, zonedTime } from "./view-model.ts"

type Openers = LinkOpeners<PanelProps["session"]>

const initial: AutomataView = {
  selectedID: null,
  archived: false,
  open: false,
  size: DETAILS_DEFAULT_SIZE,
}
/** Automata shown before "Show more"; every one is listed. */
const LIST_PAGE = 100

function AutomataPanel(props: PanelProps & { ctx: AutomataContext; openers: Openers }) {
  const ctx = props.ctx
  const frame = usePanel()
  const source = createMemo(
    () => {
      if (!frame.visible() || !props.session.location || !props.session.directory) return undefined
      return {
        client: props.session.server.client,
        session: props.session.id,
        server: props.session.server.id,
        directory: props.session.directory,
      }
    },
    undefined,
    {
      equals: (left, right) =>
        left?.client === right?.client &&
        left?.session === right?.session &&
        left?.server === right?.server &&
        left?.directory === right?.directory,
    },
  )
  const location = createLatest(source, async (value, signal) => ({
    ...value,
    ...(await resolvePanelProject(value.client, value.directory, signal, value.session)),
  }))
  const connected = createMemo(() => {
    const value = location.latest
    return value &&
      value.session === source()?.session &&
      value.server === source()?.server &&
      value.directory === source()?.directory &&
      unwrap(value.client) === unwrap(source()!.client)
      ? value
      : undefined
  })
  const waiting = createPanelStatus(() => ({
    subject: "Automata",
    hasContent: false,
    loading: !location.error,
    ...(location.error ? { error: panelErrorMessage(location.error) } : {}),
  }))
  return (
    <div class="lz-automata">
      <Show
        when={connected()}
        keyed
        fallback={
          <Show
            when={props.session.location}
            fallback={<p class="lz-automata-note">Session location is unavailable.</p>}
          >
            <PanelStatus ui={ctx.ui} status={waiting} />
          </Show>
        }
      >
        {(value) => {
          const streams = new AbortController()
          onCleanup(() => streams.abort())
          const transport = rpcStreamsTransport(
            () => value.client.rpc(Streams) as unknown as StreamsRpc,
            streams.signal,
            { location: { directory: value.project } },
          )
          return (
            <AutomataBody
              ctx={ctx}
              connection={{ ...value, transport }}
              preferences={() =>
                ctx.stores.automataView(props.session).value?.projects[value.project] ?? initial
              }
              savePreferences={(change) =>
                ctx.stores.automataView(props.session).update((draft) => {
                  draft.projects[value.project] = {
                    ...(draft.projects[value.project] ?? initial),
                    ...change,
                  }
                })
              }
              connected={() => props.session.server.connected}
              openSession={(sessionID) =>
                ctx.tabs.open({ server: props.session.server.id, id: sessionID }, { focus: true })
              }
              openLink={(target) =>
                openLink(
                  ctx,
                  { session: props.session, project: value.project },
                  target,
                  props.openers,
                )
              }
            />
          )
        }}
      </Show>
    </div>
  )
}

export function AutomataBody(props: {
  ctx: AutomataUi
  connection: Connection
  owner?(directory: string): Connection | undefined
  createOwner?(): Connection | undefined
  projectLabel?(directory: string): string | undefined
  preferences(): AutomataView
  savePreferences(change: Partial<AutomataView>): void
  connected(): boolean
  openSession: RunCommands["openSession"]
  openLink: RunCommands["openLink"]
}) {
  const { ctx, connection } = props
  const Ui = ctx.ui
  const prefs = props.preferences
  const save = props.savePreferences
  const [pages, setPages] = createSignal(1)
  const [editing, setEditing] = createSignal<{ id?: string; owner: Connection }>()
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal("")
  const [asOf, setAsOf] = createSignal<number>()
  const [attempt, setAttempt] = createSignal(0)
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (connection.active?.() === false) return
    setNow(Date.now())
    const clock = setInterval(() => setNow(Date.now()), 30_000)
    onCleanup(() => clearInterval(clock))
  })
  const list = automataStream(connection, automataRefs.list, () => {
    attempt()
    return {
      filter: { sessionID: connection.session, archived: prefs().archived },
      order: "name",
      window: LIST_PAGE * pages(),
    }
  })
  const rows = () => list.items()
  const listed = createKeyedRows(list.items, (row) => String(row.id))
  const selectedID = () => prefs().selectedID
  const detail = automataStream(connection, automataRefs.list, () => ({
    filter: { sessionID: connection.session, id: selectedID() ?? "" },
    order: "name",
    window: 1,
  }))
  const selected = createMemo((): AutomataRowView | undefined => {
    const row = detail.items()[0] as Record<string, unknown> | undefined
    if (!row || row.id !== selectedID() || !row.config) return undefined
    return {
      id: String(row.id),
      projectDirectory: String(row.project_directory ?? connection.project),
      name: String(row.name),
      kind: String(row.kind),
      state: String(row.state),
      revision: Number(row.revision),
      timezone: String(row.timezone),
      next_due_at: row.next_due_at == null ? null : Number(row.next_due_at),
      run_state: row.run_state == null ? null : String(row.run_state),
      run_at: row.run_at == null ? null : Number(row.run_at),
      config: row.config as AutomataConfig,
      task_reference: row.task_reference == null ? null : String(row.task_reference),
    }
  })
  const selectedDirectory = createMemo(() => selected()?.projectDirectory)
  const selectedConnection = createMemo(
    () => {
      const directory = selectedDirectory()
      return props.owner ? (directory ? props.owner(directory) : undefined) : connection
    },
    undefined,
    { equals: sameAutomataOwner },
  )
  createEffect(() => {
    if (!list.loaded()) return
    list.revision()
    setAsOf(Date.now())
    setNow(Date.now())
  })
  const status = createPanelStatus(() => ({
    subject: "Automata",
    hasContent: asOf() !== undefined,
    loading: !list.loaded() && !list.error(),
    disconnected: !props.connected(),
    ...(list.error() ? { error: list.error()!.message } : {}),
    ...(asOf() ? { asOf: asOf()! } : {}),
  }))

  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const command = async (
    owner: Connection | undefined,
    run: () => Promise<{ ok: true } | { ok: false; message: string }>,
  ): Promise<boolean> => {
    if (busy() || !owner || owner.active?.() === false) return false
    const task = selectedID()
    const signal = owner.signal?.()
    const current = () =>
      !disposed && !signal?.aborted && owner.active?.() !== false && selectedID() === task
    setBusy(true)
    setFailure("")
    try {
      const outcome = await run()
      if (current() && !outcome.ok) setFailure(outcome.message)
      return outcome.ok
    } catch (error) {
      if (current()) setFailure(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      setBusy(false)
    }
  }
  let pendingRun: { key: string; requestID: string } | undefined
  const runNow = (id: string, retryOf?: string) => {
    const owner = selectedConnection()
    if (!owner || selectedID() !== id) return
    const key = JSON.stringify([owner.project, id, retryOf ?? null])
    return command(owner, async () => {
      const request = pendingRun?.key === key ? pendingRun : { key, requestID: crypto.randomUUID() }
      pendingRun = request
      const result = await automataCommand(owner, (client, caller, options) =>
        client
          .rpc(AutomataRpc)
          .run(
            { ...caller, id, requestID: request.requestID, ...(retryOf ? { retryOf } : {}) },
            options,
          ),
      )
      if (pendingRun === request) pendingRun = undefined
      return result
    })
  }
  const setState = (id: string, state: "active" | "paused" | "archived") => {
    const owner = selectedConnection()
    if (!owner || selectedID() !== id) return
    return command(owner, () =>
      automataCommand(owner, (client, caller, options) =>
        client.rpc(AutomataRpc).setState({ ...caller, id, state }, options),
      ),
    )
  }
  const stop = async (id: string) => {
    const run = currentRun()
    const owner = selectedConnection()
    if (owner && run && selectedID() === id && isLiveRun(String(run.state)))
      await command(owner, () =>
        automataCommand(owner, (client, caller, options) =>
          client.rpc(AutomataRpc).stop({ ...caller, runID: String(run.id) }, options),
        ),
      )
  }
  /** The newest run, for Stop and Open session in the bar. */
  const liveRun = createMemo(() => {
    const owner = selectedConnection()
    if (!owner) return undefined
    return automataStream(owner, automataRefs.runs, () => ({
      filter: { sessionID: owner.session, automataID: selectedID() ?? "" },
      order: "newest",
      // Skipped rows may sit above the run they were skipped for; there is at most one of them.
      window: 2,
    }))
  })
  const currentRun = () =>
    liveRun()?.loaded()
      ? liveRun()
          ?.items()
          .find((run) => String(run.state) !== "skipped")
      : undefined
  const openSession = props.openSession
  const commands: RunCommands = {
    openSession,
    openLink: props.openLink,
    runAgain: (runID) => {
      const id = selectedID()
      if (id) void runNow(id, runID)
    },
    discard: (runID) => {
      const owner = selectedConnection()
      const id = selectedID()
      if (!owner) return
      const signal = owner.signal?.()
      void (async () => {
        const confirmed = await ctx.dialogs.confirm({
          title: "Delete this run's folder?",
          description: "Files that were not saved as artifacts are deleted with it.",
          confirm: "Delete folder",
          danger: true,
        })
        if (
          confirmed &&
          !disposed &&
          !signal?.aborted &&
          selectedID() === id &&
          selectedConnection() === owner
        )
          await command(owner, () =>
            automataCommand(owner, (client, caller, options) =>
              client.rpc(AutomataRpc).discardLocation({ ...caller, runID }, options),
            ),
          )
      })()
    },
  }
  const select = (id: string) => {
    setFailure("")
    save({ selectedID: id, open: true })
  }
  const create = () => {
    if (connection.active?.() === false) return
    const owner = props.createOwner ? props.createOwner() : connection
    if (!owner) {
      setFailure("Choose a loaded project in Scope to create an Automata.")
      return
    }
    setEditing({ owner })
  }
  const move = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
    if (!step) return
    const target = (
      event.currentTarget as HTMLElement
    ).parentElement?.querySelectorAll<HTMLElement>(".lz-automata-row")[index + step]
    if (!target) return
    event.preventDefault()
    target.focus()
  }
  const running = () => rows().filter((row) => isLiveRun(row.run_state as string | null)).length
  const summary = () => {
    if (!list.loaded()) return ""
    const total = `${rows().length}${list.after() === "more" ? "+" : ""}`
    return running() ? `${total} · ${running()} running` : total
  }
  const actions = () => {
    const row = selected()
    const owner = selectedConnection()
    if (!row || !owner) return undefined
    const run = currentRun()
    const live = isLiveRun(row.run_state)
    return (
      <>
        <Show
          when={live}
          fallback={
            <Show when={row.state !== "archived"}>
              <Ui.Button size="small" busy={busy()} onClick={() => void runNow(row.id)}>
                Run now
              </Ui.Button>
            </Show>
          }
        >
          <Ui.Button size="small" busy={busy()} onClick={() => void stop(row.id)}>
            Stop
          </Ui.Button>
        </Show>
        <Ui.Menu
          label={`${row.name} actions`}
          placement="top-end"
          items={[
            ...(run
              ? [
                  {
                    label: "Open last session",
                    icon: "square-arrow-top-right" as const,
                    onSelect: () =>
                      openSession(
                        String(run.session_id),
                        run.directory == null ? undefined : String(run.directory),
                      ),
                  },
                ]
              : []),
            ...(row.state === "archived"
              ? [
                  {
                    label: "Restore, paused",
                    icon: "reset" as const,
                    onSelect: () => void setState(row.id, "paused"),
                  },
                ]
              : [
                  {
                    label: "Edit",
                    icon: "edit" as const,
                    onSelect: () => setEditing({ id: row.id, owner }),
                  },
                  row.state === "paused"
                    ? { label: "Resume", onSelect: () => void setState(row.id, "active") }
                    : { label: "Pause", onSelect: () => void setState(row.id, "paused") },
                  {
                    label: "Archive",
                    icon: "archive" as const,
                    onSelect: () => void setState(row.id, "archived"),
                  },
                ]),
          ]}
        />
      </>
    )
  }
  const header = () => {
    const row = selected()
    if (!row) return undefined
    const view = automataStateView(row)
    return (
      <span class="lz-automata-bar">
        <StateGlyph ui={Ui} view={view} />
        <span class="lz-automata-weak">{view.word}</span>
        <strong class="lz-automata-clip">{row.name}</strong>
      </span>
    )
  }
  const editTarget = () => {
    const target = editing()
    const row = selected()
    return target?.id && row?.id === target.id
      ? {
          id: row.id,
          revision: row.revision,
          config: row.config,
          taskReference: row.task_reference,
        }
      : undefined
  }
  return (
    <Show
      when={!editing()}
      fallback={
        <AutomataEditor
          ctx={ctx}
          connection={editing()!.owner}
          {...(editTarget() ? { editing: editTarget()! } : {})}
          onClose={(saved) => {
            setEditing(undefined)
            if (saved) save({ selectedID: saved, archived: false, open: true })
          }}
        />
      }
    >
      <header class="lz-automata-header">
        <h2>Automata</h2>
        <span class="lz-automata-weak">{summary()}</span>
        <span class="lz-automata-header-controls">
          <Ui.IconButton icon="plus" size="small" label="New Automata" onClick={create} />
          <Ui.Menu
            label="Automata options"
            items={[
              {
                label: prefs().archived ? "Show current" : "Show archived",
                icon: "archive",
                onSelect: () => save({ archived: !prefs().archived }),
              },
            ]}
          />
        </span>
      </header>
      <DetailsPane
        ui={Ui}
        class="lz-automata-pane"
        bodyClass="lz-automata-pane-body"
        label="Resize Automata details"
        open={prefs().open}
        size={prefs().size}
        onOpen={(open) => save({ open })}
        onSize={(size) => save({ size })}
        empty={rows().length ? "Select an Automata" : "Nothing selected"}
        disabled={!selected()}
        header={header()}
        actions={actions()}
        dimmed={status.dimmed()}
        top={
          <div class="lz-automata-list">
            <PanelStatus
              ui={Ui}
              status={status}
              onRetry={() => setAttempt(attempt() + 1)}
              skeleton="rows"
            />
            <Show when={failure()}>
              <p class="lz-automata-issue lz-automata-list-note" role="alert">
                {failure()}
              </p>
            </Show>
            <Show when={status.showContent()}>
              <div data-panel-dimmed={status.dimmed()}>
                <For
                  each={listed.keys()}
                  fallback={
                    <Show when={list.loaded()}>
                      <div class="lz-automata-empty">
                        <p>
                          {prefs().archived
                            ? "Nothing is archived."
                            : "Automata run a prompt on a schedule while OpenCode is open, and keep what each run produced."}
                        </p>
                        <Show when={!prefs().archived}>
                          <Ui.Button size="small" onClick={create}>
                            New Automata
                          </Ui.Button>
                        </Show>
                      </div>
                    </Show>
                  }
                >
                  {(id, index) => {
                    const row = () => listed.row(id)
                    const facts = () => ({
                      state: String(row().state),
                      run_state: row().run_state as string | null,
                      run_at: row().run_at as number | null,
                      next_due_at: row().next_due_at as number | null,
                    })
                    const view = () => automataStateView(facts())
                    return (
                      <button
                        type="button"
                        class="lz-automata-row"
                        aria-pressed={selectedID() === id}
                        onClick={() => select(id)}
                        onKeyDown={(event) => move(event, index())}
                        title={
                          facts().next_due_at === null
                            ? view().word
                            : `${view().word}. Next ${zonedTime(facts().next_due_at!, String(row().timezone))}`
                        }
                      >
                        <StateGlyph ui={Ui} view={view()} />
                        <span class="lz-automata-clip">
                          {String(row().name)}
                          <Show when={props.projectLabel?.(String(row().project_directory))}>
                            {(project) => <small class="lz-automata-weak"> · {project()}</small>}
                          </Show>
                        </span>
                        <span class="lz-automata-schedule lz-automata-clip">
                          {describeSchedule(row().schedule as AutomataSchedule)}
                        </span>
                        <span class="lz-automata-weak">
                          <span class="lz-automata-sr">{view().word} </span>
                          {rowTime(facts(), now())}
                        </span>
                      </button>
                    )
                  }}
                </For>
                <Show when={list.after() !== 0}>
                  <Ui.Button
                    size="small"
                    variant="ghost-muted"
                    onClick={() => setPages(pages() + 1)}
                  >
                    Show more
                  </Ui.Button>
                </Show>
              </div>
            </Show>
          </div>
        }
      >
        <Show when={selected()}>
          {(row) => (
            <Show when={selectedConnection()} keyed>
              {(owner) => (
                <AutomataDetail
                  ctx={ctx}
                  connection={owner}
                  automata={row()}
                  now={now()}
                  busy={busy()}
                  commands={commands}
                  onFailure={setFailure}
                />
              )}
            </Show>
          )}
        </Show>
      </DetailsPane>
    </Show>
  )
}

export function setupAutomataPanel(ctx: AutomataContext, openers: Openers) {
  const Ui = ctx.ui
  const tab = {
    id: "automata",
    title: "Automata",
    closable: "hover" as const,
    label: () => (
      <div class="flex items-center gap-1.5">
        <Ui.Icon name="outline-rotate-clockwise" size="small" />
        <span>Automata</span>
      </div>
    ),
  }
  const open = () => {
    const session = ctx.sessions.current()
    if (session?.location) ctx.layout.open(`${ctx.id}:automata`, session, { tab: "select" })
  }
  ctx.add(Style, css)
  ctx.add(Panel, {
    id: "automata",
    region: "side",
    list: (input) => (input.open.includes(tab.id) ? [tab] : []),
    render: bindPlugin((props: PanelProps) => (
      <AutomataPanel {...props} ctx={ctx} openers={openers} />
    )),
  })
  ctx.add(Command, {
    id: "automata.open",
    title: "Open LAZERS Automata",
    section: "session",
    slash: { name: "lz-automata" },
    run: open,
  })
  // After Models (70) and Plan (80); see the ordering note in tasks/panel.tsx.
  ctx.add(MenuItem, {
    id: "automata.open",
    menu: "session.panel",
    title: "Automata",
    icon: "outline-rotate-clockwise",
    order: 90,
    run: open,
  })
}
