import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import type { PlanLinkDetail } from "./links.ts"

const link = z.json() as unknown as z.ZodType<PlanLinkDetail>

const NativePlanningListInput = z.strictObject({
  sessionID: z.string().min(1).max(200),
  limit: z.int().min(1).max(100).default(25),
  after: z.string().min(1).max(200).optional(),
})
const NativePlanningListOutput = z.strictObject({
  projectDirectory: z.string(),
  items: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      state: z.string(),
      revision: z.int().nonnegative(),
      createdAt: z.number(),
      updatedAt: z.number(),
    }),
  ),
  next: z.string().nullable(),
})
const NativePlanningDetailInput = z.strictObject({
  sessionID: z.string().min(1).max(200),
  planningID: z.uuid(),
})
const NativePlanningDetailOutput = z.json()
const Changed = z.strictObject({ projectDirectory: z.string(), version: z.int().nonnegative() })

export const PlanningRpc = Rpc.define({
  id: "lz.planning",
  events: { changed: { schema: Changed } },
  methods: {
    nativeList: { input: NativePlanningListInput, output: NativePlanningListOutput },
    nativeDetail: { input: NativePlanningDetailInput, output: NativePlanningDetailOutput },
    /** Only what a link needs to decide the plan belongs to the caller's project. */
    resolve: { input: z.strictObject({ planningID: z.uuid() }), output: link },
  },
})
