export type ReviewAttentionCandidate = {
  server: string
  project: string
  sessionID: string
  location: { directory: string; workspaceID?: string }
}
