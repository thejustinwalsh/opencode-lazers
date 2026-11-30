import { Tool } from "@opencode/sdk/effect"
import { Effect } from "effect"
import { z } from "zod"
import { createScriptedPlugin, getConfiguredScriptedProvider } from "./native-host.fixture.ts"

const plugin: import("@opencode/plugin/effect").Plugin.Plugin = {
  id: "native-provider-loop-script",
  effect: (ctx) => {
    const provider = getConfiguredScriptedProvider()
    if (!provider) throw new Error("No scripted provider was bound to this native host")
    return createScriptedPlugin(provider, Effect, z, Tool).effect(ctx)
  },
}

export default plugin
