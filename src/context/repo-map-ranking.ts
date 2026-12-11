import { createHash } from "node:crypto"

import type { ExportedName, ExportKind, RepoMap } from "./repo-map.ts"

/**
 * Bounded repository map: one-line entries, per-task relevance ranking with usage as a
 * tie-breaker, and an explicit token budget. Pure over the cached inventory — the same task
 * seed and repo state yield the same bytes. Nothing here reads the checkout, calls a model or
 * holds state; the inventory owner (`repo-map.ts`) supplies the files and their facts.
 */

export type MapEntry = {
  path: string
  exports: ExportedName[]
  /** How many selected source files statically import this file. */
  importedBy: number
}

export type MapInventory = {
  /** Selected source paths, in plain path order. */
  files: string[]
  /** Top-level folders of the checkout. */
  topLevel: string[]
  /** One entry per selected file, in plain path order. */
  entries: MapEntry[]
  /** Rendered folder tree lines, always delivered whole. */
  tree: string[]
  /** Exported names across the whole inventory. */
  names: number
}

/** The default hard budget for map text, in o200k_base tokens. Never expanded automatically. */
export const MAP_BUDGET_TOKENS = 8_000

// ---------------------------------------------------------------------------------------------
// Entry lines and the folder tree

const kindOrder: ExportKind[] = ["fn", "class", "type", "const", "re", "default"]

/** One map line: the path, then exported names grouped by kind in a fixed kind order. */
export function mapLine(path: string, exports: ExportedName[]): string {
  const groups: string[] = []
  for (const kind of kindOrder) {
    const names = exports.filter((entry) => entry.kind === kind).map((entry) => entry.name)
    if (!names.length) continue
    groups.push(kind === "default" ? "default" : `${kind} ${names.join(" ")}`)
  }
  return groups.length ? `${path}: ${groups.join("; ")}` : path
}

export function folderTree(topLevel: string[], files: string[]): string[] {
  const counts = new Map<string, number>()
  for (const file of files) {
    const at = file.lastIndexOf("/")
    const folder = at < 0 ? "" : file.slice(0, at)
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  const folders = new Set<string>(topLevel)
  for (const folder of counts.keys()) {
    const parts = folder.split("/").filter(Boolean)
    for (let n = 1; n <= parts.length; n++) folders.add(parts.slice(0, n).join("/"))
  }
  const lines = ["./"]
  for (const folder of [...folders].sort()) {
    const depth = folder.split("/").length
    const count = counts.get(folder)
    lines.push(`${"  ".repeat(depth)}${folder.split("/").at(-1)}/${count ? ` (${count})` : ""}`)
  }
  return lines
}

// ---------------------------------------------------------------------------------------------
// Task seeds: objective and acceptance terms, scope patterns, plan objective as the base signal

export type MapSeed = {
  /** Primary lexical signal: the task's objective and acceptance assertions. */
  terms: string[]
  /** Base signal: the plan's objective. */
  baseTerms: string[]
  /** The task's writeScope and createScope patterns, globs or literal paths. */
  patterns: string[]
}

export function buildMapSeed(input: {
  objective: string
  assertions: readonly string[]
  patterns: readonly string[]
  base?: string
}): MapSeed {
  return {
    terms: textTerms([input.objective, ...input.assertions]),
    baseTerms: input.base ? textTerms([input.base]) : [],
    patterns: [...input.patterns],
  }
}

/** Function words and high-frequency fillers: they carry no orientation signal of their own. */
const stopWords = new Set([
  "about",
  "above",
  "across",
  "after",
  "again",
  "against",
  "all",
  "also",
  "any",
  "are",
  "because",
  "been",
  "before",
  "being",
  "below",
  "between",
  "both",
  "but",
  "by",
  "can",
  "cannot",
  "code",
  "could",
  "does",
  "doing",
  "down",
  "during",
  "each",
  "even",
  "every",
  "file",
  "files",
  "for",
  "from",
  "further",
  "had",
  "has",
  "have",
  "having",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "into",
  "its",
  "itself",
  "just",
  "like",
  "made",
  "make",
  "makes",
  "more",
  "most",
  "new",
  "not",
  "now",
  "old",
  "only",
  "other",
  "our",
  "out",
  "over",
  "own",
  "same",
  "she",
  "should",
  "some",
  "such",
  "task",
  "tasks",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "until",
  "use",
  "used",
  "using",
  "very",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "work",
  "works",
  "would",
  "you",
  "your",
])

/** Splits an identifier or word into lowercase lexical parts: `buildRepoMap` -> build, repo, map. */
function splitIdentifier(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .flatMap((part) => part.toLowerCase().split(/[^a-z0-9]+/))
    .filter((part) => part.length >= 3)
}

function splitWords(text: string): string[] {
  return text
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length >= 3 && !/^\d+$/.test(part))
}

function textTerms(texts: readonly string[]): string[] {
  const terms = new Set<string>()
  for (const text of texts)
    for (const word of text.split(/[^A-Za-z0-9]+/))
      for (const part of splitIdentifier(word)) if (!stopWords.has(part)) terms.add(part)
  return [...terms].sort()
}

// ---------------------------------------------------------------------------------------------
// Ranking: task relevance first, usage as tie-breaker, path as the deterministic last key

const SCOPE_MATCH = 500
const SCOPE_ROOT = 400
const EXPORT_TERM = 6
const FILE_NAME_TERM = 4
const FOLDER_TERM = 2
const BASE_TERM = 1

type EntryTerms = {
  entry: MapEntry
  exports: Set<string>
  fileName: Set<string>
  folders: Set<string>
  anyPath: Set<string>
}

function indexEntry(entry: MapEntry): EntryTerms {
  const segments = entry.path.split("/")
  const base = segments.at(-1) ?? ""
  const stem = base.replace(/\.[A-Za-z0-9]+$/, "")
  return {
    entry,
    exports: new Set(entry.exports.flatMap((exported) => splitIdentifier(exported.name))),
    fileName: new Set([...splitWords(stem), ...splitIdentifier(base)]),
    folders: new Set(segments.slice(0, -1).flatMap(splitWords)),
    anyPath: new Set(splitWords(entry.path)),
  }
}

const globChar = /[*?[\]{}]/

function patternMatches(pattern: string, path: string): boolean {
  try {
    return new Bun.Glob(pattern).match(path)
  } catch {
    return false
  }
}

function scopeBonus(pattern: string, path: string): number {
  if (patternMatches(pattern, path)) return SCOPE_MATCH
  const folder = pattern.endsWith("/") ? pattern : undefined
  if (folder) return path.startsWith(folder) ? SCOPE_ROOT : 0
  if (!globChar.test(pattern)) return 0
  const prefix = pattern.slice(0, pattern.search(globChar))
  if (!prefix) return 0
  const root = prefix.endsWith("/") ? prefix : `${prefix}/`
  return path.startsWith(root) ? SCOPE_ROOT : 0
}

function scoreOf(index: EntryTerms, seed: MapSeed): number {
  let score = 0
  for (const term of seed.terms) {
    if (index.exports.has(term)) score += EXPORT_TERM
    if (index.fileName.has(term)) score += FILE_NAME_TERM
    if (index.folders.has(term)) score += FOLDER_TERM
  }
  for (const term of seed.baseTerms) {
    if (index.exports.has(term) || index.anyPath.has(term)) score += BASE_TERM
  }
  for (const pattern of seed.patterns) score += scopeBonus(pattern, index.entry.path)
  return score
}

function pathOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * The delivered order for one task: relevance first, then how many files import the entry,
 * then path. A pure function of the entries and the seed, so the same task and repo state
 * always rank the same.
 */
export function rankByTask(entries: readonly MapEntry[], seed: MapSeed): MapEntry[] {
  return entries
    .map((entry) => ({ score: scoreOf(indexEntry(entry), seed), entry }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.entry.importedBy - a.entry.importedBy ||
        pathOrder(a.entry.path, b.entry.path),
    )
    .map((scored) => scored.entry)
}

/** The unseeded order (architect session start and planning reviews): usage, then path. */
export function rankByUsage(entries: readonly MapEntry[]): MapEntry[] {
  return [...entries].sort((a, b) => b.importedBy - a.importedBy || pathOrder(a.path, b.path))
}

// ---------------------------------------------------------------------------------------------
// Bounded rendering

/**
 * Renders the bounded map: header, the whole folder tree, then ranked one-line entries until
 * the budget runs out, with an explicit omitted count. The tree is never cut; when the header
 * and tree alone exceed the budget the map still carries them, and entries are the first cut.
 */
export function renderBoundedMap(input: {
  inventory: MapInventory
  ranked: readonly MapEntry[]
  ranking: "task" | "usage"
  budget?: number
  count: (text: string) => number
}): RepoMap {
  const budget = input.budget ?? MAP_BUDGET_TOKENS
  const head = [
    input.ranking === "task"
      ? "Repository map: source files ranked for this task, one line each — path, then exported names in source order."
      : "Repository map: source files ranked by usage, one line each — path, then exported names in source order.",
    "Kinds: fn function, class, type type/interface/enum, const, re re-export (*module is export *), default.",
    "",
    "Folders (parentheses: source files directly inside):",
    ...input.inventory.tree,
    "",
    "Source files:",
  ]
  const included: string[] = []
  let used = input.count(head.join("\n") + "\n")
  for (const entry of input.ranked) {
    const line = mapLine(entry.path, entry.exports)
    const cost = input.count(line) + 1
    if (used + cost > budget) break
    included.push(line)
    used += cost
  }
  const build = (omitted: number) => {
    const lines = [...head, ...included]
    if (omitted > 0)
      lines.push(
        "",
        `Omitted ${omitted} of ${input.inventory.files.length} source files beyond the ${budget}-token budget.`,
      )
    return lines.join("\n") + "\n"
  }
  let omitted = input.ranked.length - included.length
  let text = build(omitted)
  let tokens = input.count(text)
  while (tokens > budget && included.length > 0) {
    included.pop()
    omitted = input.ranked.length - included.length
    text = build(omitted)
    tokens = input.count(text)
  }
  return {
    text,
    hash: createHash("sha256").update(text).digest("hex"),
    tokens,
    files: input.inventory.files.length,
    names: input.inventory.names,
    omitted,
  }
}
