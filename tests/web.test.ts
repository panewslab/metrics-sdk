import assert from "node:assert/strict"
import test from "node:test"
import { elapsed } from "../web/observe.ts"
import { observeVitals } from "../web/vitals.ts"
import {
  createResourceReader,
  readRanking,
  ResourceDisplayError,
  readResourceRanking,
  readResourceGroups,
} from "../web/resources.ts"
import { recordEvent } from "../web/browser.ts"
import { acquisition, browserSession, clearVisit } from "../web/session.ts"
import { credentials, transport } from "../web/transport.ts"
import { DAY, maxBytes, validPacket, type Envelope } from "../web/protocol.ts"
import { exception, scriptFile } from "../web/diagnostics.ts"

test("a display sends only resource IDs and environment, with credentials reserved for members and test data", async (t) => {
  const display = "https://metrics.example.org/api/display/shop/products"
  const requests: Request[] = []
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init))
    return requests.length === 3 ? new Response(null, { status: 401 }) : Response.json({ rows: [] })
  })
  for (const opts of [{}, { members: true }]) await createResourceReader({ display, ...opts })(["42"])
  await assert.rejects(
    createResourceReader({ display, test: true })(["42"]),
    (e) => e instanceof ResourceDisplayError && e.status === 401,
  )
  assert.deepEqual(
    requests.map((r) => [r.credentials, r.referrerPolicy, r.redirect]),
    [
      ["omit", "no-referrer", "error"],
      ["include", "no-referrer", "error"],
      ["include", "no-referrer", "error"],
    ],
  )
  assert.deepEqual(
    await Promise.all(requests.map((r) => r.json())),
    [false, false, true].map((test) => ({ ids: ["42"], test })),
  )
})

test("member lists send the cohort and revision in one authenticated request per page", async (t) => {
  const display = "https://metrics.example.org/api/display/shop/sales"
  const query = { metric: "sales", from: 1, to: 10, filters: { category: ["books"] } }
  const requests: Request[] = []
  const group = { ...query, group: "brand", limit: 5, offset: 5, revision: 7 } as const
  const result = {
    total: 2,
    missing: 1,
    revision: 7,
    through: 9,
    rows: [{ id: "a", value: 0, href: "https://metrics.example.org/app/" }],
  }
  const controller = new AbortController()
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.signal, controller.signal)
    requests.push(new Request(input, init))
    return requests.length === 1 ? Response.json(result) : new Response(null, { status: 409 })
  })
  assert.deepEqual(await readResourceRanking({ display }, query, controller.signal), result)
  await assert.rejects(
    readResourceGroups({ display, test: true }, group, controller.signal),
    (e) => e instanceof ResourceDisplayError && e.status === 409,
  )
  for (const r of requests) {
    assert.equal(r.url, display)
    assert.equal(r.credentials, "include")
    assert.equal(r.redirect, "error")
  }
  assert.deepEqual(await Promise.all(requests.map((r) => r.json())), [
    { test: false, query },
    { test: true, query: group },
  ])
})

test("a ranking preserves server order and distinguishes unavailable from empty", async (t) => {
  const url = "https://metrics.example.org/api/rankings/public"
  const ranking = { ids: ["b", "a"], from: 1, to: 2, asOf: 2 }
  const controller = new AbortController()
  const request = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(input, url)
    assert.deepEqual(init, {
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    })
    return Response.json(ranking)
  })
  assert.deepEqual(await readRanking(url, controller.signal), ranking)
  request.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }))
  await assert.rejects(readRanking(url), (e) => e instanceof ResourceDisplayError && e.status === 404)
  await assert.rejects(readRanking("http://example.org"), TypeError)
})

test("an action can be recorded without tracking visits, cookies, storage or an account", (t) => {
  const endpoint = "https://metrics.example.org/api/collect/example"
  const item = { resource: { type: "course", id: "42" }, refs: { lesson: { type: "lesson", id: "7" } } }
  const requests: RequestInit[] = []
  t.mock.method(globalThis, "fetch", async (_: RequestInfo | URL, init: RequestInit) => {
    requests.push(init)
    return new Response(null, { status: 202 })
  })
  assert.equal(recordEvent({ endpoint, consent: false }, "lesson.approved", item), false)
  assert.equal(recordEvent({ endpoint }, "invalid event", item), false)
  assert.equal(recordEvent({ endpoint, test: true }, "lesson.approved", item), true)
  assert.equal(requests.length, 1)
  const [request] = requests
  assert.equal(request.credentials, "omit")
  assert.equal(request.referrerPolicy, "no-referrer")
  assert.equal(request.keepalive, true)
  const body = JSON.parse(String(request.body))
  assert.deepEqual(Object.keys(body).sort(), ["client", "dimensions", "events", "schema", "test"])
  assert.equal(body.test, true)
  assert.deepEqual(Object.keys(body.dimensions), ["sdk_version"])
  const [{ at, event_id }] = body.events
  assert.deepEqual(body.events, [{ at, event_id, event: "lesson.approved", ...item }])
  assert.ok(validPacket(body, Date.now()))
})

test("a delayed diagnostic keeps only public stack locations and cannot invalidate a view batch", async () => {
  const ex = new TypeError("private customer input")
  ex.stack = `TypeError: private customer input
    at async join (https://example.org/private/a.js?token=private:1:2009)
    at Proxy.z [as join] (https://example.org/b.js:2:7)
    load@https://example.org/c.js#private:9:30
    at chrome-extension://private/background.js:1:4`
  const d = exception(ex, "promise")
  assert.deepEqual(d.frames, [
    { symbol: "join", file: "a.js", line: 1, column: 2009 },
    { symbol: "Proxy.z", file: "b.js", line: 2, column: 7 },
    { symbol: "load", file: "c.js", line: 9, column: 30 },
  ])
  assert.doesNotMatch(JSON.stringify(d), /private/)
  assert.equal(
    scriptFile("https://cdn.example/a/file.min.js/abcdef123456?token=private")?.file,
    "file.min.js",
  )
  assert.equal(scriptFile("https://cdn.example/beacon.js/vce706a66e593?private")?.file, "beacon.js")
  assert.equal(scriptFile("https://cdn.example/private/abcdef123456"), undefined)
  const now = Date.now()
  const e = { event_id: crypto.randomUUID(), event: "diagnostic.error", at: now - 2 * DAY, diagnostic: d }
  const view = { event_id: crypto.randomUUID(), event: "screen.opened", at: now }
  const accepts = (...events: unknown[]) => validPacket({ schema: 1, events }, now)
  assert.ok(accepts(e))
  assert.ok(validPacket({ schema: 1, test: true, events: [e] }, now))
  assert.ok(!validPacket({ schema: 1, test: "false", events: [view] }, now))
  assert.ok(!accepts({ ...view, at: e.at }))
  assert.ok(!accepts({ ...e, diagnostic: { ...d, message: ex.message } }))
  assert.ok(!accepts({ ...e, event: "diagnostic.crash" }))
  assert.ok(!accepts(view, { ...e, at: now }))
})

test("document metrics coalesce latest values, omit missing observations and detach across visits", () => {
  type Callback = (sample: { value: number; entries?: unknown[] }) => void
  let cls!: Callback, inp!: Callback, lcp!: Callback, paint!: Callback
  let registrations = 0
  const observers = {
    onCLS(callback: Callback) {
      cls = callback
      registrations++
    },
    onLCP(callback: Callback) {
      lcp = callback
    },
    onINP(callback: Callback, options?: { reportAllChanges: boolean }) {
      assert.ok(options?.reportAllChanges)
      inp = callback
    },
  }
  const page = new EventTarget() as Window
  const claim = observeVitals(observers, page)
  const snapshots: Record<string, number>[] = []
  const save = (values: Record<string, number>) => snapshots.push(values)
  const first = claim("shop", save, (callback) => {
    paint = callback
  })!
  first("progress")
  paint({ value: 1040, entries: [{ name: "private" }] })
  inp({ value: 600 })
  first("progress")
  first("progress")
  lcp({ value: 2364, entries: [{ name: "private" }] })
  first("progress")
  const late = claim("team", save)!
  late("progress")
  cls({ value: 0 })
  inp({ value: 384 })
  first("hidden")
  first("hidden")
  assert.equal(claim("shop", save), undefined)
  page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
  const restore = claim("shop", save)!
  cls({ value: 0 })
  late("hidden")
  restore("hidden")
  assert.equal(registrations, 1)
  assert.deepEqual(snapshots, [
    { fcp_ms: 1040, vital_revision: 1 },
    { fcp_ms: 1040, lcp_ms: 2364, vital_revision: 2 },
    { lcp_ms: 2364, vital_revision: 1 },
    { fcp_ms: 1040, cls: 0, lcp_ms: 2364, inp_ms: 384, vital_revision: 3 },
    { cls: 0, vital_revision: 1 },
  ])
})

test("visitor time excludes background intervals and caps idle activity", () => {
  const clock = elapsed()
  clock.update(0, 30000, true)
  clock.update(41000, 30000, false)
  clock.update(60000, 90000, true)
  clock.update(64500, 90000, false)
  assert.deepEqual(clock.values(), { visible_ms: 45500, active_ms: 34500 })
})

test("first touch records campaign codes, never a raw URL or a free-text search", () => {
  const url = new URL(
    "https://example.test/?utm_source=mail&utm_term=secret&utm_campaign=user%40email.test&query=private",
  )
  const entry = { type: "page", id: "home" }
  const result = acquisition(url, "https://www.google.com/search?q=secret", entry)
  assert.deepEqual(result, {
    source: "google",
    dimensions: { entry_type: "page", entry_id: "home", utm_source: "mail", utm_rejected: true },
    entry,
  })
  assert.equal(acquisition(url, "https://google.com.untrusted.test", entry).source, "referral")
  const tagged = new URL("https://example.test/?utm_source=a&utm_source=b&utm_campaign=春季.1")
  const social = acquisition(tagged, "https://t.co/ignored", entry)
  assert.equal(social.source, "x")
  assert.equal(social.dimensions.utm_source, undefined)
  assert.equal(social.dimensions.utm_campaign, "春季.1")
  assert.equal(social.dimensions.utm_rejected, true)
  assert.equal(acquisition(tagged, "https://example.test/p", entry).source, "internal")
})

test("session activity, first touch and one-use links survive cross-tab and SPA navigation", (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  for (const key of ["location", "document", "history", "localStorage", "sessionStorage"]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const storage: Record<string, string> = {}
  const mock = Object.setPrototypeOf(storage, {
    getItem: (k: string) => storage[k],
    setItem: (k: string, v: string) => {
      storage[k] = v
    },
    removeItem: (k: string) => {
      delete storage[k]
    },
  })
  const location = new URL("https://example.test/home")
  Object.assign(globalThis, {
    location,
    document: { referrer: "https://www.google.com/" },
    history: {
      replaceState() {
        location.hash = ""
      },
    },
  })
  for (const key of ["sessionStorage", "localStorage"])
    Object.defineProperty(globalThis, key, { configurable: true, value: mock })
  const source = "https://metrics.test/source"
  const target = { type: "lesson", id: "7" }
  const session = browserSession(source, "seller", true)
  const { context: first } = session.open({ type: "page", id: "home" })
  const device = session.deviceId
  assert.ok(device)
  assert.equal(session.deviceState, "created")
  documentRef("https://example.test/start")
  const historyPage = browserSession(source, "history", true)
  assert.equal(historyPage.open(target).context.id, first.id)
  documentRef("")
  function documentRef(referrer: string) {
    Object.assign(document, { referrer })
  }
  const direct = browserSession(source, "buyer")
  assert.equal(direct.deviceId, device)
  assert.equal(direct.deviceState, "reused")
  const b = direct.open(target).context
  assert.notEqual(b.id, first.id)
  assert.equal(b.source, "direct")
  documentRef("https://www.bing.com/search")
  const c = browserSession(source, "buyer").open(target).context
  assert.equal(c.source, "bing")
  assert.equal(new Set([first.id, b.id, c.id]).size, 3)
  documentRef("")
  now += 30 * 60000 - 500
  const clicks = ["red", "blue"].map((creative) => {
    const url = new URL("https://example.test/lesson/7")
    const properties = { click_id: crypto.randomUUID(), creative_id: creative, entry: "sidebar", position: 2 }
    session.follow(
      url,
      {
        properties: {
          ...properties,
          first_input: "pointerdown",
          interacted: true,
          active_ms: 2300,
          invoice: "17",
        },
        refs: { target },
      },
      true,
    )
    return { url, properties }
  })
  now += 1000
  const handoff = new URL("https://example.test/lesson/7")
  session.follow(handoff, { refs: { target }, properties: { click_id: crypto.randomUUID() } }, true)
  const stale = new URL(handoff.pathname, handoff)
  direct.open(target)
  direct.follow(stale, { refs: { target }, properties: { click_id: crypto.randomUUID() } }, true)
  assert.ok(stale.hash)
  const preview = browserSession(source, "buyer", true, true)
  preview.open(target)
  clearVisit(source, "buyer")
  location.href = stale.href
  const other = browserSession(source, "other")
  assert.equal(other.deviceId, device)
  assert.equal(other.open(target).landing, undefined)
  location.href = handoff.href
  const switched = browserSession(source, "other", true, true).open(target)
  assert.notEqual(switched.context.id, first.id)
  assert.equal(switched.landing, undefined)
  const children = []
  for (const click of clicks.reverse()) {
    location.href = click.url.href
    assert.match(location.hash, /^#mx=.*\.test$/)
    assert.equal(browserSession(source, "buyer").open(target).landing, undefined)
    const child = browserSession(source, "other", true)
    children.push(child)
    const result = child.open(target)
    assert.equal(result.continuity, "linked")
    assert.equal(result.context.source, "google")
    assert.equal(result.context.id, first.id)
    assert.equal(result.arrival.source, "internal")
    assert.deepEqual(result.landing?.properties, click.properties)
    assert.equal(location.hash, "")
    location.href = click.url.href
    assert.equal(browserSession(source, "seller", true).open(target).landing, undefined)
  }
  const independent = browserSession(source, "reader", true)
  const sibling = independent.open(target).context
  assert.notEqual(sibling.id, first.id)
  const unrelated = new URL("https://example.test/lesson/7")
  independent.follow(unrelated, { refs: { target }, properties: { click_id: crypto.randomUUID() } }, true)
  assert.ok(unrelated.hash)
  now += 25 * 60000
  assert.ok(children[0].touch())
  now += 6 * 60000
  assert.equal(direct.touch(), false)
  assert.equal(other.touch(), false)
  assert.equal(independent.touch(), false)
  assert.equal(independent.open(target).continuity, "new")
  assert.equal(historyPage.open(target).context.id, first.id)
  assert.ok(session.touch())
  assert.equal(children[1].open(target).context.id, first.id)
  const sameTab = new URL("https://example.test/lesson/7")
  session.follow(sameTab, { properties: clicks[0].properties, refs: { target } }, false)
  location.search = "?utm_source=mail"
  const redirected = session.open({ ...target, id: "8" })
  assert.equal(redirected.landing, undefined)
  assert.equal(redirected.continuity, "continued")
  assert.equal(redirected.context.id, first.id)
  assert.equal(redirected.arrival.dimensions.utm_source, "mail")
  assert.equal(redirected.context.dimensions.utm_source, undefined)
  now += 30 * 60000
  const later = session.open(target)
  assert.notEqual(later.context.id, first.id)
  assert.equal(later.continuity, "new")
  assert.equal(later.context.dimensions.utm_source, "mail")
  assert.equal(later.context.source, "internal")
  now += 30 * 60000
  const resumed = session.open(target, true)
  assert.notEqual(resumed.context.id, later.context.id)
  assert.equal(resumed.context.source, "resume")
  assert.equal(resumed.context.dimensions.utm_source, undefined)
  clearVisit(source)
  assert.equal(Object.keys(storage).length, 0)
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("blocked", "SecurityError")
    },
  })
  const blocked = browserSession(source, "buyer")
  assert.equal(blocked.deviceState, "unavailable")
  assert.equal(blocked.deviceId, undefined)
})

test("a slow account can bind the first unsent events without blocking exits or claiming anonymous visits", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const ids: (string | undefined)[] = []
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    ids.push(JSON.parse(String(init.body)).actor_id)
    return Promise.resolve(new Response(null, { status: 202 }))
  })
  let identity = credentials(undefined, undefined)
  const sink = transport("https://events.test/", { schema: 1 }, new AbortController().signal, () =>
    identity(),
  )
  const add = () => sink.add({ event_id: crypto.randomUUID(), event: "screen.opened", at: Date.now() })
  add()
  t.mock.timers.tick(1500)
  assert.equal(ids.length, 0)
  identity = credentials("returning", undefined)
  t.mock.timers.tick(3500)
  identity = credentials(null, undefined)
  add()
  t.mock.timers.tick(1500)
  identity = credentials(undefined, undefined)
  add()
  sink.flush()
  assert.deepEqual(ids, ["returning", undefined, undefined])
})

test("a recovered view resends its missing opening once, under the original identity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const calls: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    calls.push(String(init.body))
    if (calls.length <= 3) throw new TypeError("offline")
    return new Response(null, { status: 202 })
  })
  let identity = credentials(null, undefined)
  const sink = transport(
    "https://events.test/",
    { schema: 1, test: true },
    new AbortController().signal,
    () => identity(),
  )
  const emit = (event: string) => {
    sink.add({ event_id: crypto.randomUUID(), event, at: Date.now() })
    sink.flush()
  }
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  emit("page.opened")
  for (const delay of [1300, 2300]) {
    await settle()
    t.mock.timers.tick(delay)
  }
  await settle()
  assert.equal(calls.length, 3)
  identity = credentials("signed-in", undefined)
  emit("identity.bound")
  await settle()
  emit("view.progress")
  await settle()
  assert.equal(calls.length, 6)
  assert.equal(calls[4], calls[0])
  assert.equal(JSON.parse(calls[0]).actor_id, undefined)
  assert.equal(JSON.parse(calls[3]).actor_id, "signed-in")
})

test("batches respect packet limits, retry identical event IDs, and never send credentials", async (t) => {
  const calls: string[] = []
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = async (_input, init) => {
    assert.equal(init?.credentials, "omit")
    assert.equal(init?.referrerPolicy, "no-referrer")
    assert.equal(init?.keepalive, true)
    assert.match(new Headers(init?.headers).get("Content-Type")!, /^text\/plain/)
    calls.push(String(init?.body))
    return new Response(null, { status: calls.length === 1 ? 429 : 422, headers: { "Retry-After": "0.01" } })
  }
  const controller = new AbortController()
  const sink = transport(
    "https://metrics.test/source",
    {
      schema: 1,
      session_id: crypto.randomUUID(),
      client: "Web",
      language: "zh",
      source: "direct",
    },
    controller.signal,
  )
  const large = Object.fromEntries(Array.from({ length: 24 }, (_, i) => ["field" + i, "文".repeat(128)]))
  for (let i = 0; i < 30; i++) {
    sink.add({
      event_id: crypto.randomUUID(),
      view_id: crypto.randomUUID(),
      at: Date.now(),
      event: "opened",
      resource: { type: "lesson", id: "7" },
      properties: i < 9 ? large : {},
    })
  }
  sink.flush()
  const requestCount = calls.length
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(calls.length, requestCount + 1)
  assert.equal(calls.pop(), calls[0])
  const events = calls.flatMap((body) => {
    assert.ok(Buffer.byteLength(body) <= maxBytes)
    const packet = JSON.parse(body) as Envelope
    assert.ok(validPacket(packet, Date.now()))
    return packet.events
  })
  assert.equal(new Set(events.map((e) => e.event_id)).size, 30)
  controller.abort()
})

test("a stalled signer stays anonymous, reports the reason and recovers on later events", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1700000000000 })
  const id = "user-9",
    device = crypto.randomUUID()
  const proof = { id, expires: Date.now() + 600000, signature: "s".repeat(86) }
  const calls: Envelope[] = []
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)))
    return Promise.resolve(new Response(null, { status: 202 }))
  })
  let attempts = 0
  const lookup = credentials(id, device, async () => {
    if (++attempts === 1) return new Promise<never>(() => {})
    if (attempts === 2) return { ...proof, id: "other" }
    if (attempts === 3) throw Error("not for telemetry")
    return proof
  })
  const sink = transport(
    "https://events.test/",
    { schema: 1, device_id: device },
    new AbortController().signal,
    lookup,
    () => sink.add({ event_id: crypto.randomUUID(), at: Date.now(), event: "view.progress" }),
  )
  const report = () => {
    sink.add({ event_id: crypto.randomUUID(), at: Date.now(), event: "product.opened" })
    sink.flush()
  }
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
  sink.add({ event_id: crypto.randomUUID(), at: Date.now(), event: "product.opened" })
  t.mock.timers.tick(1500)
  assert.equal(calls.length, 0)
  t.mock.timers.tick(3500)
  assert.deepEqual(
    calls[0].events.map((e) => e.event),
    ["product.opened", "view.progress"],
  )
  t.mock.timers.tick(5000)
  await settle()
  report()
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(30000)
    lookup()
    await settle()
    report()
  }
  assert.deepEqual(
    calls.map((c) => c.identity_status),
    ["sign_pending", "sign_timeout", "sign_mismatch", "sign_failed", undefined],
  )
  assert.ok(calls.slice(0, 4).every((c) => !c.actor_id && !c.proof))
  assert.deepEqual(calls.at(-1)?.proof, proof)
  assert.ok(calls.every((c) => validPacket(c, Date.now())))
})
