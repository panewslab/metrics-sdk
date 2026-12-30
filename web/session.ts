import { uuid, type Dimensions, type Resource } from "./protocol.ts"

export type Attribution = {
  properties: Dimensions
  refs: Record<string, Resource>
}

type Landing = Attribution & { expires: number; session: Session }
type Link = Landing & { issuer: string }

// Only carry placement and correlation fields across the navigation boundary.
// Input, duration and item attributes describe the source view.
const attributionFields = [
  "click_id",
  "entry",
  "position",
  "region",
  "paragraph",
  "placement",
  "creative_id",
  "impression_id",
]

const referrers = new Map([
  ["bing.com", "bing"],
  ["cn.bing.com", "bing"],
  ["baidu.com", "baidu"],
  ["m.baidu.com", "baidu"],
  ["duckduckgo.com", "duckduckgo"],
  ["search.yahoo.com", "yahoo"],
  ["search.yahoo.co.jp", "yahoo"],
  ["t.co", "x"],
  ["x.com", "x"],
  ["twitter.com", "x"],
  ["mp.weixin.qq.com", "wechat"],
  ["weibo.com", "weibo"],
  ["linkedin.com", "linkedin"],
  ["lnkd.in", "linkedin"],
  ["facebook.com", "facebook"],
  ["l.facebook.com", "facebook"],
  ["reddit.com", "reddit"],
  ["t.me", "telegram"],
  ["chatgpt.com", "chatgpt"],
  ["perplexity.ai", "perplexity"],
])

function referrerSource(url: URL, referrer: string) {
  if (!URL.canParse(referrer)) return "direct"
  const from = new URL(referrer)
  if (from.origin === url.origin) return "internal"
  const host = from.hostname.replace(/^www\./, "")
  if (/^google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(host)) return "google"
  return referrers.get(host) ?? "referral"
}

export function acquisition(url: URL, referrer: string, entry: Resource) {
  const source = referrerSource(url, referrer)
  const dimensions: Dimensions = { entry_type: entry.type, entry_id: entry.id }
  // Campaign codes only. Free-text search terms and full referrers stay on the client.
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content"]) {
    const codes = url.searchParams.getAll(key)
    if (!codes.length) continue
    if (codes.length === 1 && /^[\p{Letter}\p{Number}_.-]{1,64}$/u.test(codes[0])) dimensions[key] = codes[0]
    else dimensions.utm_rejected = true
  }
  return { source, dimensions, entry }
}

// Storage is optional in embedded and privacy-restricted browsers.
function read<T>(key: string, tab = false): T | undefined {
  try {
    return JSON.parse((tab ? sessionStorage : localStorage).getItem(key) ?? "null") ?? undefined
  } catch {
    return undefined
  }
}
function write(key: string, value?: unknown, tab = false) {
  try {
    const storage = tab ? sessionStorage : localStorage
    if (value === undefined) storage.removeItem(key)
    else storage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

const ttl = 30 * 60_000
type Session = ReturnType<typeof acquisition> & { id: string; until: number; linked?: boolean }
const marker = /^#mx=([a-f0-9-]+)(?:\.test)?$/

function keys(endpoint: string, test: boolean) {
  const prefix = "metrics:" + endpoint + (test ? ":test" : "")
  return {
    sessionKey: prefix + ":visit",
    deviceKey: "metrics:" + endpoint + ":device",
    pendingKey: prefix + ":handoff",
    linksKey: prefix + ":handoffs",
    activityKey: prefix + ":activity",
  }
}

export function endTabVisit(endpoint: string, test: boolean) {
  const { sessionKey, pendingKey } = keys(endpoint, test)
  write(sessionKey, undefined, true)
  write(pendingKey, undefined, true)
}

// Account changes revoke this client's pending links in both environments.
// Only an explicit forget clears the installation and other tabs' links.
export function clearVisit(endpoint: string, issuer?: string) {
  for (const test of [false, true]) {
    endTabVisit(endpoint, test)
    const { linksKey, activityKey } = keys(endpoint, test)
    if (!issuer) {
      write(linksKey)
      write(activityKey)
      continue
    }
    const links = read<Link[]>(linksKey)
    if (links?.some((link) => link.issuer === issuer)) {
      const keep = links.filter((link) => link.issuer !== issuer)
      write(linksKey, keep.length ? keep : undefined)
    }
  }
  if (!issuer) write(keys(endpoint, false).deviceKey)
}

export function browserSession(endpoint: string, issuer: string, test = false, fresh = false) {
  endTabVisit(endpoint, !test)
  const { sessionKey, deviceKey, pendingKey, linksKey, activityKey } = keys(endpoint, test)
  const device = read<string>(deviceKey)
  const deviceId = device && uuid.test(device) ? device : createDevice()
  function createDevice() {
    const id = crypto.randomUUID()
    return write(deviceKey, id) ? id : undefined
  }
  let current: Session | undefined
  let lastCheck = 0
  let next: Landing | undefined
  const token = location.hash.match(marker)?.[1]
  const links = () => (read<Link[]>(linksKey) ?? []).filter((v) => v.expires > Date.now())
  if (token && uuid.test(token)) {
    const pending = links()
    next = pending.find((v) => v.properties.click_id === token)
    if (next) {
      write(
        linksKey,
        pending.filter((v) => v !== next),
      )
      history.replaceState(history.state, "", location.pathname + location.search)
    }
  } else {
    next = read<Landing>(pendingKey, true)
  }
  write(pendingKey, undefined, true)
  if (fresh) {
    // A mode switch starts a visit even on a page with a valid click token.
    next = undefined
    write(sessionKey, undefined, true)
  }

  // A click can link several tabs to the same session. Never discover a
  // session here: a tab needs its own valid handoff or history first.
  const activity = () => read<Record<string, number>>(activityKey) ?? {}
  function active(session: Session, now: number) {
    return session.until > now || (session.linked && activity()[session.id] > now)
  }
  function store(session: Session, now: number) {
    session.until = now + ttl
    lastCheck = now
    write(sessionKey, session, true)
    if (session.linked) {
      const deadlines = activity()
      for (const key in deadlines) if (deadlines[key] <= now) delete deadlines[key]
      deadlines[session.id] = session.until
      write(activityKey, deadlines)
    }
  }
  function touch() {
    const now = Date.now()
    if (!current || !active(current, now)) return false
    // Throttle storage writes without shortening the active tab's timeout.
    current.until = now + ttl
    if (now - lastCheck >= 15000) store(current, now)
    return true
  }

  return {
    deviceId,
    deviceState: !deviceId ? "unavailable" : deviceId === device ? "reused" : "created",
    touch,
    open(resource: Resource, resume = false) {
      const arrival: ReturnType<typeof acquisition> = resume
        ? {
            source: "resume",
            dimensions: { entry_type: resource.type, entry_id: resource.id },
            entry: resource,
          }
        : acquisition(new URL(location.href), current ? location.href : document.referrer, resource)
      const now = Date.now()
      const target = next?.refs.target
      const landing =
        next &&
        next.expires > now &&
        target?.type === resource.type &&
        target.id === resource.id &&
        (arrival.source === "internal" || arrival.source === "direct")
          ? next
          : undefined
      if (landing) arrival.source = "internal"
      // sessionStorage can be cloned into a new tab. A cold direct or
      // external entry must not inherit the opener's acquisition.
      const type =
        !current &&
        (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type
      const continuing = type === "reload" || type === "back_forward" || arrival.source === "internal"
      const previous = landing?.session ?? current ?? (continuing && read<Session>(sessionKey, true))
      current =
        previous && active(previous, now)
          ? previous
          : {
              ...arrival,
              id: crypto.randomUUID(),
              until: 0,
            }
      store(current, now)
      next = undefined
      write(pendingKey, undefined, true)
      const continuity = current !== previous ? "new" : landing ? "linked" : "continued"
      return { context: current, arrival, landing, continuity }
    },
    follow(url: URL, attribution: Attribution, newTab: boolean) {
      if (!current || !touch()) return
      const properties: Dimensions = {}
      for (const key of attributionFields) {
        const value = attribution.properties[key]
        if (value !== undefined) properties[key] = value
      }
      const data = { refs: attribution.refs, properties, expires: Date.now() + 60_000, session: current }
      if (newTab) {
        // Only a single-use click token enters the link. Its context stays on this origin.
        if (url.hash) return
        const link = { ...data, issuer, session: { ...current, linked: true } }
        if (!write(linksKey, [...links().slice(-15), link])) return
        url.hash = "mx=" + data.properties.click_id + (test ? ".test" : "")
        current.linked = true
        store(current, Date.now())
      } else {
        next = data
        write(pendingKey, data, true)
      }
    },
  }
}
