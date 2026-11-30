import { basename } from "node:path"
import { parse, type ParseEntry } from "shell-quote"

const boundary = new Set(["&&", "||", ";", "|", "|&", "&", "(", ")"])
const wrappers = new Set(["env", "command", "exec", "time", "timeout", "nice", "nohup"])
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Declared command names, not a claim that every branch or child process executed. Never evaluates code. */
export function commandPrograms(command: string): string[] {
  const programs = new Set<string>()
  const heredocs: { delimiter: string; tabs: boolean }[] = []
  let pending = ""
  let quote = ""
  for (const line of command.split(/\r?\n/)) {
    const here = heredocs[0]
    if (here) {
      if ((here.tabs ? line.replace(/^\t+/, "") : line) === here.delimiter) heredocs.shift()
      continue
    }
    pending += line
    for (let i = 0; i < line.length; i++) {
      const char = line[i]!
      if (char === "\\" && quote !== "'") {
        i++
        continue
      }
      if (quote) {
        if (char === quote) quote = ""
      } else if (char === "'" || char === '"') quote = char
      else if (char === "#" && (i === 0 || /\s/.test(line[i - 1]!))) break
    }
    if (quote) {
      pending += "\n"
      continue
    }
    let tokens: ParseEntry[]
    try {
      // Keep expansions symbolic; environment values are never read.
      tokens = parse(pending, (name) => `$${name}`)
    } catch {
      pending += "\n"
      continue
    }
    pending = ""
    let start = true
    let redirect = false
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (typeof token !== "string") {
        if ("op" in token) {
          if (String(token.op) === "<<" || String(token.op) === "<<-") {
            const delimiter = tokens[++i]
            if (typeof delimiter === "string")
              heredocs.push({ delimiter, tabs: String(token.op) === "<<-" })
          } else if (boundary.has(token.op)) {
            start = true
            redirect = false
          } else if (token.op !== "glob") redirect = true
        }
        continue
      }
      if (redirect) {
        redirect = false
        continue
      }
      if (!start || assignment.test(token) || token.startsWith("-")) continue
      if (wrappers.has(token)) {
        programs.add(token)
        continue
      }
      // Wrapper durations/priorities and symbolic command names are not executable names.
      if (/^[0-9]+(?:\.[0-9]+)?[smhd]?$/.test(token)) continue
      if (!token || /[$`\n]/.test(token)) {
        start = false
        continue
      }
      programs.add(basename(token))
      start = false
    }
  }
  return [...programs]
}
