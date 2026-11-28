import { z } from "zod"
import { CodeReviewSymbolSchema } from "./contract.ts"

const Hash = z.string().regex(/^[0-9a-f]{64}$/)

export const SymbolWorkerRequestSchema = z.strictObject({
  source: z.string().max(2_000_000),
  grammar: z.enum(["typescript", "tsx", "javascript", "rust", "python"]),
  indexID: Hash,
})
export type SymbolWorkerRequest = z.infer<typeof SymbolWorkerRequestSchema>

const InternalSymbolFactSchema = z.strictObject({
  symbol: CodeReviewSymbolSchema,
  occurrence: z.number().int().nonnegative(),
  ownHash: Hash,
  shapeHash: Hash,
  signatureHash: Hash.nullable(),
  ownTextHash: Hash,
})
export type InternalSymbolFact = z.infer<typeof InternalSymbolFactSchema>

export const SymbolWorkerResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    state: z.enum(["parsed", "syntax-error"]),
    facts: z.array(InternalSymbolFactSchema).max(10_000),
  }),
  z.strictObject({
    ok: z.literal(false),
  }),
])
