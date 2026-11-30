export type ImportUse = {
  specifier: string
  apis: string[]
  line: number
  dynamic: boolean
  unsupported?: string
  excerpt?: string
}

type Token = {
  value: string
  start: number
  end: number
  line: number
  kind: "word" | "string" | "punct"
}

const regexAfterWord = new Set([
  "return",
  "typeof",
  "case",
  "of",
  "in",
  "delete",
  "void",
  "throw",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "instanceof",
])

function skipLineComment(source: string, index: number) {
  while (index < source.length && source[index] !== "\n") index++
  return index
}

function skipBlockComment(source: string, index: number, line: number) {
  index += 2
  while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
    if (source[index] === "\n") line++
    index++
  }
  return { index: Math.min(source.length, index + 2), line }
}

function skipTemplate(source: string, index: number, line: number) {
  index++
  while (index < source.length) {
    if (source[index] === "\\") {
      index += 2
      continue
    }
    if (source[index] === "\n") line++
    if (source[index] === "`") return { index: index + 1, line }
    index++
  }
  return { index, line }
}

function regexAllowed(tokens: Token[]) {
  const previous = tokens.at(-1)
  return (
    !previous ||
    (previous.kind === "punct" && ![")", "]", "}"].includes(previous.value)) ||
    (previous.kind === "word" && regexAfterWord.has(previous.value))
  )
}

function regexFlagsEnd(source: string, cursor: number) {
  while (cursor < source.length && /[A-Za-z]/.test(source[cursor]!)) cursor++
  return cursor
}

function regexBodyEnd(source: string, index: number) {
  let cursor = index + 1
  let inClass = false
  while (cursor < source.length && source[cursor] !== "\n") {
    const character = source[cursor]!
    if (character === "\\") {
      cursor += 2
      continue
    }
    if (character === "[") inClass = true
    if (character === "]") inClass = false
    if (character === "/" && !inClass) return regexFlagsEnd(source, cursor + 1)
    cursor++
  }
  return cursor > index + 1 && source[cursor - 1] !== "\n" ? cursor : undefined
}

function regexEnd(source: string, index: number, tokens: Token[]) {
  return regexAllowed(tokens) ? regexBodyEnd(source, index) : undefined
}

function quotedToken(source: string, index: number, line: number) {
  const start = index
  const tokenLine = line
  const quote = source[index]!
  let value = ""
  index++
  while (index < source.length && source[index] !== quote) {
    if (source[index] === "\\") {
      value += source[index + 1] ?? ""
      index += 2
      continue
    }
    if (source[index] === "\n") line++
    value += source[index]!
    index++
  }
  index = Math.min(source.length, index + 1)
  return {
    token: { value, start, end: index, line: tokenLine, kind: "string" as const },
    index,
    line,
  }
}

function wordToken(source: string, index: number, line: number) {
  const start = index
  while (index < source.length && /[\w$]/.test(source[index]!)) index++
  return {
    token: { value: source.slice(start, index), start, end: index, line, kind: "word" as const },
    index,
  }
}

function skipNonToken(source: string, index: number, line: number) {
  const current = source[index]!
  if (current === "\n") return { index: index + 1, line: line + 1 }
  if (/\s/.test(current)) return { index: index + 1, line }
  if (current === "/" && source[index + 1] === "/")
    return { index: skipLineComment(source, index + 2), line }
  if (current === "/" && source[index + 1] === "*") return skipBlockComment(source, index, line)
  if (current === "`") return skipTemplate(source, index, line)
  return undefined
}

function nextToken(
  source: string,
  index: number,
  line: number,
  tokens: Token[],
): { token?: Token; index: number; line: number } {
  const current = source[index]!
  if (current === "/") {
    const end = regexEnd(source, index, tokens)
    if (end !== undefined) return { index: end, line }
  }
  if (current === "'" || current === '"') {
    const next = quotedToken(source, index, line)
    return { token: next.token, index: next.index, line: next.line }
  }
  if (/[A-Za-z_$]/.test(current)) {
    const next = wordToken(source, index, line)
    return { token: next.token, index: next.index, line }
  }
  return {
    token: { value: current, start: index, end: index + 1, line, kind: "punct" as const },
    index: index + 1,
    line,
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  let line = 1
  while (index < source.length) {
    const skipped = skipNonToken(source, index, line)
    if (skipped) {
      index = skipped.index
      line = skipped.line
      continue
    }
    const next = nextToken(source, index, line, tokens)
    if (next.token) tokens.push(next.token)
    index = next.index
    line = next.line ?? line
  }
  return tokens
}

function dynamicImport(tokens: Token[], index: number): ImportUse | undefined {
  const token = tokens[index]!
  if (token.kind !== "word" || tokens[index - 1]?.value === ".") return undefined
  if (token.value === "import" && tokens[index + 1]?.value === "(") {
    const literal = tokens[index + 2]
    return literal?.kind === "string" && [")", ","].includes(tokens[index + 3]?.value ?? "")
      ? {
          specifier: literal.value,
          apis: [],
          line: token.line,
          dynamic: true,
          unsupported: "literal dynamic import; runtime condition is not resolved",
        }
      : {
          specifier: "<dynamic>",
          apis: [],
          line: token.line,
          dynamic: true,
          unsupported: "non-literal dynamic import",
        }
  }
  if (token.value === "require" && tokens[index + 1]?.value === "(") {
    const literal = tokens[index + 2]
    return {
      specifier:
        literal?.kind === "string" && tokens[index + 3]?.value === ")"
          ? literal.value
          : "<require>",
      apis: [],
      line: token.line,
      dynamic: true,
      unsupported: literal?.kind === "string" ? "CommonJS require import" : "non-literal require",
    }
  }
  return undefined
}

function staticImportPath(tokens: Token[], index: number) {
  const declaration = tokens[index]!
  let end = index + 1
  while (
    end < tokens.length &&
    tokens[end]!.value !== ";" &&
    tokens[end]!.line <= declaration.line + 40
  ) {
    if (["import", "export", "const", "let", "function", "="].includes(tokens[end]!.value))
      return undefined
    if (tokens[end]!.value === "from" && tokens[end + 1]?.kind === "string") break
    if (tokens[end]!.kind === "string" && declaration.value === "import" && end === index + 1) break
    end++
  }
  const sideEffect =
    declaration.value === "import" && tokens[index + 1]?.kind === "string"
      ? tokens[index + 1]
      : undefined
  const pathToken = sideEffect ?? (tokens[end]?.value === "from" ? tokens[end + 1] : undefined)
  return pathToken?.kind === "string" ? { end, pathToken } : undefined
}

function namedApis(clause: Token[]) {
  const open = clause.findIndex((entry) => entry.value === "{")
  const close = clause.findIndex((entry, at) => at > open && entry.value === "}")
  if (open < 0 || close <= open) return []
  const apis: string[] = []
  for (let at = open + 1; at < close; at++) {
    const entry = clause[at]!
    if (entry.kind !== "word" || entry.value === "as" || entry.value === "type") continue
    if (clause[at - 1]?.value === "as") continue
    apis.push(entry.value)
  }
  return apis
}

function staticApis(kind: string, clause: Token[]) {
  const apis: string[] = []
  if (kind === "import") {
    if (clause[0]?.kind === "word" && clause[0].value !== "type") apis.push("default")
    apis.push(...namedApis(clause))
    if (clause.some((entry, at) => entry.value === "*" && clause[at + 1]?.value === "as"))
      apis.push("*")
  } else {
    apis.push(...namedApis(clause))
    if (clause.some((entry) => entry.value === "*")) apis.push("*")
  }
  return [...new Set(apis)].sort()
}

function staticImport(tokens: Token[], index: number): ImportUse | undefined {
  const declaration = tokens[index]!
  if (declaration.kind !== "word" || tokens[index - 1]?.value === ".") return undefined
  if (declaration.value !== "import" && declaration.value !== "export") return undefined
  if (declaration.value === "import" && tokens[index + 1]?.value === ".") return undefined
  const binding = tokens[index + 1]?.value === "type" ? index + 2 : index + 1
  if (declaration.value === "export" && !["{", "*"].includes(tokens[binding]?.value ?? ""))
    return undefined
  const path = staticImportPath(tokens, index)
  if (!path) return undefined
  const clause = tokens.slice(index + 1, path.end)
  return {
    specifier: path.pathToken.value,
    apis: staticApis(declaration.value, clause),
    line: declaration.line,
    dynamic: false,
  }
}

/** Extract static import APIs and explicitly flag dynamic/CommonJS forms that cannot be resolved. */
export function importUses(source: string): ImportUse[] {
  const tokens = tokenize(source)
  const uses: ImportUse[] = []
  for (let index = 0; index < tokens.length; index++) {
    const dynamic = dynamicImport(tokens, index)
    if (dynamic) {
      uses.push(dynamic)
      continue
    }
    const staticallyImported = staticImport(tokens, index)
    if (staticallyImported) uses.push(staticallyImported)
  }
  return uses
}
