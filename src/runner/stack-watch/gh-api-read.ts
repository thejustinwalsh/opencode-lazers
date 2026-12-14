import type { StackHostCommandResult } from "./host.ts"

export type GhApiReadCommand = (
  directory: string,
  executable: "gh",
  args: string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
) => Promise<StackHostCommandResult>

export function ghApiRead(
  command: GhApiReadCommand,
  directory: string,
  args: string[],
  signal?: AbortSignal,
): Promise<StackHostCommandResult> {
  // gh can pretty-print and color even piped API output when GH_FORCE_TTY is set.
  return command(directory, "gh", ["api", ...args], signal, {
    GH_FORCE_TTY: "",
    NO_COLOR: "1",
    CLICOLOR_FORCE: "0",
    GH_NO_UPDATE_NOTIFIER: "1",
  })
}
