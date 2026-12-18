import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

const SessionInput = z.strictObject({ sessionID: z.string().min(1).max(200) })
const Status = z.strictObject({
  enabled: z.boolean(),
  sessionID: z.string().nullable(),
  taskID: z.string().nullable(),
  taskRef: z.string().nullable(),
  relayURL: z.string().nullable(),
  connection: z.enum(["stopped", "connecting", "running", "error"]),
  error: z.string().nullable(),
})

export const Inspector = Rpc.define({
  id: "lazers.inspector",
  events: {},
  methods: {
    status: { input: SessionInput, output: Status },
    start: {
      input: SessionInput.extend({
        taskReference: z.string().min(1).max(200),
        relayURL: z.string().url().max(2000),
      }),
      output: Status,
    },
    stop: { input: SessionInput, output: Status },
  },
})

export type InspectorStatus = z.infer<typeof Status>
