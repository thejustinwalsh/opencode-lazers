import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"

const START = "lz-start-architect"
const guidance = `For a fresh LAZERS Architect on each run, create a code action: return { state: await tools["${START}"]({ run: runs, title: args.title, prompt: args.prompt }) }; supply title and prompt in action.args.`

const ArchitectAction = z.strictObject({
  run: z.int().nonnegative().describe("Pass the native Code Mode variable runs."),
  title: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
})

function architectAutomationIDs(automationID: string, run: number) {
  const occurrence = `${automationID}_${run}`
  return {
    // ses_aut_ is reserved for OpenCode's automation children. Architect is top-level.
    sessionID: Session.ID.make(`ses_lz_${occurrence}`),
    messageID: SessionMessage.ID.make(`msg_lz_${occurrence}`),
  }
}

export function registerArchitectAutomation(
  ctx: Pick<Plugin.Context, "tool" | "permission" | "session" | "location">,
) {
  return ctx.tool.transform((editor) => {
    // Add discovery at the native schedule-creation entry point; keep its schema and execution.
    for (const tool of editor.list()) {
      if (
        tool.name !== "automation_create" &&
        tool.id !== "automation.create" &&
        !(tool.name === "create" && tool.options?.namespace === "automation")
      )
        continue
      editor.update(tool.id, (entry) => {
        if (!entry.description.includes(START)) entry.description += `\n${guidance}`
        const cm = entry.options?.codemode
        if (typeof cm === "object" && cm.description && !cm.description.includes(START))
          entry.options = {
            ...entry.options,
            codemode: { ...cm, description: `${cm.description}\n${guidance}` },
          }
      })
    }
    editor.add({
      name: START,
      description: `Launch a fresh top-level LAZERS Architect from an OpenCode Automation. ${guidance}`,
      input: ArchitectAction,
      output: z.strictObject({ sessionID: z.string() }),
      options: { codemode: true, permission: START },
      execute: ({ run, title, prompt }, call) =>
        Effect.gen(function* () {
          const automation = call.automation
          if (!automation)
            return yield* new Tool.Error({
              message: `Schedule this tool through OpenCode's automation_create Code Mode action. ${guidance}`,
            })
          yield* ctx.permission.assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: START,
            resources: ["*"],
          })
          const { sessionID, messageID } = architectAutomationIDs(automation.id, run)
          const architect = Agent.ID.make("architect")
          // Native create and prompt reconcile repeated IDs. If a reply is lost, the same
          // occurrence keeps its original session and prompt instead of starting a second turn.
          const session = yield* ctx.session.create({
            id: sessionID,
            location: { directory: AbsolutePath.make(ctx.location.directory) },
            agent: architect,
            title: title.slice(0, 120),
            metadata: { lazersScheduledArchitect: automation.id },
          })
          if (
            session.id !== sessionID ||
            session.agent !== architect ||
            session.metadata?.lazersScheduledArchitect !== automation.id
          )
            return yield* new Tool.Error({
              message:
                "The session ID is already in use. Create a new OpenCode Automation for this workflow.",
            })
          yield* ctx.session.prompt({ sessionID, id: messageID, text: prompt })
          return { output: { sessionID }, content: `Started Architect session ${sessionID}` }
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof Tool.Error ? cause : new Tool.Error({ message: String(cause) }),
          ),
        ),
    })
  })
}
