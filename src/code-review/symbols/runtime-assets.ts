import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { wasmURL } from "../../worker-url.ts"
import { grammarWasm, type SymbolGrammar } from "./manifest.ts"

const require = createRequire(import.meta.url)

function sourceMode(): boolean {
  return new URL(import.meta.url).pathname.endsWith(".ts")
}

export function runtimeWasmPath(): string {
  return sourceMode()
    ? require.resolve("web-tree-sitter/web-tree-sitter.wasm")
    : fileURLToPath(wasmURL("./web-tree-sitter.wasm", import.meta.url))
}

export function grammarWasmPath(grammar: SymbolGrammar): string {
  return sourceMode()
    ? fileURLToPath(
        new URL(
          `../../../node_modules/@repomix/tree-sitter-wasms/out/${grammarWasm(grammar)}`,
          import.meta.url,
        ),
      )
    : fileURLToPath(wasmURL(`./${grammarWasm(grammar)}`, import.meta.url))
}
