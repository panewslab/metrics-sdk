import type { WebVitals } from "./index.d.ts"

type Field = "lcp_ms" | "inp_ms" | "cls"

function documentState() {
  return { owners: new Set<string>(), values: {} as Partial<Record<Field, number>>, revision: 0 }
}

// web-vitals observes a document once and resets on bfcache restore. Keep
// only numeric values. A second endpoint may start after LCP has finalized.
export function observeVitals(source: WebVitals, page: Window) {
  let current = documentState()
  page.addEventListener("pageshow", (event) => {
    if (event.persisted) current = documentState()
  })

  const measure =
    (field: Field) =>
    ({ value }: { value: number }) => {
      if (value === current.values[field]) return
      current.values[field] = value
      current.revision++
    }
  source.onLCP(measure("lcp_ms"))
  source.onCLS(measure("cls"))
  // An interaction can finish during visibilitychange, after the library's
  // final report. Buffer changes locally until the capture phase ends.
  source.onINP(measure("inp_ms"), { reportAllChanges: true })

  return (endpoint: string, send: (values: Record<string, number>) => void) => {
    // Stopping a client cannot erase cumulative measurements from the
    // document. Only one opening per endpoint may ever claim these values.
    if (current.owners.has(endpoint)) return
    current.owners.add(endpoint)
    const owner = current
    let sent = 0
    return () => {
      if (owner !== current || sent === current.revision) return
      sent = current.revision
      send({ ...current.values, vital_revision: sent })
    }
  }
}
