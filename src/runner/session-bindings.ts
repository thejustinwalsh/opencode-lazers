import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

const Binding = z.strictObject({ sessionID: z.string() })

const Input = z.strictObject({
  cursor: z.string().max(4096).optional(),
  limit: z.number().int().min(1).max(100).optional(),
})

const Output = z.strictObject({
  items: z.array(Binding),
  nextCursor: z.string().nullable(),
})

export const SessionBindings = Rpc.define({
  id: "lz.session-bindings",
  events: {},
  methods: {
    list: { input: Input, output: Output },
  },
})
