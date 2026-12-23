import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// Rune panels use stream windows, bounded native projections and explicit commands.
// Review additions here together with the server's scope and pagination checks.
const methods: Record<string, string[]> = {
  "lazers.streams": ["operatorScope", "touch", "close"],
  "lazers.tasks": ["nativeList", "nativeDetail", "nativeTrajectory", "start", "startOperator"],
  "lz.planning": ["nativeList", "nativeDetail", "resolve"],
  "lazers.models": ["configure", "settings", "refreshSources"],
  "lazers.budget": ["read"],
  "lz.session-bindings": ["list"],
  "lazers.gambits": [
    "read",
    "initialize",
    "retry",
    "reviewNow",
    "setReviewInterval",
    "setDeliveryPolicy",
  ],
  "lz.projects": [
    "capacityStatus",
    "nativeSettings",
    "verification",
    "saveProfile",
    "startSetup",
    "setupStatus",
    "dismissSetup",
    "setCode",
    "setCapacitySetting",
    "setRootCapacity",
    "setSetting",
    "setPause",
    "completionAttentionSession",
    "acknowledgeCompletionAttention",
    "claimCompletionToast",
    "reviewAttention",
  ],
  "lz.retention": ["preview", "status", "retire", "setAuto"],
  "lazers.inspector": ["status", "start", "stop"],
  "lazers.codeReview": ["history", "resolve", "markReviewed", "files", "semantic", "findings"],
  "lazers.codeReviewIntegrations": ["list", "resolve"],
}

const allowed = Object.entries(methods).flatMap(([namespace, names]) =>
  names.map((name) => namespace + "." + name),
)

// Inspect direct RPCs and the panel-local forwarding helpers. Only the stream
// manager dispatches lease operations selected by the transport itself.
export function scanFile(file: string, source: string) {
  const calls: string[] = []
  const code = new Bun.Transpiler({ loader: "js" }).transformSync(source)
  const contract =
    file === "task-trajectory.js"
      ? "lazers.tasks"
      : code.match(/\.RpcAsync\(\s*"([^"]+)",\s*method\b/)?.[1]
  for (const hit of code.matchAll(/(?<!function )\b(RpcAsync|rpc|perform|write|read|more)\(\s*/g)) {
    const kind = hit[1]
    if ((kind === "read" || kind === "more") && file !== "review.js") continue
    if (
      (kind === "write" && file !== "settings.js") ||
      (kind === "perform" && file !== "gambits.js")
    )
      continue
    const args = code.slice(hit.index + hit[0].length)
    if (
      kind === "RpcAsync" &&
      /^(?:"[^"]+"|namespace|service),\s*method,/.test(args) &&
      (contract || file === "settings.js" || file === "review.js")
    )
      continue
    if (
      kind === "rpc" &&
      ((file === "settings.js" && args.startsWith("target, namespace, method,")) ||
        (file === "gambits.js" && args.startsWith("target, method,")) ||
        (file === "review.js" && args.startsWith("method,")))
    )
      continue
    if (kind === "read" && args.startsWith("method,")) continue
    const scoped = kind === "rpc" && file !== "review.js" ? args.replace(/^[\w.]+,\s*/, "") : args
    const direct = kind === "RpcAsync" || file === "settings.js"
    const match = direct ? scoped.match(/^"([^"]+)",\s*"([^"]+)"/) : scoped.match(/^"([^"]+)"/)
    if (!match) throw Error(file + ": unresolved " + kind + " call: " + args.slice(0, 50))
    const namespace = direct
      ? match[1]
      : file === "review.js"
        ? /^"\w+",\s*\{[^}]*\},\s*"lazers.codeReviewIntegrations"/.test(args)
          ? "lazers.codeReviewIntegrations"
          : "lazers.codeReview"
        : contract
    const key = namespace + "." + match.at(-1)
    if (!allowed.includes(key)) throw Error(file + ": unexpected Rune RPC " + key)
    calls.push(key)
  }
  return calls
}

export function check() {
  const root = fileURLToPath(new URL("../desktop/rune", import.meta.url))
  const calls = readdirSync(root)
    .filter((file) => file.endsWith(".js"))
    .flatMap((file) => scanFile(file, readFileSync(join(root, file), "utf8")))
  const stale = allowed.filter((key) => !calls.includes(key))
  if (stale.length) throw Error("Unused Rune RPCs: " + stale.join(", "))
  return calls
}
if (import.meta.main) console.log("Checked", check().length, "Rune RPC calls")
