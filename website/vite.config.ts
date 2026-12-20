import { existsSync } from "node:fs"
import { defineConfig } from "vite"
import preact from "@preact/preset-vite"
import stylex from "@stylexjs/unplugin"

export default defineConfig(({ command }) => ({
  define: {
    __RUNE_SITE__: JSON.stringify(
      existsSync(new URL("./public/rune/runtime.bin", import.meta.url)),
    ),
  },
  base: "./",
  plugins: [
    stylex.vite({
      useCSSLayers: true,
      dev: command === "serve",
      runtimeInjection: false,
    }),
    preact(),
  ],
}))
