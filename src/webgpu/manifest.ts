export const MODEL_REPOSITORY = "LiquidAI/LFM3-Omni-2B-GGUF"
export const MODEL_REVISION = "3d29af2ad166f8299c2d820937e47dc0add20ffc"
export const RUNNTIME_REVISION = "e3a5791666f7f87157d16efd0d42d5b216d94440"
export const LFM3_TOKENIZER_REVISION = "21d75123f86c1f7ffb4bef1ea202710c4e7ebe67"
export const LFM3_TOKENIZER_URL = `https://huggingface.co/LiquidAI/LFM3-Omni-2B/resolve/${LFM3_TOKENIZER_REVISION}/tokenizer.json`

export const MODEL_FILES = [
  {
    id: "model",
    name: "LFM3-Omni-2B-Q4_K_M.gguf",
    bytes: 1_099_630_080,
    sha256: "9f8d30e9d4fd7a9349d586e077988229b3ca0a0e4ad730897563d1eccc9893e2",
  },
  {
    id: "projector",
    name: "mmproj-LFM3-Omni-2B-Q8_0.gguf",
    bytes: 506_842_528,
    sha256: "8a25f9d1931244429de404fccacfb7fb933970a36aa5688d2f5069f29c6b27b1",
  },
] as const

export type ModelFile = {
  readonly id: string
  readonly name: string
  readonly bytes: number
  readonly sha256: string
}
export const MODEL_BYTES = MODEL_FILES.reduce((sum, file) => sum + file.bytes, 0)
export const MAX_READ_BYTES = 2 * 1024 * 1024
export const modelURL = (name: string) =>
  `https://huggingface.co/${MODEL_REPOSITORY}/resolve/${MODEL_REVISION}/${name}`
