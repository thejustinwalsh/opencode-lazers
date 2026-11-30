import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { Callout, Disclosure, Identifiers, Row, Rows, Section } from "../details/index.ts"
import { durationText } from "../details/index.ts"
import { createStream, readWindow } from "../streams/gui.ts"
import { automataRefs } from "../streams/sources/automata-ref.ts"
import { bytesOfHex, downloadBlob } from "./content.ts"
import { isTextMedia } from "./media.ts"
import type { AutomataConfig, AutomataModel } from "./contract.ts"
import { opensLink, type LinkTarget } from "./navigation.ts"
import {
  StateGlyph,
  createGrowingWindow,
  createKeyedRows,
  type AutomataContext,
  type Connection,
} from "./panel-shared.tsx"
import { describeSchedule } from "./schedule.ts"
import { modelText, relativeTime, runStateView, zonedTime } from "./view-model.ts"

/** Runs a person reads at once; the next page loads when they ask for it. */
const RUN_PAGE = 20
/** Stored pieces of a text shown at first and added by "Show more". */
const TEXT_PIECES = 2
/** Stored pieces read at once for a saved file. */
const SAVE_PIECES = 4
/** Files listed at once for a kept folder. */
const FILE_PAGE = 50

export type RunCommands = {
  openSession(sessionID: string): void
  openLink(target: LinkTarget): void
  runAgain(runID: string): void
  discard(runID: string): void
}

const LINK_NAMES: Record<string, string> = {
  artifact: "Artifact",
  task: "Task",
  plan: "Plan",
  planning: "Draft",
}

type Cell = Record<string, unknown>
const text = (value: unknown) => (value == null ? "" : String(value))
const number = (value: unknown) => (value == null ? undefined : Number(value))

export type AutomataRowView = {
  id: string
  name: string
  kind: string
  state: string
  revision: number
  timezone: string
  next_due_at: number | null
  run_state: string | null
  run_at: number | null
  config: AutomataConfig
  task_reference: string | null
}

const whereText = (config: AutomataConfig) =>
  config.location.kind === "project"
    ? "This project"
    : config.location.kind === "directory"
      ? config.location.directory
      : "A new folder each run"

/** Why the newest run is not fine, in one sentence, with what to do beside it. */
function RunCallout(props: {
  ctx: AutomataContext
  run: Cell
  commands: RunCommands
  busy: boolean
  runnable: boolean
}) {
  const Ui = props.ctx.ui
  const state = () => text(props.run.state)
  const sentence = () => {
    switch (state()) {
      case "waiting":
        return `${text(props.run.attention) || "Waiting for you"}. Open the session to answer it.`
      case "interrupted":
        return "The last run was interrupted. Continue it in its session, or run it again."
      case "failed":
        return text(props.run.error) || "The last run failed."
      default:
        return ""
    }
  }
  return (
    <Show when={sentence()}>
      <Callout
        icon={<Ui.Icon name={state() === "failed" ? "circle-x" : "warning"} size="small" />}
        iconTone={state() === "failed" ? "critical" : "warning"}
        text={sentence()}
      >
        <div class="lz-automata-inline">
          <Show when={number(props.run.started_at) !== undefined || state() === "waiting"}>
            <Ui.Button
              size="small"
              onClick={() => props.commands.openSession(text(props.run.session_id))}
            >
              Open session
            </Ui.Button>
          </Show>
          <Show when={state() !== "waiting" && props.runnable}>
            <Ui.Button
              size="small"
              busy={props.busy}
              onClick={() => props.commands.runAgain(text(props.run.id))}
            >
              Run again
            </Ui.Button>
          </Show>
        </div>
      </Callout>
    </Show>
  )
}

function RunDetail(props: {
  ctx: AutomataContext
  connection: Connection
  automataID: string
  run: Cell
  timezone: string
  commands: RunCommands
  /** An archived Automata runs nothing until it is restored. */
  runnable: boolean
  showArtifact(id: string): void
}) {
  const Ui = props.ctx.ui
  const run = () => props.run
  const detail = createStream(props.connection.transport, automataRefs.runs, () => ({
    filter: {
      sessionID: props.connection.session,
      automataID: props.automataID,
      runID: text(run().id),
    },
    order: "newest",
    window: 1,
  }))
  const linkWindow = createGrowingWindow()
  const links = createStream(props.connection.transport, automataRefs.links, () => ({
    filter: { sessionID: props.connection.session, runID: text(run().id) },
    order: "created",
    window: linkWindow.window(),
  }))
  linkWindow.follow(links)
  const cold = () => detail.items()[0] as Cell | undefined
  const model = () => (run().model ?? run().requested_model) as AutomataModel | null | undefined
  const linked = (match: (kind: string) => boolean) =>
    createKeyedRows(
      createMemo(() => links.items().filter((link) => match(text(link.kind)))),
      (link) => text(link.seq),
    )
  const produced = linked((kind) => kind !== "session")
  const sessions = linked((kind) => kind === "session")
  return (
    <div class="lz-automata-run-detail">
      <Show when={text(cold()?.result)}>
        {(report) => <Ui.Markdown text={report()} class="lz-automata-report" />}
      </Show>
      <Show when={text(run().error) && text(run().state) !== "skipped"}>
        <p class="lz-automata-note">{text(run().error)}</p>
      </Show>
      <Show when={number(run().missed)}>
        {(missed) => (
          <p class="lz-automata-note">
            {text(run().state) === "skipped"
              ? `Skipped ${missed() + 1} occurrences while the previous run was working.`
              : `Covers ${missed()} earlier ${missed() === 1 ? "occurrence" : "occurrences"} that did not run.`}
          </p>
        )}
      </Show>
      <Show when={produced.keys().length}>
        <Section label="Produced">
          <Rows columns="64px minmax(0, 1fr) auto" items={produced.keys()} label="Produced">
            {(key) => {
              const link = () => produced.row(key)
              const target = (): LinkTarget => ({
                kind: text(link().kind),
                targetID: text(link().target_id),
                taskID: link().task_id == null ? null : text(link().task_id),
                ownerDirectory: text(link().owner_directory),
                ownerSession: link().owner_session == null ? null : text(link().owner_session),
              })
              return (
                <Row
                  {...(text(link().kind) === "artifact"
                    ? { onSelect: () => props.showArtifact(text(link().target_id)) }
                    : opensLink(target())
                      ? { onSelect: () => props.commands.openLink(target()) }
                      : {})}
                >
                  <span class="lz-automata-weak">{LINK_NAMES[text(link().kind)]}</span>
                  <span class="lz-automata-clip">
                    {text(link().label) || text(link().target_id)}
                  </span>
                  <span class="lz-automata-weak">{text(link().state)}</span>
                </Row>
              )
            }}
          </Rows>
        </Section>
      </Show>
      <div class="lz-automata-inline">
        <Show when={text(run().state) !== "skipped"}>
          <For each={sessions.keys()}>
            {(key, index) => (
              <Ui.Button
                size="small"
                icon="square-arrow-top-right"
                onClick={() => props.commands.openSession(text(sessions.row(key).target_id))}
              >
                {index() === 0 ? "Open session" : "Open continued session"}
              </Ui.Button>
            )}
          </For>
        </Show>
        <Show
          when={
            props.runnable && ["failed", "interrupted", "cancelled"].includes(text(run().state))
          }
        >
          <Ui.Button
            size="small"
            variant="ghost-muted"
            onClick={() => props.commands.runAgain(text(run().id))}
          >
            Run again
          </Ui.Button>
        </Show>
      </div>
      <Show when={text(run().location_reason)}>
        <div class="lz-automata-folder">
          <p class="lz-automata-note">{text(run().location_reason)}</p>
          <Show when={text(run().location_state) === "retained"}>
            <Disclosure label="Files in the folder">
              <FolderFiles connection={props.connection} runID={text(run().id)} ui={Ui} />
            </Disclosure>
          </Show>
          <div class="lz-automata-inline">
            <Show when={props.ctx.desktop}>
              {(desktop) => (
                <Ui.Button
                  size="small"
                  onClick={() => void desktop().reveal(text(run().location_directory))}
                >
                  Show folder
                </Ui.Button>
              )}
            </Show>
            <Show when={text(run().location_state) !== "discarding"}>
              <Ui.Button
                size="small"
                variant="danger"
                onClick={() => props.commands.discard(text(run().id))}
              >
                Delete folder
              </Ui.Button>
            </Show>
          </div>
        </div>
      </Show>
      <Disclosure label="Prompt" when={Boolean(text(cold()?.prompt))}>
        <Ui.Markdown text={text(cold()?.prompt)} />
        <Show when={text(cold()?.input)}>
          <Section label="Input">
            <Ui.Markdown text={text(cold()?.input)} />
          </Section>
        </Show>
      </Disclosure>
      <Disclosure label="Identifiers">
        <Identifiers
          items={[
            { label: "Run", value: text(run().id) },
            { label: "Session", value: text(run().session_id) },
            { label: "Folder", value: text(run().directory) },
            {
              label: "Own folder",
              value:
                text(run().location_directory) === text(run().directory)
                  ? ""
                  : text(run().location_directory),
            },
            {
              label: "Model",
              value: model() ? `${model()!.providerID}/${modelText(model())}` : "",
            },
            { label: "Due", value: zonedTime(Number(run().due_at), props.timezone) },
            {
              label: "Tokens",
              value:
                run().tokens_in == null
                  ? ""
                  : `${number(run().tokens_in)} in, ${number(run().tokens_out)} out`,
            },
          ]}
        />
      </Disclosure>
    </div>
  )
}

/** The files that keep a run's folder, a page at a time. */
function FolderFiles(props: { connection: Connection; runID: string; ui: AutomataContext["ui"] }) {
  const Ui = props.ui
  const [pages, setPages] = createSignal(1)
  const files = createStream(props.connection.transport, automataRefs.files, () => ({
    filter: { sessionID: props.connection.session, runID: props.runID },
    order: "found",
    window: FILE_PAGE * pages(),
  }))
  return (
    <div class="lz-automata-files">
      <For each={files.items().map((file) => text(file.path))}>{(path) => <code>{path}</code>}</For>
      <Show when={files.after() !== 0}>
        <Ui.Button size="small" variant="ghost-muted" onClick={() => setPages(pages() + 1)}>
          More files
        </Ui.Button>
      </Show>
    </div>
  )
}

function ArtifactView(props: {
  ctx: AutomataContext
  connection: Connection
  artifact: Cell
  timezone: string
  openTask(taskID: string): void
  onFailure(message: string): void
}) {
  const Ui = props.ctx.ui
  const [revision, setRevision] = createSignal<number>()
  // Primitives: a live update brings a new row object, not another artifact, and reopens nothing.
  const artifactID = createMemo(() => text(props.artifact.id))
  const shown = createMemo(() => revision() ?? Number(props.artifact.revision))
  const revisionRow = createStream(props.connection.transport, automataRefs.revisions, () => ({
    filter: {
      sessionID: props.connection.session,
      artifactID: artifactID(),
      revision: shown(),
    },
    order: "newest",
    window: 1,
  }))
  const [pieces, setPieces] = createSignal(TEXT_PIECES)
  createEffect(on([shown, artifactID], () => setPieces(TEXT_PIECES)))
  const isText = createMemo(() => isTextMedia(text(props.artifact.media_type)))
  const contentFilter = (from = 0) => ({
    sessionID: props.connection.session,
    artifactID: artifactID(),
    revision: shown(),
    from,
  })
  const content = createStream(props.connection.transport, automataRefs.content, () => ({
    filter: contentFilter(),
    order: "content",
    // A window of one piece: another type's bytes are read when a person asks for them.
    window: isText() ? pieces() : 1,
  }))
  /** The text of the pieces held; a character split between two is decoded whole. */
  const body = createMemo(() => {
    if (!isText() || !content.loaded()) return undefined
    const decoder = new TextDecoder()
    let decoded = ""
    for (const piece of content.items())
      decoded += decoder.decode(bytesOfHex(text(piece.hex)), { stream: true })
    return decoded
  })
  const historyWindow = createGrowingWindow()
  const history = createStream(props.connection.transport, automataRefs.revisions, () => ({
    filter: { sessionID: props.connection.session, artifactID: artifactID() },
    order: "newest",
    window: historyWindow.window(),
  }))
  historyWindow.follow(history)
  const row = () => revisionRow.items()[0] as Cell | undefined
  const media = () => text(props.artifact.media_type)
  const [image, setImage] = createSignal<string>()
  let disposed = false
  let selectionVersion = 0
  createEffect(
    on([shown, artifactID, () => props.connection], () => selectionVersion++, { defer: true }),
  )
  const dropImage = () => {
    const shownImage = image()
    if (shownImage) URL.revokeObjectURL(shownImage)
    setImage(undefined)
  }
  onCleanup(() => {
    disposed = true
    dropImage()
  })
  // Another revision or artifact: the picture is of the one before.
  createEffect(on([shown, artifactID], dropImage, { defer: true }))
  /** The shown revision's exact bytes, read a few pieces at a time. */
  const read = async () => {
    const connection = props.connection
    const id = artifactID()
    const selected = shown()
    const type = media()
    const version = selectionVersion
    const current = () =>
      !disposed &&
      selectionVersion === version &&
      props.connection === connection &&
      artifactID() === id &&
      shown() === selected
    const parts: Blob[] = []
    for (;;) {
      if (!current()) return undefined
      const rows = await readWindow(connection.transport, automataRefs.content, {
        filter: {
          sessionID: connection.session,
          artifactID: id,
          revision: selected,
          from: parts.length,
        },
        order: "content",
        window: SAVE_PIECES,
      })
      if (!current()) return undefined
      for (const piece of rows) parts.push(new Blob([bytesOfHex(text(piece.hex))]))
      if (rows.length < SAVE_PIECES) return new Blob(parts, { type })
    }
  }
  const withBytes = (use: (content: Blob) => void) =>
    void read().then(
      (content) => {
        if (content) use(content)
      },
      (error: unknown) =>
        props.onFailure(`Couldn't read ${text(props.artifact.name)}: ${String(error)}`),
    )
  return (
    <div class="lz-automata-artifact">
      <div class="lz-automata-inline">
        <Show when={Number(props.artifact.revision) > 1}>
          <Ui.Menu
            label={`Revision ${shown()}`}
            trigger="button"
            icon="chevron-down"
            placement="bottom-start"
            items={history.items().map((entry) => ({
              label: `Revision ${number(entry.revision)} · ${zonedTime(Number(entry.created_at), props.timezone)}`,
              onSelect: () => setRevision(Number(entry.revision)),
            }))}
          />
        </Show>
        <Show when={text(props.artifact.task_reference)}>
          {(reference) => (
            <Ui.Button
              size="small"
              variant="ghost-muted"
              onClick={() => props.openTask(text(props.artifact.task_id))}
            >
              {reference()}
            </Ui.Button>
          )}
        </Show>
        <Show when={body() && content.after() === 0}>
          <Ui.Button
            size="small"
            variant="ghost-muted"
            icon="copy"
            onClick={() => void props.ctx.system.copy(body()!)}
          >
            Copy
          </Ui.Button>
        </Show>
      </div>
      <div class="lz-automata-inline">
        <Show when={media().startsWith("image/") && !image()}>
          <Ui.Button
            size="small"
            onClick={() => withBytes((found) => setImage(URL.createObjectURL(found)))}
          >
            Show image
          </Ui.Button>
        </Show>
        <Ui.Button
          size="small"
          variant="ghost-muted"
          icon="download"
          onClick={() => withBytes((found) => downloadBlob(text(props.artifact.name), found))}
        >
          Save file
        </Ui.Button>
      </div>
      <Show when={image()}>
        {(source) => (
          <img class="lz-automata-image" src={source()} alt={text(props.artifact.name)} />
        )}
      </Show>
      <Show when={text(row()?.note)}>
        <p class="lz-automata-note">{text(row()?.note)}</p>
      </Show>
      <Show
        when={body() !== undefined}
        fallback={
          <Show when={revisionRow.loaded()}>
            <p class="lz-automata-note">
              {media()}, {number(row()?.bytes)} bytes.
            </p>
          </Show>
        }
      >
        <Show
          when={media() === "text/markdown"}
          fallback={
            <Ui.Code
              content={body() ?? ""}
              language={text(props.artifact.name).split(".").at(-1) ?? ""}
            />
          }
        >
          <Ui.Markdown text={body() ?? ""} class="lz-automata-report" />
        </Show>
      </Show>
      <Show when={isText() && content.after() !== 0}>
        <Ui.Button
          size="small"
          variant="ghost-muted"
          onClick={() => setPieces(pieces() + TEXT_PIECES)}
        >
          Show more
        </Ui.Button>
      </Show>
    </div>
  )
}

export function AutomataDetail(props: {
  ctx: AutomataContext
  connection: Connection
  automata: AutomataRowView
  now: number
  busy: boolean
  commands: RunCommands
  onFailure(message: string): void
}) {
  const Ui = props.ctx.ui
  const [pages, setPages] = createSignal(1)
  const [openRun, setOpenRun] = createSignal<string>()
  const [openArtifact, setOpenArtifact] = createSignal<string>()
  createEffect((previous: string | undefined) => {
    const id = props.automata.id
    if (previous !== undefined && previous !== id) {
      setPages(1)
      setOpenRun(undefined)
      setOpenArtifact(undefined)
    }
    return id
  })
  const runs = createStream(props.connection.transport, automataRefs.runs, () => ({
    filter: { sessionID: props.connection.session, automataID: props.automata.id },
    order: "newest",
    window: RUN_PAGE * pages(),
  }))
  const artifactWindow = createGrowingWindow()
  const artifacts = createStream(props.connection.transport, automataRefs.artifacts, () => ({
    filter: { sessionID: props.connection.session, automataID: props.automata.id },
    order: "created",
    window: artifactWindow.window(),
  }))
  artifactWindow.follow(artifacts)
  const artifactRows = createKeyedRows(artifacts.items, (artifact) => text(artifact.id))
  const runRows = createKeyedRows(runs.items, (run) => text(run.id))
  const newest = createMemo(
    () => runs.items().find((run) => text(run.state) !== "skipped") as Cell | undefined,
  )
  const config = () => props.automata.config
  const facts = (): [string, () => string][] => [
    [
      "Next",
      () =>
        props.automata.state === "active" && props.automata.next_due_at !== null
          ? zonedTime(props.automata.next_due_at, props.automata.timezone)
          : "",
    ],
    ["Runs", () => describeSchedule(config().schedule)],
    ["Model", () => modelText(config().model) || "Agent's own"],
    ["Where", () => whereText(config())],
    ["Task", () => props.automata.task_reference ?? ""],
  ]
  const duration = (run: Cell) => {
    const from = number(run.started_at)
    const to = number(run.ended_at)
    return from !== undefined && to !== undefined && to >= from ? durationText(to - from) : ""
  }
  const counts = (run: Cell) =>
    [
      [number(run.tasks), "task"],
      [number(run.plans), "plan"],
      [number(run.artifacts), "artifact"],
    ]
      .filter(([count]) => count)
      .map(([count, noun]) => `${count} ${noun}${count === 1 ? "" : "s"}`)
      .join(", ")
  return (
    <div class="lz-automata-detail">
      <Show when={newest()}>
        {(run) => (
          <RunCallout
            ctx={props.ctx}
            run={run()}
            commands={props.commands}
            busy={props.busy}
            runnable={props.automata.state !== "archived"}
          />
        )}
      </Show>
      <dl class="lz-automata-facts">
        <For each={facts()}>
          {([label, value]) => (
            <Show when={value()}>
              <dt>{label}</dt>
              <dd>{value()}</dd>
            </Show>
          )}
        </For>
      </dl>
      <Show when={artifactRows.keys().length}>
        <Section label="Artifacts">
          <Rows columns="minmax(0, 1fr) auto auto" items={artifactRows.keys()} label="Artifacts">
            {(id) => {
              const artifact = () => artifactRows.row(id) as Cell
              return (
                <>
                  <Row
                    onSelect={() => setOpenArtifact((current) => (current === id ? undefined : id))}
                  >
                    <span class="lz-automata-clip">{text(artifact().name)}</span>
                    <span class="lz-automata-weak">r{number(artifact().revision)}</span>
                    <span class="lz-automata-weak">
                      {relativeTime(Number(artifact().updated_at), props.now)}
                    </span>
                  </Row>
                  <Show when={openArtifact() === id}>
                    <ArtifactView
                      ctx={props.ctx}
                      connection={props.connection}
                      artifact={artifact()}
                      timezone={props.automata.timezone}
                      openTask={(taskID) =>
                        props.commands.openLink({
                          kind: "task",
                          targetID: taskID,
                          taskID,
                          ownerDirectory: props.connection.project,
                          ownerSession: null,
                        })
                      }
                      onFailure={props.onFailure}
                    />
                  </Show>
                </>
              )
            }}
          </Rows>
        </Section>
      </Show>
      <Section label="Runs">
        <Show
          when={runs.items().length}
          fallback={
            <Show when={runs.loaded()}>
              <p class="lz-automata-note">
                {props.automata.state === "active"
                  ? "No runs yet. Run it now to see what it does."
                  : "No runs yet."}
              </p>
            </Show>
          }
        >
          <div class="lz-automata-runs" role="list">
            <For each={runRows.keys()}>
              {(id) => {
                const run = () => runRows.row(id) as Cell
                const view = () => runStateView(text(run().state))
                const opened = () => openRun() === id
                return (
                  <div role="listitem">
                    <button
                      type="button"
                      class="lz-automata-run"
                      aria-expanded={opened()}
                      title={zonedTime(Number(run().due_at), props.automata.timezone)}
                      onClick={() => setOpenRun(opened() ? undefined : id)}
                    >
                      <StateGlyph ui={Ui} view={view()} />
                      <span class="lz-automata-run-state">{view().word}</span>
                      <span class="lz-automata-clip lz-automata-weak">{counts(run())}</span>
                      <span class="lz-automata-weak">{duration(run())}</span>
                      <span class="lz-automata-weak">
                        {relativeTime(Number(run().ended_at ?? run().created_at), props.now)}
                      </span>
                    </button>
                    <Show when={opened()}>
                      <RunDetail
                        ctx={props.ctx}
                        connection={props.connection}
                        automataID={props.automata.id}
                        run={run()}
                        timezone={props.automata.timezone}
                        commands={props.commands}
                        runnable={props.automata.state !== "archived"}
                        showArtifact={setOpenArtifact}
                      />
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
          <Show when={runs.after() !== 0}>
            <Ui.Button size="small" variant="ghost-muted" onClick={() => setPages(pages() + 1)}>
              Earlier runs
            </Ui.Button>
          </Show>
        </Show>
      </Section>
      <Disclosure label="Prompt">
        <Ui.Markdown text={config().prompt} />
      </Disclosure>
      <Disclosure label="Identifiers">
        <Identifiers
          items={[
            { label: "Automata", value: props.automata.id },
            { label: "Revision", value: String(props.automata.revision) },
            { label: "Task", value: config().taskID },
          ]}
        />
      </Disclosure>
    </div>
  )
}
