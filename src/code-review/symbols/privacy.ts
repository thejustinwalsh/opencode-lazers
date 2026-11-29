const CREDENTIAL_PATTERNS = [
  /\bAKIA[0-9A-Z]{16}\b/gi,
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/gi,
  /\b(?:bearer|basic)\s+[A-Za-z0-9+/=_-]{8,}\b/gi,
  /\b(?:token|credential|password|secret|api[_ -]?key|access[_ -]?key|access[_ -]?token|refresh[_ -]?token|private[_ -]?key|client[_ -]?secret)\b\s*(?:\?\s*)?(?::\s*[^=,()]+)?\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s,;)\]}]+)/gi,
  /\b(?:authorization|password|secret|api[_ -]?key|access[_ -]?token|refresh[_ -]?token)\s*[:=]\s*[^\s,;]{8,}/gi,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----/gi,
]

function safeSymbolText(value: string, maxLength: number, redacted: string): string {
  let safe = value.replace(/\p{Cc}/gu, "")
  for (const pattern of CREDENTIAL_PATTERNS) safe = safe.replace(pattern, "<redacted>")
  return safe.length <= maxLength ? safe : redacted
}

export function safeSymbolName(value: string): string {
  return safeSymbolText(value, 160, "<redacted-name>")
}

export function safeQualifiedName(value: string): string {
  return safeSymbolText(value, 512, "<redacted-name>")
}

export function safeSignature(value: string | null): string | null {
  return value === null ? null : safeSymbolText(value, 4000, "<redacted-signature>")
}
