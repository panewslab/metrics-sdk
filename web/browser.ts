import {
  namePattern,
  publicPath,
  resourcePattern,
  scalar,
  type Dimensions,
  type Resource,
} from "./protocol.ts"
import { content, documentTiming, elapsed, watchTargets } from "./observe.ts"
import { browserSession, clearVisit, endTabVisit, type Attribution } from "./session.ts"
import { credentials, transport } from "./transport.ts"
import { diagnostics, exception } from "./diagnostics.ts"
import { observeVitals } from "./vitals.ts"

import type { Binding, Options, EventOptions, Item, Client } from "./index.d.ts"
const failed = { identity_status: "account_failed" } as const
const invalid = { identity_status: "account_invalid" } as const
function userId(binding: Binding) {
  let id
  try {
    id = typeof binding === "function" ? binding() : binding
  } catch {
    return failed
  }
  if (id === undefined && typeof binding === "function") return undefined
  if (id == null) return null
  if (typeof id !== "string" && !Number.isSafeInteger(id)) return invalid
  const value = String(id)
  return resourcePattern.test(value) ? value : invalid
}

function pathname(url: URL) {
  try {
    const path = decodeURI(url.pathname)
    return publicPath.test(path) ? path : undefined
  } catch {
    return
  }
}
function destination(url: URL, meta?: DOMStringMap) {
  const declared = meta?.metricsPage ?? meta?.metricsTarget
  if (declared) {
    const type = meta?.metricsType || "page"
    if (namePattern.test(type) && resourcePattern.test(declared)) return { type, id: declared }
    return
  }
  const path = pathname(url)
  if (!path) return
  // Default pages belong to one origin. Explicit object IDs remain shared
  // across a project's sites and apps, including links to the same item.
  const id =
    (url.protocol === "https:" ? "" : url.protocol) + url.host + "::" + path.slice(1).replaceAll("/", ":")
  if (resourcePattern.test(id)) return { type: "page", id }
  // A click needs its target synchronously. For long paths use a stable,
  // bounded lookup key (FNV-1a) and keep the readable URL as metadata.
  let key = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(url.origin + path))
    key = BigInt.asUintN(64, (key ^ BigInt(byte)) * 0x100000001b3n)
  return { type: "page", id: "url-" + key.toString(36) }
}
function publicLabel(text?: string) {
  return (
    text
      ?.slice(0, 256)
      .replace(/[\u0000-\u001f\u007f\p{Surrogate}]/gu, " ")
      .trim() || undefined
  )
}
function publicResource(resource: Resource, pageTitle: Options["pageTitle"]) {
  const page = document.querySelector<HTMLElement>("[data-metrics-page]")?.dataset
  const path = pathname(new URL(location.href))
  const title =
    page?.metricsPage === resource.id && (page.metricsType || "page") === resource.type
      ? page.metricsTitle
      : undefined
  // document.title may include an account name or search query.
  return { ...resource, label: publicLabel(title || pageTitle?.(resource)), path }
}
function defaultItem(el: HTMLElement): Item | undefined {
  const { metricsItem: id, metricsItemType, metricsTarget, metricsType } = el.dataset
  if (!id || !resourcePattern.test(id)) return
  const type = metricsItemType || (id === metricsTarget && metricsType) || "item"
  if (namePattern.test(type)) return { resource: { type, id } }
}

let claimVitals: ReturnType<typeof observeVitals> | undefined
const clients = new Map<string, Client>()
const sdk = { sdk_version: "1.21.0" }

function optedOut(options: EventOptions) {
  return (
    options.consent === false ||
    navigator.doNotTrack === "1" ||
    (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl
  )
}

export function recordEvent(options: EventOptions, event: string, item?: Item): boolean {
  if (optedOut(options)) return false
  const channel = transport(
    options.endpoint,
    { schema: 1, ...(options.test && { test: true }), client: "Web", dimensions: sdk },
    new AbortController().signal,
  )
  channel.add({
    event_id: crypto.randomUUID(),
    event,
    at: Date.now(),
    resource: item && { ...item.resource, label: publicLabel(item.label) },
    properties: item?.properties,
    refs: item?.refs,
  })
  channel.flush()
  return channel.dispatched
}

export function start(options: Options): Client | undefined {
  const previous = clients.get(options.endpoint)
  if (optedOut(options)) {
    previous?.stop()
    clearVisit(options.endpoint)
    return
  }
  if (previous) {
    if (options.test !== undefined) previous.setTestMode(options.test)
    return previous
  }
  const client = create(options)
  clients.set(options.endpoint, client)
  return client
}

function create(options: Options) {
  let session: ReturnType<typeof browserSession> | undefined
  let test = options.test ?? false
  const issuer = crypto.randomUUID()
  let fresh = false
  let binding = options.userId
  let user: ReturnType<typeof userId>
  let account: ReturnType<typeof credentials>
  const prerendering = () => "prerendering" in document && document.prerendering
  function placement(el: HTMLElement) {
    const entry = el.closest<HTMLElement>("[data-metrics-entry]")?.dataset.metricsEntry
    const position = Number(el.closest<HTMLElement>("[data-metrics-position]")?.dataset.metricsPosition)
    return {
      ...(entry && { entry }),
      ...(Number.isInteger(position) && position > 0 && position <= 1e9 && { position }),
    }
  }
  function describe(el: HTMLElement) {
    const item = (options.item ?? defaultItem)(el)
    if (item)
      return {
        ...item,
        label: item.label ?? el.dataset.metricsTitle,
        properties: { ...placement(el), ...item.properties },
      }
  }
  const controller = new AbortController()
  const { signal } = controller
  let page: ReturnType<typeof openPage> | undefined
  let navigation: "document" | "restore" | "spa" = "document"
  let sendVitals: ((phase: "progress" | "hidden") => void) | undefined
  let leaving = false
  // Register the shared bfcache reset before any client reopens its view.
  const claim = options.webVitals && (claimVitals ??= observeVitals(options.webVitals, window))
  if (claim) {
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) {
          identify()
          if (leaving) endDocument()
          else sendVitals?.("hidden")
        }
      },
      { signal },
    )
  }

  function bindAccount(device?: string) {
    const current = credentials(user, device, options.sign, () => {
      if (current === account) page?.identified()
    })
    account = current
  }
  function openPage(resource: Resource, reason?: string, input?: string) {
    if (!session) {
      session = browserSession(options.endpoint, issuer, test, fresh)
      fresh = false
      bindAccount(session.deviceId)
    }
    const visit = session
    const { context, arrival, landing, continuity } = visit.open(resource, !!reason)
    const language = options.language?.() || document.documentElement.lang || navigator.language
    const channel = transport(
      options.endpoint,
      {
        schema: 1,
        ...(test && { test }),
        session_id: context.id,
        device_id: visit.deviceId,
        client: "Web",
        language,
        source: context.source,
        dimensions: {
          ...context.dimensions,
          ...sdk,
          ...(options.errors && { diagnostics: true }),
          ...(options.appVersion && scalar.test(options.appVersion) && { app_version: options.appVersion }),
        },
      },
      signal,
      (initial) => {
        if (initial && user === undefined) identify()
        return account()
      },
      () => {
        if (showing) progress("initial")
      },
    )
    const view = crypto.randomUUID()
    const origin = performance.now()
    const clock = elapsed()
    const idle = 30_000
    let activeUntil = origin + idle
    let nextRegionReport = origin
    let showing = !document.hidden
    let firstInput = input
    let inputReport: ReturnType<typeof setTimeout> | undefined
    let depth = 0
    let frame = 0
    const pageController = new AbortController()
    const errors = diagnostics(pageController.signal, !!options.errors, (diagnostic, at) => {
      channel.diagnose({
        event: "diagnostic.error",
        event_id: crypto.randomUUID(),
        view_id: view,
        resource,
        at,
        diagnostic,
      })
    })
    const listen = { passive: true, signal: pageController.signal }

    const opening = resource.type + ".opened"
    const referral =
      navigation === "document" && !landing && URL.canParse(document.referrer)
        ? new URL(document.referrer)
        : undefined
    const previous =
      !reason && !landing
        ? (page?.resource ??
          (referral?.origin === location.origin
            ? options.resolve
              ? options.resolve(referral, false)
              : destination(referral)
            : undefined))
        : undefined
    const host =
      referral && referral.origin !== location.origin && referral.hostname.length <= 128
        ? referral.hostname
        : undefined
    function emit(name: string, properties: Dimensions = {}, item?: Item) {
      const incoming = name === opening || name === "landing.opened" ? landing : undefined
      channel.add({
        event_id: crypto.randomUUID(),
        event: name,
        at: Date.now(),
        view_id: view,
        resource: item
          ? { ...item.resource, label: publicLabel(item.label) }
          : name === opening
            ? publicResource(resource, options.pageTitle)
            : resource,
        refs: {
          entry: context.entry,
          ...(name === opening && previous && { referrer: previous }),
          ...(item ? { ...item.refs, origin: resource } : incoming?.refs),
        },
        properties: {
          ...(item ? item.properties : incoming?.properties),
          ...properties,
        },
      })
    }
    clock.update(origin, activeUntil, showing)
    const { utm_source, utm_campaign, utm_medium, utm_content } = arrival.dimensions
    const documentLoad = !reason && navigation !== "spa"
    // Measurements belong to this document, including later SPA routes.
    if (documentLoad && claim) {
      sendVitals = claim(
        options.endpoint,
        (values) => {
          emit("web.vitals", values)
          if (pageController.signal.aborted) channel.flush()
        },
        options.webVitals?.onFCP,
      )
    }
    if (reason) emit("view.resumed", { reason, initial_visibility: showing ? "visible" : "hidden" })
    else
      emit(opening, {
        ...(navigation === "document" ? documentTiming(origin) : { navigation }),
        initial_visibility: showing ? "visible" : "hidden",
        ...(documentLoad &&
          sendVitals && { vitals_enabled: true, ...(options.webVitals?.onFCP && { fcp_enabled: true }) }),
        ...(navigation === "document" && { device_state: visit.deviceState }),
        session_entry: continuity,
        open_source: utm_source || arrival.source,
        ...(host && { referrer_host: host }),
        ...(utm_campaign && { open_campaign: utm_campaign }),
        ...(utm_medium && { open_medium: utm_medium }),
        ...(utm_content && { open_content: utm_content }),
      })
    if (landing) emit("landing.opened")
    const watch = watchTargets(describe, emit, () => activeUntil)

    function sample(now: number, report: boolean) {
      clock.update(now, activeUntil, showing)
      watch.sample(now, showing, report)
    }

    function activity(event: Event) {
      if (!showing || !event.isTrusted) return
      if (!firstInput && event.type !== "pointermove") {
        firstInput = event.type
        // Coalesce taps with an imminent click, hide or navigation. Keep a
        // first interaction after dispatch even if the tab dies before 10s.
        if (channel.dispatched) inputReport = setTimeout(() => progress("input"), 300)
      }
      const now = performance.now()
      if (now < activeUntil - idle + 250) return
      if (!visit.touch()) {
        resume("idle", firstInput && event.type !== "pointermove" ? event.type : undefined)
        return
      }
      sample(now, false)
      activeUntil = now + idle
    }
    function measure() {
      frame = 0
      const element = document.querySelector(content) ?? document.documentElement
      const { height, top } = element.getBoundingClientRect()
      if (height > 0) depth = Math.max(depth, Math.min(100, Math.floor(((innerHeight - top) * 100) / height)))
    }
    function scheduleMeasure() {
      if (showing && !frame) frame = requestAnimationFrame(measure)
    }
    function progress(reason: string, terminal = false) {
      clearTimeout(inputReport)
      const now = performance.now()
      const reportRegions =
        reason !== "initial" && reason !== "input" && (reason !== "heartbeat" || now >= nextRegionReport)
      if (reportRegions) nextRegionReport = now + 60_000
      sample(now, reportRegions)
      if (showing && reason !== "navigate") measure()
      if (documentLoad) sendVitals?.("progress")
      emit("view.progress", {
        ...clock.values(),
        elapsed_ms: Math.round(now - origin),
        depth,
        interacted: !!firstInput,
        ...(firstInput && { first_input: firstInput }),
        reason,
        terminal,
      })
      if (terminal || !showing) channel.flush()
    }

    function click(href: string, newTab = false, item?: Item, anchor?: HTMLAnchorElement): string {
      identify()
      if (pageController.signal.aborted) return page!.click(href, newTab, item, anchor)
      if (!URL.canParse(href, location.href)) return href
      if (!visit.touch()) return resume("idle").click(href, newTab, item, anchor)
      const url = new URL(href, location.href)
      if (url.protocol !== "https:" && url.protocol !== "http:") return href
      const internal = url.origin === location.origin
      const target = internal
        ? options.resolve
          ? options.resolve(url, false)
          : destination(url, anchor?.dataset)
        : undefined
      const body = anchor?.closest(content)
      const section = anchor?.closest<HTMLElement>("[data-metrics-region], p")
      const region = section && watch.region(section)
      const labeled = body || anchor?.hasAttribute("data-metrics-link")
      if (!item && !target && (!labeled || (internal && options.resolve))) return href
      if (internal && url.pathname === location.pathname && url.hash && !item) return href
      const refs: Attribution["refs"] = { ...item?.refs, origin: resource }
      if (target) refs.target = target
      const impression = item && watch.impression(item)
      const properties: Dimensions = {
        entry: body ? "content" : resource.type === "page" ? resource.id : resource.type,
        ...(anchor && placement(anchor)),
        ...region,
        ...item?.properties,
        ...(impression && { impression_id: impression }),
        click_id: crypto.randomUUID(),
      }
      const details: Dimensions = { target_host: url.hostname }
      if (anchor && !item) {
        const scope = section ?? body ?? document.body
        const position =
          properties.position ?? Array.from(scope.querySelectorAll("a[href]")).indexOf(anchor) + 1
        details.link_id = anchor.dataset.metricsLink ?? (region?.paragraph ?? "page") + "." + position
      }
      clearTimeout(inputReport)
      emit(
        item ? item.resource.type + ".clicked" : "link.clicked",
        { ...properties, ...details, ...(firstInput && { first_input: firstInput, interacted: true }) },
        { resource: item?.resource ?? resource, label: item?.label, refs },
      )
      channel.flush()
      if (target) visit.follow(url, { refs, properties }, newTab)
      return url.href
    }

    function onClick(event: MouseEvent) {
      if (
        !event.isTrusted ||
        !(event.target instanceof Element) ||
        event.defaultPrevented ||
        (event.type === "click" ? event.button !== 0 : event.button !== 1)
      )
        return
      const anchor = event.target.closest<HTMLAnchorElement>("a[href]")
      if (!anchor || anchor.hasAttribute("download")) return
      const el = anchor.closest<HTMLElement>("[data-metrics-item]")
      const newTab =
        anchor.target === "_blank" || event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey
      const original = anchor.getAttribute("href")!
      const url = click(anchor.href, newTab, el ? describe(el) : undefined, anchor)
      if (newTab && url !== anchor.href) {
        anchor.href = url
        setTimeout(() => {
          if (anchor.href === url) anchor.setAttribute("href", original)
        })
      }
    }

    if (showing) measure()
    for (const event of ["pointerdown", "pointermove", "keydown", "touchstart", "wheel"]) {
      window.addEventListener(event, activity, { ...listen, capture: true })
    }
    window.addEventListener("scroll", scheduleMeasure, listen)
    window.addEventListener("resize", scheduleMeasure, listen)
    document.addEventListener("click", onClick, { ...listen, capture: true })
    document.addEventListener("auxclick", onClick, { ...listen, capture: true })
    // Check short visits promptly. A long-lived visible tab only needs one snapshot a minute.
    let heartbeat: ReturnType<typeof setTimeout>
    function schedule(delay = 10000) {
      heartbeat = setTimeout(() => {
        identify()
        if (pageController.signal.aborted) return
        progress("heartbeat")
        schedule(Math.min(delay * 2, 60000))
      }, delay)
    }
    if (showing) schedule()
    document.addEventListener(
      "visibilitychange",
      () => {
        identify()
        if (pageController.signal.aborted || showing === !document.hidden) return
        showing = !document.hidden
        if (showing) {
          if (!visit.touch()) {
            resume("idle")
            return
          }
          activeUntil = performance.now() + idle
          sample(performance.now(), false)
          measure()
          schedule()
        } else {
          clearTimeout(heartbeat)
          errors.flush()
          progress("hidden")
        }
      },
      listen,
    )
    return {
      key: location.pathname,
      flush() {
        channel.flush()
        errors.flush()
      },
      capture: errors.capture,
      identified() {
        // An anonymous opening was already dispatched. Bind the account from
        // this point forward without replaying the view or changing its source.
        if (channel.dispatched) emit("identity.bound")
      },
      resource,
      emit,
      click,
      close(reason?: string) {
        if (reason) {
          errors.flush()
          progress(reason, true)
        }
        pageController.abort()
        watch.stop()
        cancelAnimationFrame(frame)
        clearTimeout(heartbeat)
        clearTimeout(inputReport)
      },
    }
  }

  function resume(reason: string, input?: string) {
    const prior = page!
    prior.flush()
    prior.close()
    page = openPage(prior.resource, reason, input)
    return page
  }

  function identify(...args: [] | [Binding]) {
    if (signal.aborted) return
    const next = args.length ? args[0] : binding
    const id = userId(next)
    if (user === id) {
      binding = next
      return
    }
    const switching = typeof user === "string"
    if (switching) {
      sendVitals = undefined
      page?.close(id ? "switch" : "logout")
      clearVisit(options.endpoint, issuer)
      session = undefined
      fresh = true
    } else if (user !== undefined || args.length) {
      // null is an anonymous visit. An unresolved startup getter can still
      // bind its first unsent batch, never an already delivered event.
      page?.flush()
    }
    binding = next
    user = id
    if (session) bindAccount(session.deviceId)
    if (page && switching) page = openPage(page.resource, id ? "switch" : "logout")
    else if (typeof id === "string" && !options.sign) page?.identified()
  }

  function navigate() {
    if (signal.aborted || prerendering()) return
    identify()
    const url = new URL(location.href)
    const resource = options.resolve
      ? options.resolve(url, true)
      : destination(url, document.querySelector<HTMLElement>("[data-metrics-page]")?.dataset)
    if (
      resource &&
      page &&
      page.key === location.pathname &&
      page.resource.type === resource.type &&
      page.resource.id === resource.id
    )
      return
    if (!resource || navigation === "restore") sendVitals = undefined
    page?.close("navigate")
    page = resource ? openPage(resource) : undefined
    navigation = "spa"
  }
  function endDocument() {
    // A client started while hidden can own an unsent document snapshot.
    sendVitals?.("hidden")
    page?.close("pagehide")
    page = undefined
    sendVitals = undefined
    leaving = false
  }
  window.addEventListener(
    "pagehide",
    () => {
      // A visible page becomes hidden after pagehide. Let web-vitals finish
      // in that transition so the final progress and measurements travel together.
      if (sendVitals && !document.hidden) leaving = true
      else endDocument()
    },
    { signal },
  )
  if (prerendering()) document.addEventListener("prerenderingchange", navigate, { signal, once: true })
  window.addEventListener(
    "pageshow",
    (event) => {
      if (event.persisted) navigation = "restore"
      navigate()
    },
    { signal },
  )
  window.addEventListener("popstate", navigate, { signal })
  navigate()
  return {
    setTestMode(enabled: boolean) {
      if (signal.aborted || test === enabled) return
      sendVitals = undefined
      page?.close("environment")
      page = undefined
      endTabVisit(options.endpoint, test)
      session = undefined
      test = enabled
      fresh = true
      navigate()
    },
    navigate,
    click: (href: string, newTab: boolean, item?: Item) => page?.click(href, newTab, item) ?? href,
    track(event: string, properties?: Dimensions, item?: Item) {
      if (!page) return
      identify()
      if (!session!.touch()) resume("idle")
      page.emit(event, properties, item)
    },
    captureException(error: unknown, code?: string) {
      page?.capture(exception(error, "handled", code))
    },
    identify,
    flush: () => page?.flush(),
    stop(forget = false) {
      if (signal.aborted) return
      clients.delete(options.endpoint)
      sendVitals = undefined
      controller.abort()
      page?.close()
      page = undefined
      if (forget) clearVisit(options.endpoint)
    },
  }
}
