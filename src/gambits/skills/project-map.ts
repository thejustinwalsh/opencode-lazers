import { realpath, stat } from "node:fs/promises"
import { join, relative } from "node:path"
import { z } from "zod"
import { validSourcePath } from "../../context/source.ts"
import { packageInventoryFiles } from "../../context/repo-map.ts"
import {
  patternDirectory,
  patternMatches,
  protectedPaths,
  type ScopeModel,
} from "../../runner/scope.ts"
import type { SkillMetadata } from "./platforms.ts"

const wildcard = /[*?{}[\]!]/
const skillID = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\r\n\t]+$/)
export const skillRules = z
  .array(
    z.strictObject({
      path: z
        .string()
        .min(1)
        .max(1024)
        .refine((value) => {
          const path = value.replace(/\/$/, "")
          return (
            Boolean(path) &&
            validSourcePath(path) &&
            !wildcard.test(path) &&
            !path.includes("\\") &&
            !Array.from(path).some((char) => char.charCodeAt(0) < 32) &&
            !path.split("/").some((part) => !part || part === ".git")
          )
        }, "Use a repository-relative file or directory. End directory paths with /."),
      skillID,
      reason: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .regex(/^[^\r\n]+$/),
    }),
  )
  .max(128)
export type SkillRule = z.infer<typeof skillRules>[number]
export type SkillMap = { revision: number; reviewedAt: number; rules: SkillRule[] }

export function eligibleCatalog(skills: readonly SkillMetadata[]) {
  return skills
    .filter((s) => s.autoinvoke !== false && skillID.safeParse(s.id).success)
    .map(({ id, name, description }) => ({ id, name, description: description?.slice(0, 1024) }))
}

export async function validateRules(
  root: string,
  rules: SkillRule[],
  catalog: ReturnType<typeof eligibleCatalog>,
) {
  const installed = new Set(catalog.map((s) => s.id))
  const canonical = await realpath(root)
  for (const rule of rules) {
    if (!installed.has(rule.skillID)) return "Unavailable installed skill: " + rule.skillID
    try {
      const target = await realpath(join(canonical, rule.path))
      const path = relative(canonical, target)
      const entry = await stat(target)
      if (
        path &&
        path !== ".." &&
        !path.startsWith("../") &&
        (rule.path.endsWith("/") ? entry.isDirectory() : entry.isFile())
      )
        continue
    } catch {}
    return "Expected an existing repository file or directory (trailing /): " + rule.path
  }
}

export async function mappedSkills(
  root: string,
  scope: ScopeModel,
  rules: readonly SkillRule[],
  skills: readonly SkillMetadata[],
  authored: readonly string[],
  signal?: AbortSignal,
) {
  const manual = new Set(authored.map((s) => s.split(/ — |\n/)[0]?.toLowerCase()))
  const available = new Set(
    eligibleCatalog(skills)
      .filter((s) => ![s.id, s.name].some((name) => manual.has(name.toLowerCase())))
      .map((s) => s.id),
  )
  const candidates = rules.filter((rule) => available.has(rule.skillID))
  if (!candidates.length) return []
  const paths = new Set<string>()
  const create = new Set(scope.create.map((entry) => entry.path))
  const patterns = [...new Set([...scope.edit, ...create])]
  const files = patterns.some((p) => wildcard.test(p) || p.endsWith("/"))
    ? await packageInventoryFiles(root, signal, [...new Set(candidates.map((rule) => rule.path))])
    : []
  for (const pattern of patterns) {
    signal?.throwIfAborted()
    if (!wildcard.test(pattern) && !pattern.endsWith("/")) paths.add(pattern)
    else {
      for (const file of files)
        if (pattern.endsWith("/") ? file.startsWith(pattern) : patternMatches(pattern, file))
          paths.add(file)
      if (create.has(pattern)) {
        const dir = patternDirectory(pattern)
        const overlapsProtection = scope.protected.some((p) => {
          const boundary = wildcard.test(p) ? patternDirectory(p) : p.replace(/\/$/, "")
          return (
            !boundary ||
            boundary === dir ||
            dir.startsWith(boundary + "/") ||
            boundary.startsWith(dir + "/")
          )
        })
        if (dir && !overlapsProtection) paths.add(dir + "/")
      }
    }
  }
  const scoped = [...paths].filter(
    (path) => validSourcePath(path) && !protectedPaths([path], scope).length,
  )
  const picked = new Map<string, { id: string; path: string; evidence: string }>()
  for (const rule of candidates) {
    if (picked.has(rule.skillID)) continue
    const path = scoped.find((p) =>
      rule.path.endsWith("/")
        ? p === rule.path.slice(0, -1) || p.startsWith(rule.path)
        : p === rule.path,
    )
    if (path) picked.set(rule.skillID, { id: rule.skillID, path, evidence: rule.reason })
  }
  return [...picked.values()]
}
