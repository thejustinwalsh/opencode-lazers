export function projectFilter(
  input: { projectDirectory: string; projectDirectories?: readonly string[] },
  column = "project_directory",
) {
  if (input.projectDirectories === undefined)
    return { clause: `${column} = ?`, params: [input.projectDirectory] }
  if (input.projectDirectories.length === 0) return { clause: "0", params: [] }
  return {
    clause: `${column} IN (${input.projectDirectories.map(() => "?").join(",")})`,
    params: [...input.projectDirectories],
  }
}
