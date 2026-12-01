import { z } from "zod"

const list = z.array(z.string())
const groups = z.array(list)
const formatMap = z.record(z.string(), list)
const config = z.strictObject({
  mode: z.enum(["strict", "mild", "weak"]).optional(),
  ignoreCase: z.boolean().optional(),
  ignoreIdentifiers: z.boolean().optional(),
  ignoreLiterals: z.boolean().optional(),
  ignoreAnnotations: z.boolean().optional(),
  formats: list.optional(),
  formatsExts: formatMap.optional(),
  formatsNames: formatMap.optional(),
  ignore: list.optional(),
  ignorePattern: list.optional(),
  codeIgnorePatterns: list.optional(),
  crossFormats: groups.optional(),
  maxLines: z.int().nonnegative().optional(),
  maxSize: z.string().optional(),
  maxGapLines: z.int().nonnegative().optional(),
  similarity: z.number().optional(),
  noGitignore: z.boolean().optional(),
  skipLocal: z.boolean().optional(),
  skipIsolated: groups.optional(),
  pattern: z.string().optional(),
})

export function capturedDuplicationConfig(source: string) {
  try {
    const result = config.safeParse(JSON.parse(source))
    return result.success ? result.data : undefined
  } catch {
    return undefined
  }
}
