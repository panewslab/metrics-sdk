import type { WebVitals } from "./index.d.ts"

type DocumentState = {
  owners: Set<string>
  values: Record<string, number>
  paint?: number
  interaction?: number
}

function documentState(): DocumentState {
  return { owners: new Set(), values: {} }
}

// web-vitals observes a document once and resets on bfcache restore.
// Keep numeric readings only. An endpoint can join after the first paint.
export function observeVitals(source: WebVitals, page: Window) {
  let current = documentState()
  page.addEventListener("pageshow", (event) => {
    if (event.persisted) current = documentState()
  })
  source.onLCP(({ value }) => {
    current.values.lcp_ms = value
  })
  source.onCLS(({ value }) => {
    current.values.cls = value
  })
  // INP may change in either direction throughout the visit. Commit it only
  // when the document goes into the background, even if a paint is ready.
  source.onINP(
    ({ value }) => {
      current.interaction = value
    },
    { reportAllChanges: true },
  )

  let observingPaint = false
  return (endpoint: string, send: (values: Record<string, number>) => void, onFCP?: WebVitals["onFCP"]) => {
    if (current.owners.has(endpoint)) return
    current.owners.add(endpoint)
    if (onFCP && !observingPaint) {
      observingPaint = true
      onFCP(({ value }) => {
        current.paint = value
      })
    }
    const owner = current
    let last: Record<string, number> = {}
    let revision = 0
    return (phase: "progress" | "hidden") => {
      if (owner !== current) return
      if (phase === "hidden" && owner.interaction !== undefined) owner.values.inp_ms = owner.interaction
      const values = { ...owner.values }
      if (onFCP && owner.paint !== undefined) values.fcp_ms = owner.paint
      if (Object.keys(values).every((key) => last[key] === values[key])) return
      last = values
      send({ ...values, vital_revision: ++revision })
    }
  }
}
