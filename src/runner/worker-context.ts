import {
  resultText as contextResultText,
  type ContextMessage,
  type StubResult,
} from "./context-stubs.ts"

type Part = { type?: unknown } & Record<string, unknown>
const isPart = (value: unknown): value is Part => typeof value === "object" && value !== null
// Arbitrary JS can manufacture text indistinguishable from a real read. Only unwrap a
// single literal pass-through call, never scripts that compute, log, or append text.
const passthrough =
  /^\s*return\s+(?:await\s+)?tools\[\s*["']lz-get-task["']\s*\]\(\s*\{\s*(?:taskID|"taskID")\s*:\s*["']([\w-]+)["']\s*(?:,\s*(?:format|"format")\s*:\s*["']instructions["']\s*)?,?\s*\}\s*\)\s*;?\s*$/

function taskRead(part: Part): string | undefined {
  if (part.type !== "tool-call" || part.providerExecuted === true || !isPart(part.input)) return
  if (part.name === "lz-get-task" && typeof part.input.taskID === "string") return part.input.taskID
  if (part.name === "execute" && typeof part.input.code === "string")
    return passthrough.exec(part.input.code)?.[1]
}

function matchingTaskResult(part: Part, target: string | undefined) {
  if (part.type !== "tool-result" || !target) return
  const text = contextResultText(part)
  if (!text) return
  const heading = /^# Task ([0-9a-f-]+) \(([^)]+)\), revision \d+\n/i.exec(text)
  if (!heading) return
  const id = heading[1]!.toLowerCase()
  if (target === id || target === heading[2]!.toLowerCase()) return { id, text }
}

function sections(text: string) {
  // Everything after the first producer boundary stays whole, even when a fenced
  // source or a Gambit contains literal headings that look like another packet.
  const tail = text.search(
    /\n\n(?:## Source context\nWorker workspace |Source context is unavailable\.|## Applicable Gambit \(advisory\)\n)/,
  )
  const prefix = tail === -1 ? text : text.slice(0, tail)
  // The map block's fixed prefix, independent of the as-of value that follows it.
  const map = prefix.indexOf("\n\n## Repository map\nNames files and exports as of ")
  return {
    task: map === -1 ? prefix : prefix.slice(0, map),
    map: map === -1 ? "" : prefix.slice(map + 2),
    tail: tail === -1 ? "" : text.slice(tail),
  }
}

/** First whole copy wins: appending a late update cannot change an earlier cache prefix.
 * Compaction removing that copy restores the next whole one. No stored history or read is changed.
 */
export function stubRepeatedTaskContext<M extends ContextMessage>(
  messages: readonly M[],
): StubResult<M> {
  const calls = new Map<string, string>()
  const latestTask = new Map<string, string>()
  const maps = new Set<string>()
  let stubbed = 0
  let saved = 0
  const replace = (section: string, kind: string, duplicate: boolean) => {
    const stub = `[lz-stub unchanged ${kind}; the whole copy above still applies. Full current context: lz-get-task.]`
    if (!duplicate || stub.length >= section.length) return section
    stubbed++
    return stub
  }
  const project = (part: unknown, role: string) => {
    if (!isPart(part) || typeof part.id !== "string") return part
    if (role === "assistant") {
      const target = taskRead(part)
      if (target) calls.set(part.id, target.toLowerCase())
      return part
    }
    if (role !== "tool") return part
    const match = matchingTaskResult(part, calls.get(part.id))
    if (!match) return part
    const { id, text } = match
    const blocks = sections(text)
    const task = replace(blocks.task, "task instructions", latestTask.get(id) === blocks.task)
    latestTask.set(id, blocks.task)
    const map = replace(blocks.map, "repository map", maps.has(blocks.map))
    if (blocks.map) maps.add(blocks.map)
    const value = `${task}${map ? `\n\n${map}` : ""}${blocks.tail}`
    if (value === text) return part
    saved += text.length - value.length
    return { ...part, result: { ...(part.result as Part), value } }
  }
  const out = messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    const content = message.content.map((part) => project(part, message.role))
    if (content.every((part, i) => part === (message.content as unknown[])[i])) return message
    return Object.assign(Object.create(Object.getPrototypeOf(message)), message, { content }) as M
  })
  return { messages: stubbed ? out : (messages as M[]), stubbed, saved }
}
