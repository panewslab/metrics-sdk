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
type Session = ReturnType<typeof acquisition> & { id: string; until: number }
const marker = /^#mx=([a-f0-9-]+)(?:\.test)?$/

function keys(endpoint: string, test: boolean) {
  const prefix = "metrics:" + endpoint + (test ? ":test" : "")
  return {
    sessionKey: prefix + ":visit",
    deviceKey: "metrics:" + endpoint + ":device",
    pendingKey: prefix + ":handoff",
    linkPrefix: prefix + ":link:",
    activityPrefix: prefix + ":activity:",
  }
}

// Different tabs must never replace one another's links or deadlines.
// Enumerate keys only on a new-tab handoff or explicit cleanup.
function storageKeys() {
  try {
    return Object.keys(localStorage)
  } catch {
    return []
  }
}

function prune(linkPrefix: string, activityPrefix: string) {
  const now = Date.now()
  const pending = []
  for (const key of storageKeys()) {
    if (key.startsWith(linkPrefix)) {
      const link = read<Link>(key)
      if (link && link.expires > now) pending.push({ key, expires: link.expires })
      else write(key)
    } else if (key.startsWith(activityPrefix) && (read<number>(key) ?? 0) <= now) write(key)
  }
  if (pending.length >= 16) {
    pending.sort((a, b) => b.expires - a.expires)
    for (const { key } of pending.slice(15)) write(key)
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
    const { linkPrefix, activityPrefix } = keys(endpoint, test)
    for (const key of storageKeys()) {
      if (key.startsWith(linkPrefix) && (!issuer || read<Link>(key)?.issuer === issuer)) write(key)
      if (!issuer && key.startsWith(activityPrefix)) write(key)
    }
  }
  if (!issuer) write(keys(endpoint, false).deviceKey)
}

export function browserSession(endpoint: string, issuer: string, test = false, fresh = false) {
  endTabVisit(endpoint, !test)
  const { sessionKey, deviceKey, pendingKey, linkPrefix, activityPrefix } = keys(endpoint, test)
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
  if (token && uuid.test(token)) {
    next = read<Link>(linkPrefix + token)
    if (next) {
      write(linkPrefix + token)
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
  function active(session: Session, now: number) {
    return session.until > now || (read<number>(activityPrefix + session.id) ?? 0) > now
  }
  function store(session: Session, now: number) {
    session.until = now + ttl
    lastCheck = now
    write(sessionKey, session, true)
    // A restored document may predate the first handoff in this session.
    const key = activityPrefix + session.id
    if (read<number>(key) !== undefined) write(key, session.until)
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
        prune(linkPrefix, activityPrefix)
        const token = properties.click_id
        if (!write(linkPrefix + token, { ...data, issuer })) return
        write(activityPrefix + current.id, current.until)
        url.hash = "mx=" + token + (test ? ".test" : "")
      } else {
        next = data
        write(pendingKey, data, true)
      }
    },
  }
}
