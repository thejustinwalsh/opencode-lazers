module.exports = {
  states: [
    {
      value: "open",
      label: "Open",
    },
    {
      value: "queued",
      label: "Queued",
    },
    {
      value: "running",
      label: "Running",
    },
    {
      value: "blocked",
      label: "Blocked / waiting",
    },
    {
      value: "paused",
      label: "Paused",
    },
    {
      value: "completed",
      label: "Completed",
    },
    {
      value: "accepted",
      label: "Accepted",
    },
    {
      value: "integrated",
      label: "Integrated",
    },
    {
      value: "failed",
      label: "Failed / exhausted",
    },
    {
      value: "cancelled",
      label: "Cancelled",
    },
    {
      value: "all",
      label: "All",
    },
  ],
  scopes: [
    {
      label: "This session",
      value: "session",
    },
    {
      label: "Project tasks",
      value: "project",
    },
  ],
  search: "Search tasks…",
  groups: [
    ["open", "queued", "running", "blocked", "paused"],
    ["completed", "accepted", "integrated", "failed", "cancelled"],
    ["all"],
  ],
  metrics: {
    idleWidth: 20,
    meta: 12,
    disclosureHeight: 28,
    disclosureText: 12.5,
    inspectorIcon: 16,
    inspectorBar: 32,
    heading: 13,
    title: 14.5,
    body: 13,
    rowHeight: 30,
    rowGap: 6,
    reference: 12,
    detailGap: 12,
    statLabel: 12,
    statValue: 12.5,
    statGap: 16,
    sectionGap: 6,
    sectionLabel: 12,
    progressGap: 4,
    progressStepGap: 6,
    progressThickness: 2,
    laneHeight: 26,
    tickHeight: 12,
    tickWidth: 2,
  },
  progress: ["Queued", "Working", "Checks", "Review", "Integrated"],
  disclosures: ["Scope", "Checks", "Guidance", "History", "Identifiers", "Specification"],
}
