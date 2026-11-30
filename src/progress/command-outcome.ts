import { commandPrograms } from "./command-programs.ts"
import { privacyStats, safeText } from "../trajectory/privacy.ts"
import { redactCommand, relativize, type PathScope } from "./tool-detail.ts"

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** Keep process outcome separate from successful invocation of the shell tool. */
export function commandOutcome(
  tool: string | undefined,
  input: unknown,
  metadata: unknown,
  scope: PathScope = {},
  observedAt?: number,
) {
  const args = record(input)
  const meta = record(metadata)
  // Terminal native events omit the tool name; a process exit is still a host fact.
  if (
    !(tool && /^(shell|bash|sh|zsh)$/.test(tool.toLowerCase())) &&
    !(tool === undefined && (Number.isInteger(meta.exit) || typeof args.command === "string"))
  )
    return {}
  const command: Record<string, unknown> = {}
  const stats = privacyStats()
  const source = args.command ?? args.cmd
  if (typeof source === "string") {
    command.text = safeText(
      relativize(redactCommand(source), scope),
      stats,
      Number.MAX_SAFE_INTEGER,
    )
    command.programs = commandPrograms(command.text as string)
    command.programSource = "command-text"
  }
  if (typeof args.shell === "string") command.interpreter = safeText(args.shell, stats)
  const cwd = args.workdir ?? args.cwd
  if (typeof cwd === "string")
    command.workdir = safeText(relativize(cwd, scope), stats, Number.MAX_SAFE_INTEGER)
  if (typeof meta.exit === "number" && Number.isInteger(meta.exit)) {
    command.exit = meta.exit
    if (observedAt !== undefined) command.observedAt = observedAt
  }
  for (const key of ["status", "signal", "shellID"])
    if (typeof meta[key] === "string") command[key] = safeText(meta[key], stats)
  for (const key of ["timeout", "killed", "truncated"])
    if (typeof meta[key] === "boolean") command[key] = meta[key]
  return Object.keys(command).length ? { command } : {}
}
