import { expect, test } from "bun:test"
import { commandOutcome } from "./command-outcome.ts"

test("shell outcomes preserve exit status, exact long commands and only supported metadata", () => {
  const command = `bun test ${"src/example/".repeat(30)}one.test.ts`
  expect(
    commandOutcome(
      "shell",
      { command, workdir: "/project" },
      {
        exit: 1,
        status: "completed",
        truncated: false,
        private: "do not retain",
      },
    ),
  ).toEqual({
    command: {
      text: command,
      programs: ["bun"],
      programSource: "command-text",
      workdir: "/project",
      exit: 1,
      status: "completed",
      truncated: false,
    },
  })
  expect(commandOutcome(undefined, undefined, { exit: 0 })).toEqual({ command: { exit: 0 } })
  expect(commandOutcome("execute", { code: "private" }, { exit: 1 })).toEqual({})
})

test("missing and background outcomes remain absent and command secrets are redacted before storage", () => {
  const result = commandOutcome(
    "shell",
    { command: "API_KEY=private bun test", cwd: "/project/src" },
    { status: "running" },
    { roots: ["/project"] },
  )
  expect(result).toEqual({
    command: {
      text: "API_KEY=[REDACTED] bun test",
      programs: ["bun"],
      programSource: "command-text",
      workdir: "src",
      status: "running",
    },
  })
  expect(result.command).not.toHaveProperty("exit")
  expect(commandOutcome("shell", {}, { exit: null, output: "private" })).toEqual({})
})
