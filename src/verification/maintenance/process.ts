import { spawnSync } from "node:child_process"
import type { MaintenanceProcessIdentity as ProcessIdentity } from "./contract.ts"

export type ProcessObservation =
  | { kind: "authoritatively-absent" }
  | { kind: "live"; identity: ProcessIdentity }
  | {
      kind: "observation-unavailable"
      reason: "probe-error" | "unexpected-exit" | "malformed-output"
    }

type ProcessObservationFailure = Extract<
  ProcessObservation,
  { kind: "observation-unavailable" }
>["reason"]

type OwnedProcessObservation =
  | { kind: "authoritatively-absent" }
  | { kind: "matching-live"; identity: ProcessIdentity }
  | { kind: "identity-changed"; identity: ProcessIdentity }
  | { kind: "observation-unavailable"; reason: ProcessObservationFailure }

type ProcessProbeResult = {
  status: number | null
  stdout: string
  error?: Error
}

export function processObservationFromProbe(
  pid: number,
  result: ProcessProbeResult,
): ProcessObservation {
  if (result.error !== undefined) return { kind: "observation-unavailable", reason: "probe-error" }
  const output = result.stdout.trim()
  if (result.status === 1 && output.length === 0) return { kind: "authoritatively-absent" }
  if (result.status !== 0) return { kind: "observation-unavailable", reason: "unexpected-exit" }
  const match = /^(.{24})\s+(.+)$/.exec(output)
  if (match === null) return { kind: "observation-unavailable", reason: "malformed-output" }
  return {
    kind: "live",
    identity: { pid, startedAt: match[1]!.trim(), command: match[2]! },
  }
}

export function classifyOwnedProcessObservation(
  expected: ProcessIdentity,
  observed: ProcessObservation,
): OwnedProcessObservation {
  if (observed.kind === "authoritatively-absent") return observed
  if (observed.kind === "observation-unavailable") return observed
  if (
    observed.identity.startedAt === expected.startedAt &&
    observed.identity.command.includes(expected.command)
  ) {
    return { kind: "matching-live", identity: observed.identity }
  }
  return { kind: "identity-changed", identity: observed.identity }
}

export function observeProcess(pid: number, timeoutMs = 2_000): ProcessObservation {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart=", "-o", "command="], {
    encoding: "utf8",
    timeout: Math.max(1, timeoutMs),
  })
  return processObservationFromProbe(pid, result)
}
