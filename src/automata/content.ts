/** The bytes a hexadecimal text spells. */
export function bytesOfHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/**
 * Save bytes as a file the browser way, which keeps them exact: the host's own save takes text. An
 * Electron window answers a download with its save dialog.
 */
export function downloadBytes(name: string, type: string, bytes: Uint8Array<ArrayBuffer>) {
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  const link = document.createElement("a")
  link.href = url
  link.download = name.split("/").at(-1) ?? name
  document.body.append(link)
  link.click()
  link.remove()
  // The download has taken the URL once the click's task ends.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
