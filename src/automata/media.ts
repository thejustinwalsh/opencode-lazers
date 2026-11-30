const types: Record<string, string> = {
  css: "text/css",
  csv: "text/csv",
  gif: "image/gif",
  html: "text/html",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  json: "application/json",
  md: "text/markdown",
  pdf: "application/pdf",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain",
  webp: "image/webp",
  yaml: "application/yaml",
  yml: "application/yaml",
}

/** The media type a name suggests; text unless it is a known binary format. */
export const mediaTypeOf = (name: string) =>
  types[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "text/plain"

export const isTextMedia = (type: string) =>
  type.startsWith("text/") ||
  ["application/json", "application/yaml", "image/svg+xml"].includes(type)
