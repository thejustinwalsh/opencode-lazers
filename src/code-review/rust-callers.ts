import type { Node } from "web-tree-sitter"
import type { CallerSymbol } from "./caller-contract.ts"

// Conventional Rust source layouts only. Keep each crate's namespace separate.
function moduleOf(path: string) {
  const parts = path.split("/")
  const file = parts.pop()!.slice(0, -3)
  const root = parts.lastIndexOf("src") + 1
  const base = parts.splice(0, root).join("/")
  if (file !== "mod" && !(parts.length === 0 && (file === "main" || file === "lib")))
    parts.push(file)
  return { base, parts }
}

function bindUse(node: Node, prefix: string[], imports: Map<string, string[]>) {
  if (node.type === "scoped_use_list") {
    const list = node.childForFieldName("list")
    const path = node.childForFieldName("path")
    if (list && path) bindUse(list, [...prefix, ...path.text.split("::")], imports)
  } else if (node.type === "use_list") {
    for (const item of node.namedChildren) bindUse(item, prefix, imports)
  } else if (["identifier", "scoped_identifier", "use_as_clause"].includes(node.type)) {
    const path = node.type === "use_as_clause" ? node.childForFieldName("path") : node
    if (!path) return
    const names = [...prefix, ...path.text.split("::")]
    imports.set(node.childForFieldName("alias")?.text ?? names.at(-1)!, names)
  }
}

function shadowed(call: Node, name: string) {
  for (let scope = call.parent; scope; scope = scope.parent) {
    if (scope.type === "for_expression" || scope.type === "match_arm") {
      const pattern = scope.childForFieldName("pattern")
      if (
        pattern &&
        (scope.type === "match_arm" ||
          call.startIndex >= (scope.childForFieldName("body")?.startIndex ?? Infinity)) &&
        pattern.descendantsOfType("identifier").some((n) => n.text === name)
      )
        return true
    }
    if (scope.type === "if_expression" || scope.type === "while_expression") {
      const condition = scope.childForFieldName("condition")
      const alternative = scope.childForFieldName("alternative")
      if (condition && (!alternative || call.startIndex < alternative.startIndex)) {
        for (const binding of condition.descendantsOfType("let_condition")) {
          if (
            call.startIndex >= binding.endIndex &&
            binding
              .childForFieldName("pattern")
              ?.descendantsOfType("identifier")
              .some((n) => n.text === name)
          )
            return true
        }
      }
    }
    if (scope.type === "block") {
      for (const item of scope.namedChildren) {
        if (item.type === "use_declaration") {
          const arg = item.childForFieldName("argument")
          if (!arg || arg.descendantsOfType("use_wildcard").length) return true
          const local = new Map<string, string[]>()
          bindUse(arg, [], local)
          if (local.has(name)) return true
        }
        if (item.type === "function_item" && item.childForFieldName("name")?.text === name)
          return true
        if (item.type === "let_declaration" && item.endIndex <= call.startIndex) {
          const pattern = item.childForFieldName("pattern")
          if (pattern?.descendantsOfType("identifier").some((n) => n.text === name)) return true
        }
      }
    }
    const params = scope.childForFieldName("parameters")
    if (params?.descendantsOfType("identifier").some((n) => n.text === name)) return true
    if (scope.type === "mod_item") return true
  }
  return false
}

/** Resolve explicit free/associated calls, never infer the type of a receiver. */
export function rustCalls(root: Node, path: string, targets: readonly CallerSymbol[]) {
  const imports = new Map<string, string[]>()
  const localModules = new Set<string>()
  for (const item of root.namedChildren) {
    if (item.type === "mod_item" && !item.childForFieldName("body")) {
      const name = item.childForFieldName("name")
      if (name) localModules.add(name.text)
    }
    if (item.type !== "use_declaration") continue
    const argument = item.childForFieldName("argument")
    if (argument) bindUse(argument, [], imports)
  }
  const current = moduleOf(path)
  const names = new Map<string, string | null>()
  for (const target of targets) {
    if (!target.path.endsWith(".rs")) continue
    const owner = moduleOf(target.path)
    if (owner.base !== current.base) continue
    if (!owner.parts.length && !current.parts.length && target.path !== path) continue
    const key = [...owner.parts, target.qualifiedName].join("::")
    names.set(key, names.has(key) ? null : target.id)
  }
  const calls = []
  for (const call of root.descendantsOfType("call_expression")) {
    let fn = call.childForFieldName("function")
    if (fn?.type === "generic_function") fn = fn.childForFieldName("function")
    if (!fn || !["identifier", "scoped_identifier"].includes(fn.type)) continue
    const parts = fn.text.split("::")
    const first = parts[0]!
    const binding = imports.get(first)
    if (binding) parts.splice(0, 1, ...binding)
    // Rust 2018+ bare imports need a local module. An external crate may
    // have the same name as a changed file in this checkout.
    if (binding && !["crate", "self", "super"].includes(parts[0]!) && !localModules.has(parts[0]!))
      continue
    const prefix = [...current.parts]
    if (parts[0] === "crate") {
      prefix.length = 0
      parts.shift()
    } else if (parts[0] === "self") parts.shift()
    else if (parts[0] === "super") {
      while (parts[0] === "super" && prefix.length) {
        prefix.pop()
        parts.shift()
      }
    } else if (first === "Self") {
      let impl = call.parent
      while (impl && impl.type !== "impl_item") impl = impl.parent
      const owner = impl?.childForFieldName("type")
      if (!owner) continue
      parts[0] = owner.text
    }
    const id = names.get([...prefix, ...parts].join("::"))
    if (id && !shadowed(call, first))
      calls.push({ name: id, line: fn.startPosition.row + 1, kind: "call" as const, node: fn })
  }
  return calls
}
