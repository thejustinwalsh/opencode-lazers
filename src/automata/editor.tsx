import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { readWindow } from "../streams/gui.ts"
import { taskDetailRef } from "../streams/sources/tasks-ref.ts"
import { AutomataRpc, type AutomataConfig, type AutomataModel } from "./contract.ts"
import { Field, automataCommand, type AutomataUi, type Connection } from "./panel-shared.tsx"
import {
  draftConfig,
  draftOf,
  emptyDraft,
  modelText,
  previewOccurrences,
  zonedTime,
  type AutomataDraft,
  type DraftIssue,
} from "./view-model.ts"

const DAYS = ["S", "M", "T", "W", "T", "F", "S"] as const
const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const

type Choice = { providerID: string; id: string; name: string; variants: string[] }
type EditBase = {
  id: string
  revision: number
  config: AutomataConfig
  taskReference: string | null
}

/** Resolve a submitted reference through the owner's Tasks stream, not the visible session. */
async function taskOf(connection: Connection, reference: string): Promise<string | null> {
  const { session } = connection
  const [row] = await readWindow(connection.transport, taskDetailRef, {
    filter: {
      ...(session ? { scope: { kind: "project" as const, sessionID: session } } : {}),
      reference,
    },
    order: "task",
    window: 1,
  })
  return row ? String(row.task_id) : null
}

async function resolveDraft(
  draft: AutomataDraft,
  editing: EditBase | undefined,
  connection: Connection,
): Promise<ReturnType<typeof draftConfig>> {
  const reference = draft.task.trim()
  if (!reference) return draftConfig(draft, null)
  const taskID =
    reference === editing?.taskReference
      ? editing.config.taskID
      : await taskOf(connection, reference.toUpperCase())
  return taskID
    ? draftConfig(draft, taskID)
    : { issue: { field: "task", message: `No task ${reference} in this project.` } }
}

export function AutomataEditor(props: {
  ctx: AutomataUi
  connection: Connection
  /** Absent for a new one. */
  editing?: EditBase
  onClose(saved?: string): void
}) {
  const { ctx } = props
  const Ui = ctx.ui
  const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  // Keep the CAS base of the config the user started editing, not a later stream revision.
  const editing = props.editing
  // A create whose response was lost is still the same Automata.
  const id = editing?.id ?? crypto.randomUUID()
  const [draft, setDraft] = createSignal<AutomataDraft>(
    editing ? draftOf(editing.config, editing.taskReference) : emptyDraft(Date.now(), viewerZone),
  )
  const [issue, setIssue] = createSignal<DraftIssue>()
  const [failure, setFailure] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [choices, setChoices] = createSignal<Choice[]>()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const isActive = () => !disposed && props.connection.active?.() !== false
  const currentOperation = (connection = props.connection) => {
    const signal = connection.signal?.()
    return () => isActive() && !signal?.aborted && props.connection === connection
  }
  const set = (change: Partial<AutomataDraft>) => {
    setIssue(undefined)
    setFailure("")
    setDraft((previous) => ({ ...previous, ...change }))
  }
  const issueOf = (field: DraftIssue["field"]) =>
    issue()?.field === field ? issue()!.message : undefined
  const zones = createMemo(() => {
    const listed = Intl.supportedValuesOf("timeZone")
    return listed.includes("UTC") ? listed : ["UTC", ...listed]
  })
  const preview = createMemo(() =>
    previewOccurrences(draft(), Date.now())
      .map((instant) => zonedTime(instant, draft().timezone))
      .join(", then "),
  )

  const loadChoices = async () => {
    const known = choices()
    if (known) return known
    const active = currentOperation()
    const listed = await automataCommand(props.connection, (client, _caller, options) =>
      client.model.list({ location: options.location }, { signal: options.signal }),
    )
    if (!active()) return []
    const found = listed.data
      .filter((model) => model.enabled && (model.type ?? "chat") === "chat")
      .map((model) => ({
        providerID: String(model.providerID),
        id: String(model.id),
        name: model.name,
        variants: model.variants.map((variant) => String(variant.id)),
      }))
    setChoices(found)
    return found
  }
  createEffect(() => {
    // The chosen model's efforts need the catalog; a model the catalog lost keeps its stored effort.
    if (isActive() && draft().model) void loadChoices().catch(() => undefined)
  })
  const efforts = () => {
    const model = draft().model
    if (!model) return []
    return (
      choices()?.find((choice) => choice.id === model.id && choice.providerID === model.providerID)
        ?.variants ?? []
    )
  }
  const chooseModel = async () => {
    const active = currentOperation()
    let options: Choice[]
    try {
      options = await loadChoices()
    } catch (error) {
      if (active()) setFailure(`Couldn't list the models: ${String(error)}`)
      return
    }
    if (!active()) return
    const current = draft().model
    const key = (model: { providerID: string; id: string }) =>
      JSON.stringify([model.providerID, model.id])
    const chosen = await ctx.dialogs
      .select({
        title: "Choose a model",
        placeholder: "Search model name, provider, or ID",
        current: current ? key(current) : undefined,
        options: options.map((option) => ({
          title: option.name || option.id,
          value: key(option),
          group: option.providerID,
          description: `${option.providerID} ${option.id}`,
        })),
      })
      .catch(() => undefined)
    if (chosen === undefined || !active()) return
    const [providerID, modelID] = JSON.parse(chosen) as [string, string]
    const model: AutomataModel = { providerID, id: modelID }
    set({ model: current && key(current) === chosen ? current : model })
  }
  const setEffort = (variant: string | undefined) => {
    const model = draft().model
    if (!model) return
    set({
      model: { providerID: model.providerID, id: model.id, ...(variant ? { variant } : {}) },
    })
  }

  const save = async () => {
    if (busy() || !isActive()) return
    const connection = props.connection
    const active = currentOperation(connection)
    const snapshot = draft()
    setBusy(true)
    setFailure("")
    try {
      const made = await resolveDraft(snapshot, editing, connection)
      if (!active()) return
      if ("issue" in made) {
        setIssue(made.issue)
        return
      }
      const saved = await automataCommand(connection, (client, caller, options) =>
        client.rpc(AutomataRpc).save(
          {
            ...caller,
            id,
            expectedRevision: editing?.revision ?? 0,
            config: made.config,
          },
          options,
        ),
      )
      if (!active()) return
      if (saved.ok) props.onClose(id)
      else setFailure(saved.message)
    } catch (error) {
      if (active())
        setFailure(`Couldn't save: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      class="lz-automata-editor"
      aria-label={editing ? `Edit ${editing.config.name}` : "New Automata"}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <div class="lz-automata-editor-body">
        <Field label="Name" issue={issueOf("name")}>
          <Ui.TextInput
            label="Name"
            class="lz-automata-wide"
            value={draft().name}
            onInput={(name) => set({ name })}
            invalid={Boolean(issueOf("name"))}
          />
        </Field>
        <Field label="Does" issue={issueOf("kind")}>
          <Ui.Select
            label="Does"
            value={draft().kind}
            placement="bottom-start"
            options={[
              { value: "artifact", label: "Writes artifacts" },
              { value: "architect", label: "Starts an Architect" },
            ]}
            onChange={(kind) => set({ kind })}
          />
        </Field>
        <Field label="Prompt" issue={issueOf("prompt")}>
          <textarea
            class="lz-automata-prompt"
            aria-label="Prompt"
            aria-invalid={issueOf("prompt") ? "true" : undefined}
            rows={6}
            value={draft().prompt}
            onInput={(event) => set({ prompt: event.currentTarget.value })}
          />
        </Field>
        <Field label="Model" issue={issueOf("model")}>
          <div class="lz-automata-inline">
            <Ui.Button size="small" icon="chevron-down" onClick={() => void chooseModel()}>
              {draft().model ? draft().model!.id : "Agent's own model"}
            </Ui.Button>
            <Show when={draft().model}>
              {(model) => (
                <>
                  <Show when={efforts().length || model().variant}>
                    <Ui.Menu
                      label={model().variant ?? "Default effort"}
                      trigger="button"
                      icon="chevron-down"
                      items={[
                        { label: "Default effort", onSelect: () => setEffort(undefined) },
                        ...efforts().map((variant) => ({
                          label: variant,
                          onSelect: () => setEffort(variant),
                        })),
                      ]}
                    />
                  </Show>
                  <Ui.IconButton
                    icon="close"
                    size="small"
                    label={`Use the agent's own model instead of ${modelText(model())}`}
                    onClick={() => set({ model: null })}
                  />
                </>
              )}
            </Show>
          </div>
        </Field>
        <Field label="Runs" issue={issueOf("every") ?? issueOf("days") ?? issueOf("day")}>
          <div class="lz-automata-inline">
            <Ui.Select
              label="Runs"
              value={draft().frequency}
              placement="bottom-start"
              options={[
                { value: "interval", label: "Every" },
                { value: "daily", label: "Daily" },
                { value: "weekly", label: "Weekly" },
                { value: "monthly", label: "Monthly" },
              ]}
              onChange={(frequency) => set({ frequency })}
            />
            <Show when={draft().frequency === "interval"}>
              <input
                class="lz-automata-number"
                type="number"
                min="1"
                aria-label="How many"
                value={draft().every}
                onInput={(event) => set({ every: event.currentTarget.value })}
              />
              <Ui.Select
                label="Unit"
                value={draft().unit}
                placement="bottom-start"
                options={[
                  { value: "minutes", label: "minutes" },
                  { value: "hours", label: "hours" },
                  { value: "days", label: "days" },
                ]}
                onChange={(unit) => set({ unit })}
              />
            </Show>
            <Show when={draft().frequency === "monthly"}>
              <span>on day</span>
              <input
                class="lz-automata-number"
                type="number"
                min="1"
                max="31"
                aria-label="Day of the month"
                value={draft().day}
                onInput={(event) => set({ day: event.currentTarget.value })}
              />
            </Show>
          </div>
          <Show when={draft().frequency === "weekly"}>
            <div class="lz-automata-days" role="group" aria-label="Days">
              <For each={DAYS}>
                {(label, index) => (
                  <button
                    type="button"
                    aria-label={DAY_NAMES[index()]}
                    aria-pressed={draft().days.includes(index())}
                    onClick={() =>
                      set({
                        days: draft().days.includes(index())
                          ? draft().days.filter((day) => day !== index())
                          : [...draft().days, index()],
                      })
                    }
                  >
                    {label}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </Field>
        <Show when={draft().frequency !== "interval"}>
          <Field label="At" issue={issueOf("time")}>
            <input
              class="lz-automata-time"
              type="time"
              aria-label="Time"
              value={draft().time}
              onInput={(event) => set({ time: event.currentTarget.value })}
            />
          </Field>
        </Show>
        <Field label="Time zone" issue={issueOf("timezone")}>
          <Ui.Select
            label="Time zone"
            class="lz-automata-wide"
            value={draft().timezone}
            placement="bottom-start"
            options={zones().map((zone) => ({ value: zone, label: zone }))}
            onChange={(timezone) => set({ timezone })}
          />
        </Field>
        <Show when={preview()}>
          <p class="lz-automata-preview">Next: {preview()}</p>
        </Show>
        <Field label="Where" issue={issueOf("location") ?? issueOf("directory")}>
          <Ui.Select
            label="Where"
            value={draft().location}
            placement="bottom-start"
            options={[
              { value: "project", label: "This project" },
              { value: "directory", label: "Another folder" },
              { value: "on-demand", label: "A new folder each run" },
            ]}
            onChange={(location) => set({ location })}
          />
          <Show when={draft().location === "directory"}>
            <Ui.TextInput
              label="Folder"
              class="lz-automata-wide"
              placeholder="/absolute/path"
              value={draft().directory}
              onInput={(directory) => set({ directory })}
              invalid={Boolean(issueOf("directory"))}
            />
          </Show>
        </Field>
        <Field label="Task" issue={issueOf("task")}>
          <Ui.TextInput
            label="Task reference"
            class="lz-automata-wide"
            placeholder="Optional, such as LZ-12"
            value={draft().task}
            onInput={(task) => set({ task })}
            invalid={Boolean(issueOf("task"))}
          />
        </Field>
        <Show when={failure()}>
          <p class="lz-automata-issue" role="alert">
            {failure()}
          </p>
        </Show>
      </div>
      <div class="lz-automata-editor-actions">
        <Ui.Button size="small" variant="ghost-muted" onClick={() => props.onClose()}>
          Cancel
        </Ui.Button>
        <Ui.Button size="small" variant="contrast" type="submit" busy={busy()}>
          {editing ? "Save" : "Create"}
        </Ui.Button>
      </div>
    </form>
  )
}
