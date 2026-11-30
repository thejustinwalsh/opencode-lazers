import {
  resultText as contextResultText,
  classify as contextToolCall,
  type ContextMessage,
  type StubResult,
} from "./context-stubs.ts"

type Part = { type?: unknown } & Record<string, unknown>
const isPart = (value: unknown): value is Part => typeof value === "object" && value !== null

function taskRead(part: Part): string | undefined {
  if (
    part.type !== "tool-call" ||
    typeof part.id !== "string" ||
    typeof part.name !== "string" ||
    part.providerExecuted === true
  )
    return undefined
  const call = contextToolCall(part.name, part.input)
  return call?.kind === "read" && call.tool === "lz-get-task" ? part.id : undefined
}

function repeatedSections(text: string, seen: Set<string>) {
  let stubbed = 0
  const value = text
    .split(/\n\n(?=## (?:Repository map|Source context)\n)/)
    .map((section) => {
      if (section.startsWith("## Source context\n")) return section
      const kind = section.startsWith("## Repository map\n")
        ? "repository map"
        : "task instructions"
      const stub = `[lz-stub unchanged ${kind}; the first whole copy above still applies. Full current context: lz-get-task.]`
      const duplicate = seen.has(section)
      seen.add(section)
      if (!duplicate || stub.length >= section.length) return section
      stubbed++
      return stub
    })
    .join("\n\n")
  return { value, stubbed }
}

/** First whole copy wins: appending a late update cannot change an earlier cache prefix.
 * Compaction removing that copy restores the next whole one. No stored history or read is changed.
 */
export function stubRepeatedTaskContext<M extends ContextMessage>(
  messages: readonly M[],
): StubResult<M> {
  const calls = new Set<string>()
  const seen = new Set<string>()
  let stubbed = 0
  let saved = 0
  const project = (part: unknown) => {
    if (!isPart(part)) return part
    const id = taskRead(part)
    if (id) calls.add(id)
    if (part.type !== "tool-result" || typeof part.id !== "string" || !calls.has(part.id))
      return part
    const text = contextResultText(part)
    if (text === undefined || !/^# Task [0-9a-f-]+ \(/i.test(text)) return part
    const result = repeatedSections(text, seen)
    if (!result.stubbed) return part
    stubbed += result.stubbed
    saved += text.length - result.value.length
    return { ...part, result: { ...(part.result as Part), value: result.value } }
  }
  const out = messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    const content = message.content.map(project)
    if (content.every((part, i) => part === (message.content as unknown[])[i])) return message
    return Object.assign(Object.create(Object.getPrototypeOf(message)), message, { content }) as M
  })
  return { messages: stubbed ? out : (messages as M[]), stubbed, saved }
}
