import { createEffect, createSignal, on, onCleanup, Show } from "solid-js"
import { unwrap } from "solid-js/store"
import { AutomataRpc } from "./contract.ts"
import { downloadBlob } from "./content.ts"
import type { AutomataContext, Connection } from "./panel-shared.tsx"

type App = { label: string; command: string; terminal?: boolean }
type LocalAction = "reveal" | "copy" | App

/** Native launch receives a path, never artifact text or a shell command. */
async function openCopy(ctx: AutomataContext, action: LocalAction, path: string) {
  if (action === "copy") return ctx.system.copy(path)
  const desktop = ctx.desktop
  if (!desktop) return
  if (action === "reveal") {
    if (!(await desktop.reveal(path)))
      throw new Error("The file manager could not reveal the file.")
    return
  }
  const target = action.terminal ? path.replace(/[\\/][^\\/]+$/, "") : path
  await desktop.launch(target, action.command)
}

const apps = (os: string): App[] => [
  { label: "Visual Studio Code", command: os === "macos" ? "Visual Studio Code" : "code" },
  { label: "Cursor", command: os === "macos" ? "Cursor" : "cursor" },
  { label: "Zed", command: os === "macos" ? "Zed" : "zed" },
  { label: "Sublime Text", command: "Sublime Text" },
  ...(os === "macos"
    ? [
        { label: "TextMate", command: "TextMate" },
        { label: "Antigravity", command: "Antigravity" },
        { label: "Xcode", command: "Xcode" },
        { label: "Android Studio", command: "Android Studio" },
      ]
    : []),
  ...(os === "macos"
    ? [
        { label: "Terminal", command: "Terminal", terminal: true },
        { label: "iTerm", command: "iTerm", terminal: true },
        { label: "Ghostty", command: "Ghostty", terminal: true },
        { label: "Warp", command: "Warp", terminal: true },
      ]
    : os === "windows"
      ? [
          { label: "Windows Terminal", command: "wt", terminal: true },
          { label: "PowerShell", command: "powershell", terminal: true },
        ]
      : []),
]

export function ArtifactActions(props: {
  ctx: AutomataContext
  connection: Connection
  artifactID: string
  ownerID: string
  revision: number
  name: string
  read(): Promise<Blob | undefined>
  onFailure(message: string): void
}) {
  const Ui = props.ctx.ui
  const desktop = props.ctx.desktop
  const [installed, setInstalled] = createSignal<App[]>([])
  let version = 0
  let disposed = false
  const binding = () => {
    const server = props.ctx.servers.get(props.connection.server)
    return server &&
      unwrap(server.client) === unwrap(props.connection.client) &&
      typeof server.local === "boolean"
      ? server
      : undefined
  }
  createEffect(
    on(
      [
        () => props.artifactID,
        () => props.ownerID,
        () => props.revision,
        () => props.connection,
        binding,
        () => binding()?.local,
      ],
      (values, previous) => {
        if (values.some((value, index) => value !== previous?.[index])) version++
      },
      { defer: true },
    ),
  )
  onCleanup(() => {
    disposed = true
    version++
  })
  createEffect(() => {
    if (!desktop || binding()?.local !== true) {
      setInstalled([])
      return
    }
    let live = true
    onCleanup(() => {
      live = false
    })
    void Promise.all(
      apps(desktop.os).map(async (app) => ({ app, found: await desktop.installed(app.command) })),
    )
      .then((checks) => {
        if (live && !disposed)
          setInstalled(checks.filter((entry) => entry.found).map((entry) => entry.app))
      })
      .catch((error: unknown) => {
        if (live && !disposed) props.onFailure(`Couldn't find installed apps: ${String(error)}`)
      })
  })
  const selected = () => {
    const server = binding()
    if (!server) return
    const local = server.local
    const connection = props.connection
    const id = props.artifactID
    const owner = props.ownerID
    const revision = props.revision
    const started = version
    const current = () =>
      !disposed &&
      started === version &&
      props.connection === connection &&
      props.artifactID === id &&
      props.ownerID === owner &&
      props.revision === revision &&
      binding() === server &&
      server.local === local
    return { connection, id, revision, local, current }
  }
  const open = async (action: LocalAction, target: NonNullable<ReturnType<typeof selected>>) => {
    if (!desktop || !target.local) return
    const { connection, id, revision } = target
    const result = await connection.client
      .rpc(AutomataRpc)
      .materialize(
        { sessionID: connection.session, artifactID: id, revision },
        { location: { directory: connection.project } },
      )
    if (!target.current()) return
    if (!result.ok) throw new Error(result.message)
    await openCopy(props.ctx, action, result.path)
  }
  const run = async (action: LocalAction | "download") => {
    const target = selected()
    if (!target) return
    try {
      if (action === "download") {
        const bytes = await props.read()
        if (bytes && target.current()) downloadBlob(props.name, bytes)
      } else await open(action, target)
    } catch (error) {
      if (target.current())
        props.onFailure(
          `Couldn't ${action === "download" ? "download" : "open"} ${props.name}: ${String(error)}`,
        )
    }
  }
  return (
    <Show
      when={binding()}
      fallback={<span class="lz-automata-note">Artifact connection unavailable.</span>}
    >
      <Show
        when={desktop && binding()?.local}
        fallback={
          <>
            <Show when={binding()?.local === false}>
              <span class="lz-automata-note">Remote artifact</span>
            </Show>
            <Ui.Button
              size="small"
              variant="ghost-muted"
              icon="download"
              onClick={() => void run("download")}
            >
              Download
            </Ui.Button>
          </>
        }
      >
        <Ui.Menu
          label="Open in"
          trigger="button"
          icon="chevron-down"
          placement="bottom-start"
          items={[
            {
              label:
                desktop?.os === "macos"
                  ? "Finder"
                  : desktop?.os === "windows"
                    ? "File Explorer"
                    : "File Manager",
              onSelect: () => void run("reveal"),
            },
            ...installed().map((app) => ({ label: app.label, onSelect: () => void run(app) })),
            { label: "Copy path", onSelect: () => void run("copy") },
          ]}
        />
      </Show>
    </Show>
  )
}
