import type { Dimensions, Item } from "./index.d.ts"

export function documentTiming(now: number) {
  const timing = performance.getEntriesByType("navigation")[0] as
    (PerformanceNavigationTiming & { activationStart?: number }) | undefined
  const activation = timing?.activationStart ?? 0
  // A prerender can receive and parse the entire response before it becomes
  // the active document. Only include milestones on the visible timeline.
  const elapsed = (at: number) => Math.round(at - activation)
  return {
    navigation: activation ? "prerender" : "document",
    startup_ms: elapsed(now),
    ...(timing &&
      timing.responseStart > activation &&
      timing.responseStart <= now && {
        response_ms: elapsed(timing.responseStart),
      }),
    ...(timing &&
      timing.domInteractive > activation &&
      timing.domInteractive <= now && {
        interactive_ms: elapsed(timing.domInteractive),
      }),
  }
}

export function elapsed() {
  let start: number | undefined
  let visible = 0
  let active = 0
  return {
    update(now: number, activeUntil: number, showing: boolean) {
      if (start !== undefined) {
        visible += now - start
        active += Math.max(0, Math.min(activeUntil, now) - start)
      }
      start = showing ? now : undefined
    },
    values() {
      return { visible_ms: Math.round(visible), active_ms: Math.round(active) }
    },
  }
}

export const content = "[data-metrics-content]"
const targets = "[data-metrics-item], [data-metrics-region], " + content + " > p"
const attrs = [
  "data-metrics-item",
  "data-metrics-title",
  "data-metrics-item-type",
  "data-metrics-target",
  "data-metrics-type",
  "data-metrics-entry",
  "data-metrics-position",
  "data-metrics-placement",
  "data-metrics-region",
  "data-metrics-content",
]

export function watchTargets(
  describe: (el: HTMLElement) => Item | undefined,
  emit: (event: string, properties: Dimensions, item?: Item) => void,
  getActiveUntil: () => number,
) {
  const impressions = new Map<string, string>()
  const itemKey = ({ resource, refs, properties }: Item) =>
    JSON.stringify([
      resource.type,
      resource.id,
      refs?.placement?.type,
      refs?.placement?.id,
      properties?.entry,
      properties?.position,
    ])
  const candidates = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
  const paragraphNumbers = new WeakMap<HTMLElement, number>()
  type Region = { properties: Dimensions; clock: ReturnType<typeof elapsed>; reported: number }
  const regions = new WeakMap<HTMLElement, Region>()
  const visible = new Set<HTMLElement>()
  let showing = !document.hidden

  function sample(el: HTMLElement, now: number, report: boolean) {
    const region = regions.get(el)
    if (!region) return
    region.clock.update(now, getActiveUntil(), visible.has(el) && showing)
    if (!report) return
    const totals = region.clock.values()
    if (totals.visible_ms >= 1000 && totals.visible_ms !== region.reported) {
      region.reported = totals.visible_ms
      emit("region.progress", { ...region.properties, ...totals })
    }
  }

  function expose(el: HTMLElement) {
    if (!el.hasAttribute("data-metrics-item")) return
    const item = describe(el)
    if (!item || candidates.has(el) || impressions.has(itemKey(item))) return
    const timer = setTimeout(() => {
      candidates.delete(el)
      const key = itemKey(item)
      if (!el.isConnected || document.hidden || impressions.has(key)) return
      const id = crypto.randomUUID()
      impressions.set(key, id)
      emit(item.resource.type + ".impression", { impression_id: id }, item)
    }, 1000)
    candidates.set(el, timer)
  }
  function update(el: HTMLElement, now: number, on: boolean) {
    if (on) visible.add(el)
    else visible.delete(el)
    sample(el, now, !on)
    if (on && showing) expose(el)
    else {
      clearTimeout(candidates.get(el))
      candidates.delete(el)
    }
  }

  const observer = new IntersectionObserver(
    (entries) => {
      const now = performance.now()
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        const inView =
          entry.isIntersecting &&
          entry.intersectionRatio >= 0.5 &&
          entry.intersectionRect.width > 0 &&
          entry.intersectionRect.height > 0
        update(el, now, inView && el.isConnected)
      }
    },
    { threshold: [0, 0.5] },
  )

  function visit(el: HTMLElement, on: boolean) {
    if (!on) {
      observer.unobserve(el)
      update(el, performance.now(), false)
      return
    }
    const region = el.dataset.metricsRegion
    const paragraph = el.matches(content + " > p")
    if (region || paragraph) {
      if (paragraph && !paragraphNumbers.has(el)) {
        el.parentElement!.querySelectorAll<HTMLElement>(":scope > p").forEach((p, index) => {
          paragraphNumbers.set(p, index + 1)
        })
      }
      const properties: Dimensions = region
        ? { region }
        : { region: "paragraph", paragraph: paragraphNumbers.get(el)! }
      regions.set(el, { properties, clock: elapsed(), reported: 0 })
    }
    observer.observe(el)
  }
  function scan(node: Node, on: boolean) {
    if (!(node instanceof HTMLElement)) return
    if (node.matches(targets) || regions.has(node)) visit(node, on)
    for (const el of node.querySelectorAll<HTMLElement>(targets)) visit(el, on)
  }

  scan(document.body, true)
  const changes = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        const el = record.target as HTMLElement
        visit(el, false)
        if (el.matches(targets)) visit(el, true)
      } else {
        record.removedNodes.forEach((node) => scan(node, false))
        record.addedNodes.forEach((node) => scan(node, true))
      }
    }
  })
  changes.observe(document.body, { subtree: true, childList: true, attributeFilter: attrs })

  return {
    impression: (item: Item) => impressions.get(itemKey(item)),
    region: (el: HTMLElement) => regions.get(el)?.properties,
    sample(now: number, on: boolean, report: boolean) {
      const changed = showing !== on
      showing = on
      for (const el of visible) {
        sample(el, now, report)
        if (changed) {
          if (on) expose(el)
          else {
            clearTimeout(candidates.get(el))
            candidates.delete(el)
          }
        }
      }
    },
    stop() {
      changes.disconnect()
      observer.disconnect()
      for (const timer of candidates.values()) clearTimeout(timer)
    },
  }
}
