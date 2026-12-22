import "./theme.css"
import { rune } from "./rune"

const params = new URLSearchParams(location.hash.slice(1))
const at = params.get("at") ?? undefined
void rune(
  params.has("shared") ? undefined : (params.get("story") ?? "hero"),
  at,
  params.get("settled") === "1" || at === "final",
)
