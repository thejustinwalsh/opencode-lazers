import { Plugin } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import type { JSX } from "solid-js"
import { Label } from "../details/components.tsx"
import { Projects, ProjectSetupSummarySchema } from "./contract.ts"
import type { ProfileRevisionView, ProjectSetupSummary, ProjectView } from "./contract.ts"
import { revisionViewOf } from "./overview-view.ts"
import type { Columns } from "../streams/frame.ts"
import { createStream, type GuiStream, type StreamsTransport } from "../streams/gui.ts"
import type { SourceRef } from "../streams/source.ts"
import { projectsRefs } from "../streams/sources/projects-ref.ts"
import type { ProjectProfile } from "./profile.ts"
import { startSetupInSession } from "./setup-notice.tsx"

type Ctx = Parameters<Plugin.Setup>[0]
type Proof = ProfileRevisionView["proofs"][number]

/** What the editor opens with when a project has no profile: a shape to fill in, not a default. */
const TEMPLATE = {
  toolchains: [],
  verify: [{ id: "check", command: "" }],
  fix: [],
  env: [],
  audit: "fallow",
  source: { include: [], exclude: [] },
}

const asProfile = (value: unknown) => value as ProjectProfile
const lastLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .pop()

function proofLabel(proof: Proof | undefined): {
  tone: "success" | "critical" | "neutral"
  text: string
} {
  if (proof?.outcome === "proven") return { tone: "success", text: "Proven" }
  if (proof?.outcome === "failed") return { tone: "critical", text: "Failed" }
  return { tone: "neutral", text: "Not run" }
}

/** A failed proof's exit code and the last line it printed, so the owner sees why. */
function failureNote(proof: Proof | undefined): string | undefined {
  if (proof?.outcome !== "failed") return undefined
  return [
    proof.exitCode === null ? undefined : `exit ${proof.exitCode}`,
    lastLine(proof.stderrTail) ?? lastLine(proof.stdoutTail) ?? proof.reason,
  ]
    .filter(Boolean)
    .join(": ")
}

type VerificationStatus = {
  label: string
  tone: "success" | "critical" | "neutral"
  detail: string
}

/**
 * Turns the stored setup summary into the small amount of context Settings needs. The proof
 * counts are historical evidence about the saved profile; they are deliberately not presented as
 * live task health. Keeping this derived here avoids adding another project lifecycle state.
 */
function verificationStatus(row: ProjectSetupSummary | undefined): VerificationStatus | undefined {
  if (!row) return undefined
  if (row.state === "no-profile")
    return {
      label: "Not set up",
      tone: "neutral",
      detail:
        "No project profile is stored. Run setup from an open project session so the Architect can discover the commands this project should verify.",
    }
  if (row.state === "invalid-unreadable")
    return {
      label: "Profile unreadable",
      tone: "critical",
      detail:
        `Revision ${row.revision} cannot be read safely. Run setup again to replace the unreadable profile before dispatching work.`,
    }

  const { total, proven, failed, notRun } = row.proofCounts
  if (failed > 0)
    return {
      label: `Profile active · revision ${row.revision}`,
      tone: "critical",
      detail: `${failed} of ${total} setup proof(s) failed${notRun ? ` and ${notRun} were not run` : ""}. The previous profile remains active; fix the project and run setup again.`,
    }
  if (total === 0 || notRun > 0)
    return {
      label: `Profile active · revision ${row.revision}`,
      tone: "neutral",
      detail:
        total === 0
          ? "No setup proof is recorded for this profile. Run setup again to verify it."
          : `${proven} of ${total} setup proof(s) passed; ${notRun} were not run. Run setup again to complete verification.`,
    }
  return {
    label: `Profile active · revision ${row.revision}`,
    tone: "success",
    detail: `${proven} setup proof(s) passed. This is recorded setup evidence, not current task health; run setup again after changing the project.`,
  }
}

/** A stream that holds every row of its filter: the window doubles while rows remain after it. */
function wholeList<F, C extends Columns>(
  transport: StreamsTransport,
  source: SourceRef<F, C>,
  options: () => { filter: F; order: string },
): GuiStream<C> {
  const [window, setWindow] = createSignal(16)
  const stream = createStream(transport, source, () => ({ ...options(), window: window() }))
  createEffect(() => {
    if (stream.loaded() && stream.after() !== 0) setWindow((current) => current * 2)
  })
  return stream
}

/**
 * The Verification group of one project in Settings: the active profile with each command's
 * proof, its earlier revisions, and an editor for the same JSON the Architect sets and the store
 * keeps (one document, one schema). A save is active at once.
 */
export function VerificationGroup(props: {
  ctx: Ctx
  project: ProjectView
  transport: StreamsTransport
}): JSX.Element {
  const { ctx } = props
  const Ui = ctx.ui
  const rpc = () => ctx.client.rpc(Projects)
  const [editing, setEditing] = createSignal(false)
  const [text, setText] = createSignal("")
  const [reason, setReason] = createSignal("")
  const [problem, setProblem] = createSignal<string | undefined>()
  const [busy, setBusy] = createSignal(false)

  const summary = createStream(props.transport, projectsRefs.setup, () => ({
    filter: { key: props.project.key },
    order: "key",
    window: 1,
  }))
  const summaryRow = createMemo(() => {
    const parsed = ProjectSetupSummarySchema.safeParse(summary.items()[0])
    return parsed.success ? parsed.data : undefined
  })
  const status = createMemo(() => verificationStatus(summaryRow()))

  // Three streams over the stored revisions: the active one with its document (`window: 1`), its
  // proofs, and the earlier ones. A save, a setup or an Architect revision shows when stored.
  const active = createStream(props.transport, projectsRefs.revisions, () => ({
    filter: { key: props.project.key, state: "active" as const },
    order: "newest",
    window: 1,
  }))
  const activeRow = () => active.items()[0]
  const proofs = wholeList(props.transport, projectsRefs.proofs, () => ({
    filter: { revisionID: Number(activeRow()?.id ?? -1) },
    order: "recorded",
  }))
  const history = wholeList(props.transport, projectsRefs.revisions, () => ({
    filter: { key: props.project.key, state: "superseded" as const },
    order: "newest",
  }))
  const view = createMemo(() => {
    const row = activeRow()
    const current = row ? revisionViewOf(row, proofs.items()) : undefined
    return {
      ...(current ? { active: current } : {}),
      history: history.items().flatMap((item) => revisionViewOf(item, []) ?? []),
    }
  })
  const seed = () => {
    const current = view()
    const source = current?.active?.profile ?? TEMPLATE
    return JSON.stringify(source, null, 2)
  }
  /** Starts setup through a session of one of the project's checkouts, which the server can answer for. */
  const runSetup = async () => {
    const own = props.project.checkouts
    const found = ctx.sessions
      .list()
      .find((ref) => ref.location?.directory !== undefined && own.includes(ref.location.directory))
    if (!found?.location) {
      ctx.toast.show({
        title: "Open a session in this project first",
        description: "Setup starts from a session of the project.",
      })
      return
    }
    await startSetupInSession(ctx, {
      id: found.id,
      server: found.server,
      directory: found.location.directory,
    })
  }
  const openEditor = () => {
    setText(seed())
    setReason("")
    setProblem(undefined)
    setEditing(true)
  }
  const save = async () => {
    let profile: unknown
    try {
      profile = JSON.parse(text())
    } catch (error) {
      setProblem(`Not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const why = reason().trim()
    if (!why) {
      setProblem("Say why the profile changes.")
      return
    }
    setBusy(true)
    setProblem(undefined)
    // A proof runs every command once and can take minutes: no 5 s timeout, only the plugin's signal.
    const toast = ctx.toast.show({
      title: "Proving the profile",
      description: "Running each command once in a separate worktree.",
      variant: "loading",
      persistent: true,
    })
    try {
      const outcome = await rpc().saveProfile(
        { key: props.project.key, profile, reason: why },
        { signal: ctx.signal },
      )
      if (!outcome.ok) setProblem(outcome.message)
      else setEditing(false)
    } catch {
      setProblem("Could not prove the profile. Try again.")
    } finally {
      toast.dismiss()
      setBusy(false)
    }
  }
  const Cmd = (cmd: { command: string; proof?: Proof | undefined; fixOrInstall?: boolean }) => {
    const label = proofLabel(cmd.proof)
    return (
      <div class="lazers-verification-command">
        <code>{cmd.command}</code>
        <Label tone={label.tone}>{label.text}</Label>
        <Show when={failureNote(cmd.proof)}>
          {(note) => <span class="lazers-projects-refusal">{note()}</span>}
        </Show>
        <Show when={cmd.fixOrInstall && cmd.proof?.outcome !== "proven"}>
          <span class="lazers-projects-note">Not run unattended</span>
        </Show>
      </div>
    )
  }
  const Revision = (rev: { revision: ProfileRevisionView }) => {
    const profile = () => asProfile(rev.revision.profile)
    const proofOf = (key: string) => rev.revision.proofs.find((proof) => proof.key === key)
    return (
      <div class="lazers-verification-body">
        <div>Toolchains: {profile().toolchains.join(", ") || "none"}</div>
        <For each={profile().verify}>
          {(entry) => (
            <div>
              <span class="lazers-projects-note">verify {entry.id}</span>
              <Cmd command={entry.command} proof={proofOf(`verify:${entry.id}`)} />
            </div>
          )}
        </For>
        <Show when={profile().install}>
          {(install) => (
            <div>
              <span class="lazers-projects-note">install</span>
              <Cmd command={install()} proof={proofOf("install:0")} fixOrInstall />
            </div>
          )}
        </Show>
        <For each={profile().fix}>
          {(entry, index) => (
            <div>
              <span class="lazers-projects-note">fix {entry.files?.join(", ")}</span>
              <Cmd command={entry.command} proof={proofOf(`fix:${index()}`)} fixOrInstall />
            </div>
          )}
        </For>
        <div>Audit: {profile().audit === "fallow" ? "Fallow" : "Off"}</div>
        <div>Source include: {profile().source.include.join(", ")}</div>
        <div>Source exclude: {profile().source.exclude.join(", ") || "none"}</div>
        <For each={profile().env}>
          {(name) => (
            <div>
              <code>{name}</code>
              <Show when={rev.revision.credentialLikeEnv.includes(name)}>
                <Label tone="warning">Credential</Label>
              </Show>
            </div>
          )}
        </For>
      </div>
    )
  }

  return (
    <>
      <Ui.SettingsRow
        title={<span class="lazers-projects-name">Verification</span>}
        description={
          <span class="lazers-projects-detail">
            <Show when={summary.error()}>
              <span class="lazers-projects-refusal" role="alert">
                Setup status unavailable.
              </span>
            </Show>
            <Show when={!summary.error() && !summary.loaded()}>
              <span class="lazers-projects-note">Loading setup status…</span>
            </Show>
            <Show when={!summary.error() && summary.loaded() && !summaryRow()}>
              <span class="lazers-projects-note">Project not found.</span>
            </Show>
            <Show when={!summary.error() && summary.loaded() && summaryRow()}>
              <Show when={status()}>
                {(current) => (
                  <span class="lazers-projects-status" role="status">
                    <span class="lazers-projects-status-line">
                      <Label tone={current().tone}>{current().label}</Label>
                      <Show when={summaryRow()?.proofDate}>
                        <span class="lazers-projects-note">
                          recorded {new Date(summaryRow()!.proofDate!).toLocaleDateString()}
                        </span>
                      </Show>
                    </span>
                    <span class="lazers-projects-note">{current().detail}</span>
                  </span>
                )}
              </Show>
            </Show>
            <details>
              <summary>Advanced profile details</summary>
              <Show when={view()?.active}>
                {(active) => (
                  <>
                    <span class="lazers-projects-note">
                      Revision {active().revision}, set by {active().author.kind}{" "}
                      {new Date(active().createdAt).toLocaleDateString()}: {active().reason}
                    </span>
                    <Show when={active().mapPreview}>
                      {(map) => (
                        <span class="lazers-projects-note">
                          Map: {map().files} files, {map().names} names, {map().tokens} tokens
                        </span>
                      )}
                    </Show>
                    <Revision revision={active()} />
                  </>
                )}
              </Show>
              <Show when={(view()?.history.length ?? 0) > 0}>
                <div class="lazers-projects-detail">
                  <span>Earlier revisions</span>
                  <For each={view()?.history ?? []}>
                    {(revision) => (
                      <span class="lazers-projects-note">
                        Revision {revision.revision}, set by {revision.author.kind}{" "}
                        {new Date(revision.createdAt).toLocaleDateString()}: {revision.reason}
                      </span>
                    )}
                  </For>
                </div>
              </Show>
            </details>
            <Show when={problem()}>
              {(message) => (
                <span class="lazers-projects-refusal" role="alert">
                  {message()}
                </span>
              )}
            </Show>
          </span>
        }
      >
        <div class="lazers-projects-controls">
          <Show when={!editing()}>
            <Ui.Button size="small" onClick={() => void runSetup()}>
              {props.project.profile.state === "none" ? "Set up" : "Run setup again"}
            </Ui.Button>
            <Ui.Button size="small" variant="ghost" onClick={openEditor}>
              Edit
            </Ui.Button>
          </Show>
        </div>
      </Ui.SettingsRow>
      <Show when={editing()}>
        <Ui.SettingsRow
          title={<span class="lazers-projects-name">Profile JSON</span>}
          description={
            <span class="lazers-projects-detail">
              <textarea
                aria-label="Profile JSON"
                class="lazers-verification-editor"
                rows={18}
                spellcheck={false}
                value={text()}
                onInput={(event) => setText(event.currentTarget.value)}
              />
              <Ui.TextInput label="Reason" value={reason()} onInput={setReason} />
            </span>
          }
        >
          <div class="lazers-projects-controls">
            <Ui.Button size="small" onClick={() => void save()}>
              Save
            </Ui.Button>
            <Ui.Button size="small" variant="ghost" onClick={() => !busy() && setEditing(false)}>
              Cancel
            </Ui.Button>
          </div>
        </Ui.SettingsRow>
      </Show>
    </>
  )
}

export const verificationStyles = `
.lazers-verification-body { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--text-weak); }
.lazers-projects-status { display:flex; flex-direction:column; gap:3px; }
.lazers-projects-status-line { display:flex; align-items:center; flex-wrap:wrap; gap:6px 8px; }
.lazers-verification-command { display:flex; align-items:center; flex-wrap:wrap; gap:6px 8px; }
.lazers-verification-command code, .lazers-verification-change code { font-family:var(--font-family-mono, ui-monospace, monospace); color:var(--text-strong); overflow-wrap:anywhere; }
.lazers-verification-change { font-size:12px; color:var(--text-weak); }
.lazers-verification-editor { width:100%; font-family:var(--font-family-mono, ui-monospace, monospace); font-size:12px; }
`
