import { rustCalls } from "./rust-callers.ts"
import { Language, Parser, type Node } from "web-tree-sitter"
import { grammarWasmPath, runtimeWasmPath } from "./symbols/runtime-assets.ts"
import { grammarForPath, type SymbolGrammar } from "./symbols/manifest.ts"
import type {
  CallerGraph,
  CallerGraphInput,
  CallerRelation,
  CallerSymbol,
} from "./caller-contract.ts"

const normalizePath = (path: string) =>
  path
    .replaceAll("\\", "/")
    .split("/")
    .reduce<string[]>((parts, part) => {
      if (!part || part === ".") return parts
      if (part === "..") {
        parts.pop()
        return parts
      }
      parts.push(part)
      return parts
    }, [])
    .join("/")

function resolveRelative(
  from: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined
  const parts = normalizePath(from).split("/")
  parts.pop()
  const base = normalizePath([...parts, ...specifier.split("/")].join("/"))
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ])
    if (files.has(candidate)) return candidate
  return undefined
}

type ImportBinding = { path: string; original: string }
const callerGrammars = new Set<SymbolGrammar>(["typescript", "tsx", "javascript", "rust"])

function importsFromTree(
  root: Node,
  path: string,
  files: ReadonlySet<string>,
): Map<string, ImportBinding> {
  const result = new Map<string, ImportBinding>()
  for (const statement of descendants(root, ["import_statement", "import_declaration"])) {
    const source = statement.namedChildren.findLast((node) => node.type === "string")
    const specifier = source?.namedChildren[0]?.text
    const target = specifier ? resolveRelative(path, specifier, files) : undefined
    if (!target) continue
    const clause = statement.namedChildren.find((node) => node.type === "import_clause")
    if (!clause) continue
    for (const child of clause.namedChildren) {
      if (child.type === "identifier") result.set(child.text, { path: target, original: "default" })
      if (child.type === "named_imports") {
        for (const item of child.namedChildren) {
          if (item.type !== "import_specifier") continue
          const names = item.namedChildren.filter((node) => node.type === "identifier")
          if (names[0]) result.set(names.at(-1)!.text, { path: target, original: names[0]!.text })
        }
      }
      if (child.type === "namespace_import") {
        const name = child.namedChildren.find((node) => node.type === "identifier")
        if (name) result.set(name.text, { path: target, original: "*" })
      }
    }
  }
  return result
}

function descendants(root: Node, types: readonly string[]): Node[] {
  return root.descendantsOfType(types as string[]) as Node[]
}

function ancestor(node: Node, type: string): Node | undefined {
  let current = node.parent
  while (current) {
    if (current.type === type) return current
    current = current.parent
  }
  return undefined
}

type AstUse = { name: string; line: number; kind: "call" | "reference"; node: Node }

function patternNames(node: Node): string[] {
  if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern")
    return [node.text]
  if (
    ["assignment_pattern", "required_parameter", "optional_parameter", "rest_pattern"].includes(
      node.type,
    )
  ) {
    const pattern = node.namedChildren[0]
    return pattern ? patternNames(pattern) : []
  }
  return node.namedChildren.flatMap(patternNames)
}

function declarationBindsName(node: Node, name: string): boolean {
  if (["lexical_declaration", "variable_declaration"].includes(node.type)) {
    return node.namedChildren
      .filter((child) => child.type === "variable_declarator")
      .some((declaration) => {
        const binding = declaration.namedChildren[0]
        return binding ? patternNames(binding).includes(name) : false
      })
  }
  if (["function_declaration", "class_declaration", "method_definition"].includes(node.type)) {
    const binding = node.namedChildren.find((child) => child.type === "identifier")
    return binding?.text === name
  }
  return false
}

function isDeclarationOrPropertyName(node: Node): boolean {
  const parent = node.parent
  if (!parent) return false
  if (
    [
      "function_declaration",
      "class_declaration",
      "method_definition",
      "function_signature",
      "method_signature",
    ].includes(parent.type)
  )
    return parent.childForFieldName("name")?.id === node.id
  if (parent.type === "variable_declarator" && parent.namedChildren[0]?.id === node.id) return true
  if (parent.type === "member_expression" && parent.childForFieldName("property")?.id === node.id)
    return true
  return false
}

function parameterNames(node: Node): string[] {
  const parameters =
    node.namedChildren.find((child) => child.type === "formal_parameters") ??
    node.childForFieldName("parameter")
  return parameters ? patternNames(parameters) : []
}

function shadowed(node: Node, name: string): boolean {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (
      scope.type === "statement_block" &&
      scope.namedChildren.some((d) => declarationBindsName(d, name))
    )
      return true
    if (scope.type === "for_statement") {
      const init = scope.childForFieldName("initializer")
      if (init && declarationBindsName(init, name)) return true
    }
    if (scope.type === "for_in_statement" && scope.childForFieldName("kind")) {
      const left = scope.childForFieldName("left")
      if (left && patternNames(left).includes(name)) return true
    }
    if (
      (scope.type === "catch_clause" ||
        scope.childForFieldName("parameters") ||
        scope.type === "arrow_function") &&
      parameterNames(scope).includes(name)
    )
      return true
    if (scope.type === "function_expression" && scope.childForFieldName("name")?.text === name)
      return true
  }
  return false
}

function usesFromTree(root: Node): AstUse[] {
  const out: AstUse[] = []
  for (const node of descendants(root, ["identifier", "type_identifier"])) {
    if (
      ancestor(node, "import_statement") ||
      ancestor(node, "import_declaration") ||
      isDeclarationOrPropertyName(node)
    )
      continue
    const call = ancestor(node, "call_expression")?.namedChildren[0]?.id === node.id
    out.push({
      name: node.text,
      line: node.startPosition.row + 1,
      kind: call ? "call" : "reference",
      node,
    })
  }
  return out
}

function callerNameAt(
  { line, node }: AstUse,
  symbols: readonly CallerSymbol[],
): CallerSymbol | undefined {
  const col = node.startPosition.column
  return symbols.find(
    (s) =>
      (line > s.startLine || (line === s.startLine && col >= (s.startCol ?? 0))) &&
      (line < s.endLine || (line === s.endLine && col < (s.endCol ?? Infinity))),
  )
}

/**
 * Find statically resolvable callers of changed declarations. This deliberately reports only
 * import-based relationships and same-file references. It never calls a reference a caller when
 * the declaration cannot be tied to the target file. Unsupported files are represented by
 * `coverage: partial` so the panel cannot turn absence of analysis into a clean graph.
 */
export async function buildCallerGraph(input: CallerGraphInput): Promise<CallerGraph> {
  const files = new Map(input.files.map((file) => [normalizePath(file.path), file]))
  const filePaths = new Set(files.keys())
  const targets = input.targets.filter((target) => files.has(normalizePath(target.path)))
  const headSymbols = input.headSymbols ?? input.targets
  const symbolsByPath = new Map<string, CallerSymbol[]>()
  for (const symbol of headSymbols) {
    const path = normalizePath(symbol.path)
    const symbols = symbolsByPath.get(path) ?? []
    symbols.push(symbol)
    symbolsByPath.set(path, symbols)
  }
  for (const symbols of symbolsByPath.values())
    symbols.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))
  const relations: CallerRelation[] = []
  const gaps = new Set(input.gaps ?? [])
  for (const file of input.files) if (file.truncated) gaps.add(normalizePath(file.path))
  for (const target of input.targets)
    if (!files.has(normalizePath(target.path))) gaps.add(normalizePath(target.path))
  const parsers = new Map<SymbolGrammar, Parser>()
  let filesScanned = 0
  await Parser.init({ locateFile: () => runtimeWasmPath() })
  for (const file of files.values()) {
    const path = normalizePath(file.path)
    const grammar = grammarForPath(path)
    if (!grammar || !callerGrammars.has(grammar)) {
      gaps.add(path)
      continue
    }
    let parser = parsers.get(grammar)
    if (!parser) {
      const language = await Language.load(grammarWasmPath(grammar))
      parser = new Parser()
      parser.setLanguage(language)
      parsers.set(grammar, parser)
    }
    const tree = parser.parse(file.text)
    if (!tree || tree.rootNode.hasError) {
      gaps.add(path)
      tree?.delete()
      continue
    }
    filesScanned++
    const rust = grammar === "rust"
    const imports = rust
      ? new Map<string, ImportBinding>()
      : importsFromTree(tree.rootNode, path, filePaths)
    const uses = new Map<string, AstUse[]>()
    for (const use of rust
      ? rustCalls(tree.rootNode, path, targets)
      : usesFromTree(tree.rootNode)) {
      const items = uses.get(use.name) ?? []
      items.push(use)
      uses.set(use.name, items)
    }
    for (const target of targets) {
      const targetPath = normalizePath(target.path)
      const aliases = new Set<string>()
      if (rust) aliases.add(target.id)
      else if (path === targetPath) aliases.add(target.name)
      for (const [alias, binding] of imports) {
        if (binding.path === targetPath && binding.original === target.name) aliases.add(alias)
      }
      if (!aliases.size) continue
      const counts = new Map<
        string,
        {
          count: number
          kind: "call" | "reference"
          line: number
          caller?: CallerSymbol
        }
      >()
      const declarationStart = path === targetPath ? target.startLine : -1
      for (const alias of aliases) {
        for (const use of uses.get(alias) ?? []) {
          const line = use.line
          if (!rust && (line === declarationStart || shadowed(use.node, alias))) continue
          const kind = use.kind
          const caller = callerNameAt(use, symbolsByPath.get(path) ?? [])
          // Without a symbol index, keep an honest file-level edge instead of
          // inventing one caller per reference line.
          const key = `${caller?.id ?? path}:${kind}`
          const current = counts.get(key)
          counts.set(key, {
            count: (current?.count ?? 0) + 1,
            kind,
            line: caller?.startLine ?? current?.line ?? line,
            caller: caller ?? current?.caller,
          })
        }
      }
      if (!counts.size) continue
      for (const value of counts.values()) {
        const id = `${target.id}:${path}:${value.caller?.id ?? value.line}:${value.kind}`
        relations.push({
          id,
          targetID: target.id,
          targetName: target.qualifiedName,
          targetPath,
          callerName: value.caller?.qualifiedName || path,
          callerPath: path,
          callerStartLine: value.line,
          kind: value.kind,
          status: value.caller ? (value.caller.changed ? "updated" : "untouched") : "unknown",
          resolution: "exact",
          references: value.count,
        })
      }
    }
    tree.delete()
  }
  for (const parser of parsers.values()) parser.delete()
  const limit = Math.max(1, Math.min(input.limit ?? 1000, 1000))
  const orderedRelations = relations.sort(
    (a, b) => a.callerPath.localeCompare(b.callerPath) || a.callerStartLine - b.callerStartLine,
  )
  const relationLimitReached = orderedRelations.length > limit
  const reasons = [
    gaps.size
      ? `Analysis unavailable for ${gaps.size} file${gaps.size === 1 ? "" : "s"}: ${[...gaps].join(", ")}.`
      : "",
    relationLimitReached ? `Relation limit ${limit} reached; additional edges were omitted.` : "",
  ].filter(Boolean)
  return {
    relations: orderedRelations.slice(0, limit),
    coverage: reasons.length ? "partial" : "complete",
    reason: reasons.length ? reasons.join(" ") : null,
    filesScanned,
  }
}
