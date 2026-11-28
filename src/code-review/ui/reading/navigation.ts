import type { ReviewFile } from "../model/files.ts"

/** Candidate files after the current file in the one inventory/Pierre reading order. */
export function changeCandidates(
  files: readonly ReviewFile[],
  currentPath: string | undefined,
  direction: 1 | -1,
  afterPath?: string,
): ReviewFile[] {
  const current = currentPath ? files.findIndex((file) => file.path === currentPath) : -1
  const after = afterPath ? files.findIndex((file) => file.path === afterPath) : -1
  const start = after >= 0 ? after : current < 0 ? (direction === 1 ? -1 : files.length) : current
  const candidates: ReviewFile[] = []
  for (let index = start + direction; index >= 0 && index < files.length; index += direction) {
    const file = files[index]
    if (file) candidates.push(file)
  }
  return candidates
}
