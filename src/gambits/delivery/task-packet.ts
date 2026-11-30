import { isWorkerAgent } from "../../runner/worker-agent.ts"
import { prepareTaskGambits, type GambitDeliveryInput } from "./prepare.ts"

export function prepareWorkerPacketGambits(
  input: Omit<GambitDeliveryInput, "index"> & {
    index?: Partial<GambitDeliveryInput["index"]>
  },
) {
  const { index } = input
  if (!index?.root || !index.readPackageFile || !index.countTokens || !isWorkerAgent(input.agent))
    return Promise.resolve("")
  return prepareTaskGambits({
    ...input,
    index: {
      root: index.root,
      readPackageFile: index.readPackageFile.bind(index),
      countTokens: index.countTokens.bind(index),
    },
  })
}
