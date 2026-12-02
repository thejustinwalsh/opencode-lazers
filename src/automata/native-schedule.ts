import type { Plugin } from "@opencode/plugin/effect"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import { AUTOMATA_AGENT } from "./agent-id.ts"
import type { AutomataHost } from "./host.ts"
import { AutomataSchedule, describeSchedule } from "./schedule.ts"
import type { AutomataRow, AutomataStore } from "./store.ts"

type NativeAutomation = ReturnType<typeof OpenCode.make>["experimental"]["automation"]
const TRIGGER = "lz-automata-trigger"
const action = (id: string) => ({
  type: "code" as const,
  code: `const run = await tools["${TRIGGER}"]({ id: args.id });
const result = run.output ?? run;
if (result.sessionID) console.log("LAZERS run session: " + result.sessionID);
return { state: result };`,
  args: { id },
})

/**
 * OpenCode supplies the wake. Legacy presets retain the calendar rules that cron cannot
 * represent (interval phase, end-of-month clamping, DST). The store admits the actual due slot.
 */
function wakeTrigger(row: AutomataRow) {
  const schedule = AutomataSchedule.parse(JSON.parse(row.schedule_json))
  // An interval may have an arbitrary phase. A minute wake keeps the existing phase without
  // moving any recorded due times. Calendar wakes bracket a DST-adjusted local time.
  if (schedule.kind === "interval")
    return { type: "every" as const, every: "1 minute", tz: row.timezone }
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number]
  return {
    type: "cron" as const,
    cron: `${minute} ${hour},${(hour + 1) % 24},${(hour + 2) % 24} * * *`,
    tz: row.timezone,
  }
}

export async function localNativeAutomations(): Promise<NativeAutomation | undefined> {
  const endpoint = await Service.discover()
  if (!endpoint) return undefined
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  if ((await client.server.info()).pid !== process.pid) return undefined
  return client.experimental.automation
}

/** Run under the same project lease as the old scheduler. Existing work stays live until adopt. */
export async function migrateNativeSchedules(
  store: AutomataStore,
  host: Pick<AutomataHost, "create" | "observe">,
  connect: () => Promise<NativeAutomation | undefined> = localNativeAutomations,
): Promise<void> {
  const rows = store.nativeMigrationCandidates()
  if (!rows.length) return
  const native = await connect()
  if (!native) return
  const directory = store.projectDirectory
  const inventory = await native.list({ directory })
  for (const row of rows) {
    if (row.state === "archived") continue
    const sessionID = store.reserveNativeSchedule(row.id)
    if (!(await host.observe(sessionID)).found) {
      await host.create({
        id: sessionID,
        directory,
        title: "LAZERS scheduled workflows",
        agent: AUTOMATA_AGENT,
        metadata: { lazersAutomationHost: "true" },
      })
    }
    const code = action(row.id)
    const matched = inventory.find(
      (entry) =>
        entry.sessionID === sessionID &&
        entry.directory === directory &&
        entry.action.type === "code" &&
        entry.action.code === code.code &&
        (entry.action.args as { id?: string } | undefined)?.id === row.id,
    )
    const schedule = AutomataSchedule.parse(JSON.parse(row.schedule_json))
    const installed =
      matched ??
      (await native.create({
        sessionID,
        directory,
        name: `${row.name} · ${describeSchedule(schedule)}`,
        trigger: wakeTrigger(row),
        action: code,
      }))
    if (row.state === "paused" && installed.status === "active")
      await native.pause({ automationID: installed.id })
    if (row.state === "active" && installed.status === "paused")
      await native.resume({ automationID: installed.id })
    store.adoptNativeSchedule(row.id, row.revision, row.state, installed.id)
  }
}

/** Only the native control session can claim a migrated preset, and only when it is due. */
export function registerNativeAutomataTrigger(
  ctx: Pick<Plugin.Context, "tool" | "permission">,
  store: AutomataStore,
  wake: () => void,
) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: TRIGGER,
      description: "Wake a migrated LAZERS workflow from its OpenCode Automation.",
      input: z.strictObject({ id: z.uuid() }),
      output: z.strictObject({
        runID: z.string().optional(),
        sessionID: z.string().optional(),
        state: z.string(),
      }),
      options: { codemode: true, permission: TRIGGER },
      execute: ({ id }, call) =>
        ctx.permission
          .assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: TRIGGER,
            resources: [id],
          })
          .pipe(
            Effect.flatMap(() =>
              Effect.try({
                try: () => {
                  const run = store.claimNativeDue(id, call.sessionID, Date.now())
                  if (run) wake()
                  const output = run
                    ? { runID: run.id, sessionID: run.session_id, state: run.state }
                    : { state: "not due" }
                  return { content: JSON.stringify(output), output }
                },
                catch: (error) => new Tool.Error({ message: String(error) }),
              }),
            ),
          ),
    })
  })
}
