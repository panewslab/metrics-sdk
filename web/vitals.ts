import type { WebVitals } from "./index.d.ts"

type Field = "lcp_ms" | "inp_ms" | "cls"
type Report = (field: Field, value: number) => void

// web-vitals keeps observers for the lifetime of the document and resets
// them on bfcache restore. Never register them once per route or client.
const subscribers = new Set<Report>()
let observing = false

function observe(source: WebVitals) {
  observing = true
  const measure =
    (field: Field) =>
    ({ value }: { value: number }) => {
      for (const report of subscribers) report(field, value)
    }
  source.onLCP(measure("lcp_ms"))
  source.onCLS(measure("cls"))
  // A pending interaction can finish during visibilitychange, just after
  // the library's final report. Buffer changes locally until capture ends.
  source.onINP(measure("inp_ms"), { reportAllChanges: true })
}

export function observeVitals(source: WebVitals, send: (values: Record<string, number>) => void) {
  const values: Partial<Record<Field, number>> = {}
  let revision = 0
  let changed = false
  const update: Report = (field, value) => {
    if (value === values[field]) return
    values[field] = value
    changed = true
  }
  subscribers.add(update)
  if (!observing) observe(source)
  return {
    flush() {
      if (!changed) return
      changed = false
      send({ ...values, vital_revision: ++revision })
    },
    stop() {
      subscribers.delete(update)
    },
  }
}
