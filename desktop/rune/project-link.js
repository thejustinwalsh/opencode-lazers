// @ts-check
/* global task */

/**
 * Desktop can call match and exists with only the href. Authorize the read on
 * open and discard its result if the user has since navigated elsewhere.
 * @param {WindowContext} ctx
 * @param {string} kind
 * @param {RegExp} pattern
 * @param {(scope:{id:string,server:string,directory:string},project:string,id:string,current:()=>boolean)=>Promise<void>} visit
 */
function projectLink(ctx, kind, pattern, visit) {
  const { Sessions } = ctx.services
  const prefix = ".lazers/" + kind + "/"
  let revision = 0
  Sessions.RoutedChanged.Connect(() => {
    revision++
  })
  /** @param {string} href */
  function parse(href) {
    if (!href.startsWith(prefix)) return
    const [encoded, path, extra] = href.slice(prefix.length).split("/")
    if (
      extra !== undefined ||
      !encoded ||
      !path ||
      encoded.length > 1200 ||
      !/^(?:[0-9a-f]{2})+$/.test(encoded)
    )
      return
    const id = pattern.exec(path)?.[1]
    if (!id) return
    try {
      const project = decodeURIComponent(encoded.replace(/../g, "%$&"))
      if (project.length <= 200 && project.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(project))
        return { project, id }
    } catch {
      return
    }
  }
  ctx.AddLinkHandler({
    id: "lazers." + kind + ".native",
    priority: 100,
    match: (link) => link.href.startsWith(prefix),
    exists: (link) => Boolean(parse(link.href)),
    open(link) {
      const parsed = parse(link.href)
      const session = Sessions.Routed()
      if (
        !parsed ||
        !session?.id ||
        !session.directory ||
        (link.sessionId && link.sessionId !== session.id)
      )
        return
      const version = ++revision
      const scope = { id: session.id, server: session.serverId, directory: session.directory }
      const current = () => version === revision && !task.signal.aborted
      void visit(scope, parsed.project, parsed.id, current).catch((error) => {
        if (current()) console.warn("LAZERS could not open " + kind + " link", error)
      })
    },
  })
}
module.exports = { projectLink }
