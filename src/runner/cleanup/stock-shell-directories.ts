import { createHash } from "node:crypto"
import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import { createConnection } from "node:net"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

const frameLimit = 8 * 1024 * 1024

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error("Malformed OpenCode process daemon JSON")
  }
}

async function daemonList(socketPath: string, token: string): Promise<unknown> {
  const socket = createConnection({ path: socketPath, signal: AbortSignal.timeout(5000) })
  try {
    const body = Buffer.from(JSON.stringify({ token, request: { op: "list", mode: "pipe" } }))
    const header = Buffer.alloc(4)
    header.writeUInt32BE(body.length)
    socket.write(Buffer.concat([header, body]))
    const prefix = Buffer.alloc(4)
    let received = 0
    let frame: Buffer | undefined
    for await (const chunk of socket) {
      let offset = 0
      if (received < 4) {
        offset = chunk.copy(prefix, received, 0, Math.min(chunk.length, 4 - received))
        received += offset
        if (received < 4) continue
        const length = prefix.readUInt32BE()
        if (!length || length > frameLimit) throw new Error("Invalid OpenCode process frame")
        frame = Buffer.allocUnsafe(length)
      }
      if (!frame || chunk.length - offset > frame.length - (received - 4))
        throw new Error("Unexpected OpenCode process frame")
      received += chunk.copy(frame, received - 4, offset)
      if (received === frame.length + 4) return parseJson(frame.toString("utf8"))
    }
    throw new Error("Incomplete OpenCode process inventory")
  } finally {
    socket.destroy()
  }
}

async function runningDirectories(directory: string, uid: number) {
  const registration = join(directory, "service.json")
  const runtime = await lstat(directory)
  const file = await lstat(registration)
  if (
    !runtime.isDirectory() ||
    !file.isFile() ||
    [runtime, file].some((item) => item.uid !== uid || (item.mode & 0o077) !== 0)
  )
    throw new Error("Untrusted OpenCode daemon registration")
  const entry = parseJson(await readFile(registration, "utf8"))
  const digest = createHash("sha256")
    .update(await realpath(directory))
    .digest("hex")
    .slice(0, 32)
  const parent = join(process.env.OPENCODE_PTY_SOCKET_DIR || "/tmp", `opencode-pty-${uid}`)
  const socket = join(parent, `${digest}.sock`)
  if (
    !record(entry) ||
    entry.protocol !== 9 ||
    entry.socket !== socket ||
    typeof entry.token !== "string" ||
    !entry.token
  )
    throw new Error("Unsupported OpenCode daemon registration")
  const socketDirectory = await lstat(parent)
  const endpoint = await lstat(socket)
  if (
    !socketDirectory.isDirectory() ||
    !endpoint.isSocket() ||
    [socketDirectory, endpoint].some((item) => item.uid !== uid || (item.mode & 0o077) !== 0)
  )
    throw new Error("Untrusted OpenCode daemon socket")
  return runningPipeDirectories(await daemonList(socket, entry.token))
}

export function runningPipeDirectories(reply: unknown): string[] {
  if (!record(reply) || reply.type !== "processes" || !Array.isArray(reply.processes))
    throw new Error("Invalid OpenCode daemon process inventory")
  const result: string[] = []
  for (const item of reply.processes) {
    if (
      !record(item) ||
      item.mode !== "pipe" ||
      !record(item.lifecycle) ||
      !(
        item.lifecycle.status === "running" ||
        item.lifecycle.status === "exited" ||
        item.lifecycle.status === "failed"
      ) ||
      typeof item.cwd !== "string" ||
      !isAbsolute(item.cwd) ||
      item.cwd.includes("\0")
    )
      throw new Error("Malformed OpenCode daemon process")
    if (item.lifecycle.status === "running") result.push(item.cwd)
  }
  return result
}

export async function stockShellWorkingDirectories(
  state = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode"),
): Promise<string[]> {
  const uid = process.getuid?.()
  if (uid === undefined || !isAbsolute(state))
    throw new Error("Unsupported OpenCode daemon transport")
  const root = join(state, "pty")
  const list = async () => {
    // Read the existing state parent first: a missing or inaccessible profile is not an empty inventory.
    if (!(await readdir(state)).includes("pty")) return []
    const parent = await lstat(root)
    if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0)
      throw new Error("Untrusted OpenCode daemon root")
    return (await readdir(root)).sort()
  }
  const names = await list()
  const result: string[] = []
  for (const name of names) result.push(...(await runningDirectories(join(root, name), uid)))
  if (JSON.stringify(names) !== JSON.stringify(await list()))
    throw new Error("OpenCode daemon registrations changed during observation")
  return result
}
