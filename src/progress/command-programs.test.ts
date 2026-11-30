import { expect, test } from "bun:test"
import { commandPrograms } from "./command-programs.ts"
import { commandOutcome } from "./command-outcome.ts"

test("records programs across assignments, pipelines and command lists", () => {
  expect(
    commandPrograms('cd /project && API_KEY=redacted bun test | sed -n "1p"; /usr/bin/git diff'),
  ).toEqual(["cd", "bun", "sed", "git"])
  expect(commandPrograms('timeout 600 python3 -c "print(1)"\nnode script.js')).toEqual([
    "timeout",
    "python3",
    "node",
  ])
})

test("does not mistake quoted arguments, redirects, comments or heredoc source for programs", () => {
  expect(commandPrograms('printf "%s" "git diff; python3 secret" > result.txt # node x')).toEqual([
    "printf",
  ])
  expect(commandPrograms("python3 - <<'PY'\nprint('node fake')\ngit = 1\nPY\ngit status")).toEqual([
    "python3",
    "git",
  ])
  expect(commandPrograms('node -e "\nconsole.log(1)\n"\nbun check')).toEqual(["node", "bun"])
  expect(commandPrograms('node "unterminated')).toEqual([])
})

test("never resolves a dynamic command or executes a substitution", () => {
  expect(commandPrograms("$PRIVATE_COMMAND args")).toEqual([])
  expect(commandPrograms("echo $(git rev-parse HEAD)")).toEqual(["echo", "git"])
})

test("the tool ledger keeps redacted command programs and a host-supplied interpreter", () => {
  const result = commandOutcome(
    "bash",
    { command: "API_KEY=private python3 script.py && sed -n 1p x", shell: "/bin/bash" },
    { exit: 1 },
    {},
    123,
  )
  expect(result).toMatchObject({
    command: {
      programs: ["python3", "sed"],
      programSource: "command-text",
      interpreter: "/bin/bash",
      exit: 1,
      observedAt: 123,
    },
  })
  expect(JSON.stringify(result)).not.toContain("private")
})
