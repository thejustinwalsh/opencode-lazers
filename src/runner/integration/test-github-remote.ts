import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "../artifacts.ts"

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Serve this fixture repository through Git's SSH transport for ls-remote tests. */
export function serveTestGitHubRemote(directory: string, repository = directory): void {
  const sshCommand = join(directory, ".git", "test-git-upload-pack")
  writeFileSync(sshCommand, `#!/bin/sh\nexec git-upload-pack ${shellQuote(repository)}\n`, {
    mode: 0o700,
  })
  git(directory, ["config", "--local", "core.sshCommand", shellQuote(sshCommand)])
  git(directory, [
    "config",
    "--local",
    "--replace-all",
    "url.git@github.com:.insteadOf",
    "https://github.com/",
  ])
}
