export function chromeExecutable() {
  const executable = Bun.which("google-chrome") ?? Bun.which("chromium")
  if (executable) return executable
  if (process.platform === "darwin")
    return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  throw new Error("The browser probe requires google-chrome or chromium on PATH")
}
