/**
 * Which tests failed in one run of the project's test command, read from its own output, and
 * what the per-mutant failures say about the tests. Recognized formats: Bun (`(fail) name`),
 * Vitest (`× name` / `FAIL file > name`), the Node test runner's spec reporter (`✖ name (1ms)`)
 * and TAP (`not ok 1 - name`). Output the runner truncated or a format not listed gives no names;
 * the mutant is then killed but unattributed, and the matrix says so instead of guessing.
 */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g")

const PATTERNS: readonly RegExp[] = [
  /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/,
  /^\s*(?:×|✗) (.+?)(?: \d+(?:\.\d+)?m?s)?$/,
  /^\s*FAIL\s+(.+? > .+?)(?: \d+(?:\.\d+)?m?s)?$/,
  /^\s*✖ (.+?) \([\d.]+m?s\)$/,
  /^\s*not ok \d+ - (.+)$/,
]

export function failedTests(output: string): string[] {
  const names = new Set<string>()
  for (const raw of output.replace(ANSI, "").split("\n")) {
    const line = raw.trimEnd()
    for (const pattern of PATTERNS) {
      const match = pattern.exec(line)
      if (match?.[1]) {
        names.add(match[1].trim())
        break
      }
    }
  }
  return [...names].sort()
}

export type KilledTrial = { mutantID: string; tests: string[] }

export type Redundancy = { test: string; subsumedBy: string; kills: string[] }

/**
 * A test is a redundancy candidate when another test kills every mutant it kills (ties keep the
 * first name). Only meaningful over a complete, fully attributed set of trials: a missing trial
 * or an unattributed kill could be the one mutant that distinguishes two tests.
 */
export function redundancyCandidates(killed: readonly KilledTrial[]): Redundancy[] {
  const kills = new Map<string, Set<string>>()
  for (const trial of killed)
    for (const test of trial.tests) {
      const set = kills.get(test) ?? new Set<string>()
      set.add(trial.mutantID)
      kills.set(test, set)
    }
  const tests = [...kills.keys()].sort()
  const result: Redundancy[] = []
  for (const test of tests) {
    const own = kills.get(test)!
    const cover = tests.find((other) => {
      if (other === test) return false
      const theirs = kills.get(other)!
      if (theirs.size < own.size) return false
      for (const id of own) if (!theirs.has(id)) return false
      // Equal sets: only the later name is the candidate, so one of the pair always remains.
      return theirs.size > own.size || other < test
    })
    if (cover) result.push({ test, subsumedBy: cover, kills: [...own].sort() })
  }
  return result
}

/** Tests that killed each mutant, inverted to the tests' view. */
export function matrixRows(
  killed: readonly KilledTrial[],
): Array<{ test: string; kills: string[] }> {
  const rows = new Map<string, string[]>()
  for (const trial of killed)
    for (const test of trial.tests) rows.set(test, [...(rows.get(test) ?? []), trial.mutantID])
  return [...rows]
    .map(([test, kills]) => ({ test, kills: kills.sort() }))
    .sort((a, b) => a.test.localeCompare(b.test))
}
