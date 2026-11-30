import { z } from "zod"

const Hash = z.string().regex(/^[0-9a-f]{64}$/)

export const SourceSearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(256),
  limit: z.number().int().min(1).max(20).optional(),
})
export type SourceSearchInput = z.infer<typeof SourceSearchInputSchema>

export const SourceSearchRangeSchema = z
  .strictObject({
    startLine: z.number().int().positive(),
    startCol: z.number().int().nonnegative(),
    endLine: z.number().int().positive(),
    endCol: z.number().int().nonnegative(),
  })
  .refine(
    ({ startLine, startCol, endLine, endCol }) =>
      endLine > startLine || (endLine === startLine && endCol >= startCol),
  )
export type SourceSearchRange = z.infer<typeof SourceSearchRangeSchema>

export const SourceIdentitySchema = z.strictObject({
  id: Hash,
  path: z.string().min(1).max(1024),
  revision: z.string().max(64).nullable(),
  contentHash: Hash,
})
export type SourceIdentity = z.infer<typeof SourceIdentitySchema>

const SourceSearchSymbolSchema = z.strictObject({
  id: Hash,
  name: z.string().min(1).max(160),
  qualifiedName: z.string().min(1).max(512),
  kind: z.enum([
    "function",
    "method",
    "class",
    "type",
    "const",
    "module",
    "impl",
    "trait",
    "export",
  ]),
})

export const SourceSearchHitSchema = z.strictObject({
  id: z.string().min(1).max(8192),
  source: SourceIdentitySchema,
  symbol: SourceSearchSymbolSchema.nullable(),
  range: SourceSearchRangeSchema,
  parseState: z.enum(["parsed", "syntax-error", "no-grammar", "unavailable"]),
  matchKind: z.enum(["path", "name", "literal", "lexical"]),
  score: z.number().int().nonnegative(),
  context: z.string().max(8192),
  truncated: z.boolean(),
})
export type SourceSearchHit = z.infer<typeof SourceSearchHitSchema>

export const SourceSearchOutputSchema = z.strictObject({
  query: z.string().min(1).max(256),
  hits: z.array(SourceSearchHitSchema).max(20),
  hasMore: z.boolean(),
  coverage: z.strictObject({
    status: z.enum(["complete", "partial"]),
    selectedFiles: z.number().int().nonnegative(),
    scannedFiles: z.number().int().nonnegative(),
    omittedFiles: z.number().int().nonnegative(),
    reason: z.enum(["source-limit", "byte-limit", "fact-limit", "unreadable-source"]).nullable(),
  }),
  metrics: z.strictObject({
    elapsedMs: z.number().nonnegative(),
    processCpuMs: z.number().nonnegative(),
    rssBeforeBytes: z.number().int().nonnegative(),
    rssAfterBytes: z.number().int().nonnegative(),
    filesRead: z.number().int().nonnegative(),
    bytesRead: z.number().int().nonnegative(),
    cacheHits: z.number().int().nonnegative(),
    parsedFiles: z.number().int().nonnegative(),
    indexedFactBytes: z.number().int().nonnegative(),
    indexingElapsedMs: z.number().nonnegative(),
    indexingCpuMs: z.number().nonnegative(),
    indexingRssBeforeBytes: z.number().int().nonnegative(),
    indexingRssAfterBytes: z.number().int().nonnegative(),
    contextTokens: z.number().int().nonnegative().nullable(),
  }),
})
export type SourceSearchOutput = z.infer<typeof SourceSearchOutputSchema>

export const SourceExpandInputSchema = z.strictObject({
  hitIDs: z.array(z.string().min(1).max(8192)).min(1).max(10),
})
export type SourceExpandInput = z.infer<typeof SourceExpandInputSchema>

export const SourceExpandResultSchema = z.strictObject({
  hitID: z.string().min(1).max(8192),
  status: z.enum(["ready", "stale", "denied", "unsupported", "unavailable"]),
  source: SourceIdentitySchema.nullable(),
  symbol: SourceSearchSymbolSchema.nullable(),
  range: SourceSearchRangeSchema.nullable(),
  parseState: z.enum(["parsed", "syntax-error", "no-grammar", "unavailable"]).nullable(),
  code: z.string().max(32_000).nullable(),
  truncated: z.boolean(),
})

export const SourceExpandOutputSchema = z.strictObject({
  expansions: z.array(SourceExpandResultSchema).max(10),
})
export type SourceExpandOutput = z.infer<typeof SourceExpandOutputSchema>
