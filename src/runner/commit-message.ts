/** Conventional Commit subject validation shared by worker selection and finalization. */
const SUBJECT = /^(?:[a-z][a-z0-9-]*)(?:\([^)\r\n]+\))?!?:\s+\S/

export function isConventionalCommitMessage(message: string): boolean {
  const firstLine = message.trim().split(/\r?\n/, 1)[0] ?? ""
  return firstLine.length <= 200 && SUBJECT.test(firstLine)
}

export function validateConventionalCommitMessage(message: string): string {
  const value = message.trim()
  if (!isConventionalCommitMessage(value))
    throw new Error(
      "Commit message must use Conventional Commits, such as fix(runner): preserve the handoff",
    )
  return `${value}\n`
}
