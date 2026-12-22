import type { RadarLive } from "./live-view.ts"
export type RadarMonitorData = {
  key: string
  live?: RadarLive
  loading: boolean
  stale: boolean
  error: string
  /** Raw text of the last failed read; cleared by the next good frame. */
  readError?: string
  /** Epoch ms the rows were last assembled. */
  asOf?: number
  connection: "connecting" | "connected" | "reconnecting" | "disconnected"
  selectedSessionID: string | null
  inventory?: {
    sessions: InventoryPage
    assignments: InventoryPage
  }
}

type InventoryPage = {
  visible: number
  before: number | "more"
  after: number | "more"
  move: (direction: "previous" | "next") => void
}
