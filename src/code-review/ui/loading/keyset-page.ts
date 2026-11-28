export type KeysetPage<TItem, TCursor> = {
  items: readonly TItem[]
  cursor: TCursor | null
}

/** Load one cursor page without applying it after its owning task or request has changed. */
export async function loadKeysetPage<TInput, TCursor, TItem>(input: {
  current(): TInput | undefined
  cursor(): TCursor | null | undefined
  controller(): AbortController | undefined
  setController(value: AbortController | undefined): void
  isCurrent(value: TInput): boolean
  load(value: TInput, cursor: TCursor, signal: AbortSignal): Promise<KeysetPage<TItem, TCursor>>
  append(items: readonly TItem[]): void
  setCursor(cursor: TCursor | null): void
  setLoading(value: boolean): void
  setError(value: string | undefined): void
}): Promise<void> {
  const current = input.current()
  const cursor = input.cursor()
  if (!current || cursor == null || input.controller()) return
  const controller = new AbortController()
  input.setController(controller)
  input.setLoading(true)
  input.setError(undefined)
  try {
    const page = await input.load(current, cursor, controller.signal)
    if (controller.signal.aborted || !input.isCurrent(current)) return
    input.append(page.items)
    input.setCursor(page.cursor)
  } catch (error) {
    if (!controller.signal.aborted)
      input.setError(error instanceof Error ? error.message : String(error))
  } finally {
    if (input.controller() === controller) {
      input.setController(undefined)
      input.setLoading(false)
    }
  }
}
