import { z } from "zod"

/** A declaration supplied by the symbol producer. Paths are project relative. */
export const CallerSymbolSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  qualifiedName: z.string().min(1),
  path: z.string().min(1),
  startLine: z.number().int().positive(),
  startCol: z.number().int().nonnegative().optional(),
  endCol: z.number().int().nonnegative().optional(),
  endLine: z.number().int().positive(),
  /** Set by the caller when this declaration also appears in the changed head source. */
  changed: z.boolean().optional(),
})
export type CallerSymbol = z.infer<typeof CallerSymbolSchema>

export const CallerFileSchema = z.strictObject({
  path: z.string().min(1),
  text: z.string().max(2_000_000),
  /** True when the file is present in the base and head source. */
  changed: z.boolean().optional(),
  /** The file list was paged and this file is only a partial read. */
  truncated: z.boolean().optional(),
})
export type CallerFile = z.infer<typeof CallerFileSchema>

export const CallerRelationSchema = z.strictObject({
  id: z.string().min(1),
  targetID: z.string().min(1),
  targetName: z.string().min(1),
  targetPath: z.string().min(1),
  callerName: z.string().min(1),
  callerPath: z.string().min(1),
  callerStartLine: z.number().int().positive(),
  kind: z.enum(["call", "reference"]),
  status: z.enum(["updated", "untouched", "unknown"]),
  resolution: z.literal("exact"),
  /** Number of references from this caller to the changed target. */
  references: z.number().int().positive(),
})
export type CallerRelation = z.infer<typeof CallerRelationSchema>

export const CallerGraphSchema = z.strictObject({
  relations: z.array(CallerRelationSchema).max(1000),
  coverage: z.enum(["complete", "partial", "unavailable"]),
  reason: z.string().nullable(),
  filesScanned: z.number().int().nonnegative(),
})
export type CallerGraph = z.infer<typeof CallerGraphSchema>

export type CallerGraphInput = {
  targets: readonly CallerSymbol[]
  files: readonly CallerFile[]
  /** Symbols in the head source. Used only to label an otherwise matched caller. */
  headSymbols?: readonly CallerSymbol[]
  /** Files that could not be read or parsed. This makes partial coverage explicit. */
  gaps?: readonly string[]
  limit?: number
}
