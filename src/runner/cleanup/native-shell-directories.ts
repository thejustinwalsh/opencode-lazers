import { isAbsolute, parse, sep } from "node:path"

type NativeServiceRequest = { baseUrl: string; headers?: HeadersInit | undefined }
type FetchRequest = (url: URL, init: RequestInit) => Promise<Response>

function absoluteDirectory(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isAbsolute(value) &&
    !value.includes("\0") &&
    // On Windows a single leading separator still depends on the current drive.
    (sep !== "\\" || parse(value).root.length > 1)
  )
}

function workingDirectories(payload: unknown): string[] {
  if (
    !payload ||
    typeof payload !== "object" ||
    Object.keys(payload).length !== 1 ||
    !("data" in payload) ||
    !Array.isArray(payload.data) ||
    !payload.data.every(absoluteDirectory)
  )
    throw new Error("Native daemon shell directory inventory is malformed")
  return payload.data
}

/** ONS-4 is not in the pinned generated client. Use the very same service URL and auth. */
export function nativeShellWorkingDirectories(
  service: NativeServiceRequest,
  fetchRequest: FetchRequest = fetch,
  stockInventory?: () => Promise<string[]>,
) {
  const base = new URL(service.baseUrl)
  if (!base.pathname.endsWith("/")) base.pathname += "/"
  const url = new URL("api/experimental/shell/working-directories", base)
  return async (): Promise<string[]> => {
    const response = await fetchRequest(url, {
      method: "GET",
      headers: service.headers,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    }).catch((cause: unknown) => {
      throw new Error("Native daemon shell directory inventory is unavailable", { cause })
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 404 && stockInventory) return stockInventory()
      throw new Error(
        `Native daemon shell directory inventory is unavailable (HTTP ${response.status})`,
      )
    }
    const payload: unknown = await response.json().catch((cause: unknown) => {
      throw new Error("Native daemon shell directory inventory is malformed", { cause })
    })
    return workingDirectories(payload)
  }
}
