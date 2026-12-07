import type { RunnerCheckReceipt } from "./artifacts.ts"
import { checkFailureReason } from "./checks.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import type { AttemptRow } from "./store.ts"

/** Give the foreground caller the complete check diagnostics even when advisory lookup is slow. */
export async function completionDiagnostic(
  core: RuntimeCore,
  attempt: AttemptRow,
  receipt: RunnerCheckReceipt,
  receiptID?: string,
) {
  const message = [
    checkFailureReason(receipt),
    receipt.command,
    receipt.stdout.trim(),
    receipt.stderr.trim(),
    receiptID && `Full receipt: ${receiptID} (lz-inspect-plan ${attempt.plan_id}).`,
  ]
    .filter(Boolean)
    .join("\n")
  if (!core.gambitRepairGuidance || !JSON.parse(attempt.policy).completionFailureLimit)
    return message

  const signal = AbortSignal.timeout(250)
  try {
    const packet = await Promise.race([
      core.gambitRepairGuidance(
        attempt,
        message,
        receiptID ? [{ id: receiptID, attemptID: attempt.id, check: receipt }] : [],
        signal,
      ),
      new Promise<undefined>((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }),
      ),
    ])
    return message + (packet?.() ?? "")
  } catch {
    return message
  }
}
