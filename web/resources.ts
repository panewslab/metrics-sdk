export type ResourceRow = {
  id: string
  href: string
  values: Record<string, number | null>
}
export type ResourceValues = {
  rows: ResourceRow[]
}
export type ResourceBinding = {
  /** Use your own authenticated backend. Never put a Metrics reader token in a browser. */
  load: (ids: string[], signal: AbortSignal) => Promise<ResourceValues>
  format?: (value: number, metric: string, row: ResourceRow) => string
  onError?: (error: unknown) => void
  /** Deadline per batch. Defaults to 10 seconds. */
  timeoutMs?: number
}
type Result = ResourceRow | null | "error"
const selector = "[data-metrics-value],[data-metrics-link]"

function destination(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === "https:" && !url.username && !url.password) return url.href
  } catch {
    // Display the value even when the backend cannot provide a usable link.
  }
}

/** Bind a list without starting analytics, reading storage or sending visit events. */
export function bindResourceValues(
  root: Element,
  { load, format, onError, timeoutMs = 10000 }: ResourceBinding,
) {
  const number = new Intl.NumberFormat()
  const results = new Map<string, Result>()
  let elements = new Map<string, HTMLElement[]>()
  let pending: { ids: string[]; request: AbortController } | undefined
  let stopped = false

  async function notify(error: unknown) {
    try {
      await onError?.(error)
    } catch (failure) {
      console.error("Metrics resource error handler failed", failure)
    }
  }

  function paint(node: HTMLElement, result: Result | undefined) {
    const row = result === "error" ? null : result
    const metric = node.dataset.metricsValue
    const value = metric ? row?.values?.[metric] : undefined
    let state = !row ? (result === undefined ? "loading" : result === "error" ? "error" : "empty") : "ready"
    if (metric) {
      const available = row && typeof value === "number"
      if (row && !available) state = "empty"
      const text = available
        ? format
          ? format(value, metric, row)
          : number.format(value)
        : state === "loading"
          ? "…"
          : "—"
      if (node.textContent !== text) node.textContent = text
    }
    if (node instanceof HTMLAnchorElement) {
      const href = row && destination(row.href)
      if (href) {
        node.href = href
        node.relList.add("noopener", "noreferrer")
      } else node.removeAttribute("href")
    }
    node.dataset.metricsState = state
  }

  function render(ids: Iterable<string>) {
    for (const id of ids) {
      const result = results.get(id)
      for (const node of elements.get(id) ?? []) {
        try {
          paint(node, result)
        } catch (error) {
          paint(node, "error")
          void notify(error)
        }
      }
    }
  }
  async function next() {
    if (stopped || pending) return
    const ids: string[] = []
    for (const id of elements.keys()) {
      if (!results.has(id)) ids.push(id)
      if (ids.length === 100) break
    }
    if (!ids.length) return
    const request = new AbortController()
    pending = { ids, request }
    // A custom loader may ignore cancellation. Release the queue even then.
    const { signal } = request
    const timer = setTimeout(
      () => request.abort(new DOMException("Resource request timed out", "TimeoutError")),
      timeoutMs,
    )
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
    try {
      const { rows } = await Promise.race([load(ids, signal), aborted])
      if (pending?.request !== request) return
      const byId = new Map(rows.map((row) => [row.id, row]))
      for (const id of ids) if (elements.has(id)) results.set(id, byId.get(id) ?? null)
    } catch (error) {
      if (pending?.request !== request) return
      for (const id of ids) if (elements.has(id)) results.set(id, "error")
      void notify(error)
    } finally {
      clearTimeout(timer)
      if (pending?.request === request) {
        pending = undefined
        render(ids)
        void next()
      }
    }
  }
  function cancel() {
    const active = pending
    pending = undefined
    active?.request.abort()
  }
  function scan() {
    elements = new Map()
    for (const node of root.querySelectorAll<HTMLElement>(selector)) {
      const parent = node.closest<HTMLElement>("[data-metrics-id]")
      const id = parent && root.contains(parent) && parent.dataset.metricsId
      if (!id) {
        paint(node, null)
        continue
      }
      const list = elements.get(id)
      if (list) list.push(node)
      else elements.set(id, [node])
    }
    // Keep only the currently rendered page, including rows shared across pages.
    for (const id of results.keys()) if (!elements.has(id)) results.delete(id)
    if (pending && pending.ids.some((id) => !elements.has(id))) cancel()
    render(elements.keys())
    void next()
  }
  const observer = new MutationObserver((records) => {
    if (
      records.some(
        (record) =>
          record.type === "attributes" ||
          [...record.addedNodes, ...record.removedNodes].some(
            (n) => n instanceof Element && (n.matches(selector) || n.querySelector(selector)),
          ),
      )
    )
      scan()
  })
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributeFilter: ["data-metrics-id", "data-metrics-value", "data-metrics-link"],
  })
  scan()
  return {
    refresh() {
      if (stopped) return
      cancel()
      results.clear()
      scan()
    },
    disconnect() {
      stopped = true
      observer.disconnect()
      cancel()
      elements.clear()
      results.clear()
    },
  }
}
