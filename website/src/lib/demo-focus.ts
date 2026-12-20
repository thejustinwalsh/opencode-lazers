// Fractions compare differently sized plates fairly. Keep the current player across
// near ties, but never let an offscreen plate retain playback.
type Player = { ratio: number; activate: (on: boolean) => void }
export function winner<T extends { ratio: number }>(players: Iterable<T>, current?: T) {
  let best: T | undefined
  for (const p of players) if (p.ratio > (best?.ratio ?? 0)) best = p
  return current && current.ratio > 0 && best && best.ratio - current.ratio <= 0.1 ? current : best
}

const players = new Map<Element, Player>()
let current: Player | undefined
let observer: IntersectionObserver | undefined
function select(next?: Player) {
  if (next === current) return
  current?.activate(false)
  current = next
  current?.activate(true)
}
// Two demos can share a row. A direct gesture chooses the player even in a tie.
export function claim(el: Element | null) {
  const player = el && players.get(el)
  if (!document.hidden && player && player.ratio > 0) select(player)
}
function reconcile() {
  const next = document.hidden ? undefined : winner(players.values(), current)
  select(next)
}
export function observePlayer(el: Element, activate: Player["activate"]) {
  if (!observer) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const player = players.get(entry.target)
          if (player) player.ratio = entry.isIntersecting ? entry.intersectionRatio : 0
        }
        reconcile()
      },
      { threshold: Array.from({ length: 101 }, (_, i) => i / 100) },
    )
    document.addEventListener("visibilitychange", reconcile)
  }
  const player = { ratio: 0, activate }
  players.set(el, player)
  observer.observe(el)
  return () => {
    observer?.unobserve(el)
    players.delete(el)
    player.ratio = 0
    reconcile()
    if (!players.size) {
      observer?.disconnect()
      observer = undefined
      document.removeEventListener("visibilitychange", reconcile)
    }
  }
}
