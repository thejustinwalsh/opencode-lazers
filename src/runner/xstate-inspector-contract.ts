import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

const SessionInput = z.strictObject({ sessionID: z.string().min(1).max(200) })
const Status = z.strictObject({
  enabled: z.boolean(),
  connection: z.enum(["stopped", "connecting", "running", "error"]),
  inspectorURL: z.string().nullable(),
  machineCount: z.number().int().nonnegative(),
  error: z.string().nullable(),
})

export const Inspector = Rpc.define({
  id: "lazers.inspector",
  events: {},
  methods: {
    status: { input: SessionInput, output: Status },
    start: { input: SessionInput, output: Status },
    stop: { input: SessionInput, output: Status },
  },
})

export type InspectorStatus = z.infer<typeof Status>
