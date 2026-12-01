import { privacyStats, safeText } from "../../trajectory/privacy.ts"

/** Retain test names even when their surrounding assertion output does not fit the preview. */
export function bunFailureOutput(limit: number) {
  const decoder = new TextDecoder()
  const privacy = privacyStats()
  const failures = new Set<string>()
  let pending = ""
  let file = ""
  let remaining = limit
  let omitted = 0

  const consume = (text: string) => {
    const lines = (pending + text).split("\n")
    pending = lines.pop()!.slice(-limit)
    for (const raw of lines) {
      const line = Bun.stripANSI(raw).trimEnd()
      if (/^[^\r\n]*\.(?:test|spec)\.[cm]?[jt]sx?:$/.test(line)) file = line
      const match = /^[.·]*(\(fail\) .+)$/.exec(line)
      if (!match) continue
      const name = safeText(match[1]!, privacy)
      const entry = file ? `${safeText(file, privacy)} ${name}` : name
      if (failures.has(entry)) continue
      const size = Buffer.byteLength(entry) + 1
      if (size > remaining) omitted++
      else {
        failures.add(entry)
        remaining -= size
      }
    }
  }

  return {
    append: (chunk: Uint8Array) => consume(decoder.decode(chunk, { stream: true })),
    finish(preview: string) {
      if (!preview.includes("bytes omitted ...]")) return preview
      consume(decoder.decode() + "\n")
      if (!failures.size && !omitted) return preview
      const entries = [...failures]
      if (omitted) entries.push(`${omitted} additional failure lines omitted`)
      return `${preview}\nBun failure index:\n${entries.join("\n")}\n`
    },
  }
}
