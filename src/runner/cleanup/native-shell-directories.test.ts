import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { nativeShellWorkingDirectories } from "./native-shell-directories.ts"

const service = {
  baseUrl: "https://opencode.localhost",
  headers: { authorization: "Basic fixture" },
}

test("daemon inventory reads the bound authenticated service without redirect, cache, or location", async () => {
  const cwd = resolve("fixture")
  const read = nativeShellWorkingDirectories(service, async (url, init) => {
    expect(url.href).toBe("https://opencode.localhost/api/experimental/shell/working-directories")
    expect(init.method).toBe("GET")
    expect(new Headers(init.headers).get("authorization")).toBe("Basic fixture")
    expect(init.redirect).toBe("error")
    expect(init.cache).toBe("no-store")
    expect(init.body).toBeUndefined()
    return Response.json({ data: [cwd] })
  })
  expect(await read()).toEqual([cwd])
})

test.each([404, 503, 206, 302])(
  "daemon inventory does not use HTTP %i as empty",
  async (status) => {
    const read = nativeShellWorkingDirectories(service, async () =>
      Response.json({ data: [] }, { status }),
    )
    await expect(read()).rejects.toThrow(`unavailable (HTTP ${status})`)
  },
)

test.each([
  ["missing list", {}],
  ["non-array list", { data: "" }],
  ["non-string cwd", { data: [3] }],
  ["relative cwd", { data: [resolve("valid"), "relative"] }],
  ["invalid cwd", { data: [`${resolve("valid")}\0`] }],
  ["incomplete response", { data: [], cursor: "more" }],
] as const)("daemon inventory rejects %s", async (_name, payload) => {
  const read = nativeShellWorkingDirectories(service, async () => Response.json(payload))
  await expect(read()).rejects.toThrow("inventory is malformed")
})

test("daemon inventory refuses transport errors and invalid JSON", async () => {
  const unavailable = nativeShellWorkingDirectories(service, async () => {
    throw new Error("socket closed")
  })
  const malformed = nativeShellWorkingDirectories(service, async () => new Response("{"))
  await expect(unavailable()).rejects.toThrow("inventory is unavailable")
  await expect(malformed()).rejects.toThrow("inventory is malformed")
})

test("only a missing host route delegates to the stock inventory and its errors hold cleanup", async () => {
  let status = 404
  let probes = 0
  const cwd = resolve("detached")
  const read = nativeShellWorkingDirectories(
    service,
    async () => new Response(null, { status }),
    async () => {
      if (++probes === 1) return [cwd]
      throw new Error("daemon unreachable")
    },
  )
  expect(await read()).toEqual([cwd])
  await expect(read()).rejects.toThrow("daemon unreachable")
  status = 403
  await expect(read()).rejects.toThrow("HTTP 403")
  expect(probes).toBe(2)
})
