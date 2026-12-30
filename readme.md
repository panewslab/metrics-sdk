# Metrics SDKs

Measure visits, screen time, product events and application failures across Web, iOS and Android. Use the same resource type and ID on each platform to follow one article, product or other object across clients.

Create one connection per app in Metrics. Use the same HTTPS endpoint in every build. Client sources require no server key.

On first start, set `test` to `true` for development. The default is production. Starting an existing client again leaves its environment unchanged unless you explicitly pass `test`. Check the matching environment in Metrics. You can also call `setTestMode(true)` or `setTestMode(false)` on a running client. A change starts a new session and keeps the installation ID. Queued events and crash reports keep their original environment. The switch applies to this client, so supply the setting again at startup.

## Web

### Show metrics in a list

Use the display address from your Metrics project and the field names configured for it. The browser reads only the IDs on the current page, in batches of up to 100. No application server or server token is needed.

```html
<div id="products">
  <div data-metrics-id="sku-42">
    <a data-metrics-value="opens" target="_blank">—</a>
    <span data-metrics-value="orders">—</span>
  </div>
</div>
```

```js
import { bindResourceValues } from "@panewslab/metrics-browser/resources"

const list = bindResourceValues(document.querySelector("#products"), {
  display: "https://metrics.example.org/api/display/store/products",
})
```

Public production values are read without cookies. Set `members: true` for a restricted display. Setting `test: true` uses the same display address and always requires developer or administrator access. Both restricted and test requests include the viewer's Metrics session and require a site that shares the same registrable domain and HTTPS scheme as Metrics. Only publish values that anyone may see. An origin list controls browser access and cannot keep published data private.

For lists with custom rendering, call `const read = createResourceReader({ display })` from the same module, then `const { rows } = await read(["sku-42"], signal)`. Supply up to 100 IDs. The abort signal is optional.

You may supply `load(ids, signal)` instead of `display` to use an existing data source. Return a promise for `{ rows: [{ id, href, values }] }`. Keep private reader tokens out of browser code.

A value of zero is displayed. Missing results show a dash. Valid HTTPS links open the resource overview. Use `data-metrics-link` on a separate anchor to keep its own text. The SDK watches added and recycled rows, batches up to 100 unique IDs per request and caches only the rendered page. The SDK cancels stale batches when rows leave the page. A batch times out after 10 seconds by default. Set `timeoutMs` to a whole number of milliseconds from 1 through 2,147,483,647. Other values, including Infinity, throw a RangeError. Use `format` to customize values and `onError` to report failures. Read `data-metrics-state` to distinguish `loading`, `ready`, `empty` and `error`. Call `list.refresh()` after a scope change and `list.disconnect()` when unmounting. This module does not collect analytics or use browser storage. A standalone [v1.21.0.resources.js](https://metrics.panewslab.com/sdk/v1.21.0.resources.js) exposes `MetricsResources.bindResourceValues`.

### Members-only resource lists

Requires a Metrics deployment with list queries (0.120.1+) and an administrator-authorized display on the same site. The browser sends the viewer's Metrics session. The list interval selects resources by their business timestamp, such as release date. Values cover each selected resource's lifetime.

```ts
import { readResourceRanking, readResourceGroups } from "@panewslab/metrics-browser/resources"

const member = { display }
const selection = { metric: "sales", from, to, filters: { category: ["books"] }, limit: 20 }
const top = await readResourceRanking(member, selection, signal)
const groups = await readResourceGroups(member, { ...selection, group: "brand" }, signal)
```

Use epoch milliseconds for `from` (inclusive) and `to` (exclusive). A ranking omits missing values and includes recorded zeros. Groups exclude resources without the selected field and return `null` for incomplete totals. `through` indicates list freshness. To page groups, pass `offset` and the first page's `revision`. HTTP 409 means the list is still syncing or has changed. Load the first page again after sync.

### Public rankings

Use the public link from a resource subscription. The response contains up to 100 ordered IDs and millisecond timestamps. Fetch the currently visible records in one batch from your own content API and render them in this order. Skip unavailable records.

```js
import { readRanking } from "@panewslab/metrics-browser/resources"

const { ids, from, to, asOf } = await readRanking(rankingUrl, signal)
```

A paused or withdrawn ranking returns HTTP 404 once its cache expires (up to 30 seconds). Handle a failed read separately from an empty ranking.

### Standalone actions

Use `recordEvent` after an action succeeds when you do not want page tracking, device storage or a visit. Pass the current consent and environment with every call. The return value indicates whether the SDK dispatched the event. Like other Web events, these are client observations and should not authorize business operations.

```js
import { recordEvent } from "@panewslab/metrics-browser"

recordEvent({ endpoint, test: true, consent }, "lesson.approved", {
  resource: { type: "course", id: "42" },
  refs: { lesson: { type: "lesson", id: "7" } },
})
```

### Collect events

A direct or external visit starts its own session. A same-origin link tracked by the SDK can continue the visit in another tab. Linked tabs share the 30-minute inactivity deadline. Opening events include `session_entry` (`new`, `linked` or `continued`) and the current link’s campaign tags, including `open_content`. On a new document, `device_state` reports whether the browser reused an installation ID, created one or had no available storage. A newly created ID does not prove that the visitor is new.

```sh
npm install https://metrics.panewslab.com/sdk/v1.21.0.tgz
```

```js
import { start } from "@panewslab/metrics-browser"

const metrics = start({
  endpoint: "https://metrics.example.org/api/collect/00000000-0000-4000-8000-000000000001",
  test: true,
  appVersion: "2.4.1",
  errors: true,
  userId: () => window.currentUser?.id ?? null,
})
```

For a plain script, load [v1.21.0.js](https://metrics.panewslab.com/sdk/v1.21.0.js) with `defer` and call `window.MetricsV1.start`. The SDK starts the initial page automatically. Call `metrics?.navigate()` once after each client-side navigation has rendered.

```html
<main data-metrics-page="42" data-metrics-type="product" data-metrics-title="Daypack">
  <a
    href="/products/73"
    data-metrics-item="73"
    data-metrics-item-type="product"
    data-metrics-title="Trail shoes"
    data-metrics-target="73"
    data-metrics-type="product"
    data-metrics-entry="related"
    data-metrics-position="1"
    >Trail shoes</a
  >
</main>
```

Default page IDs use the origin and path. Query strings and fragments are excluded from resource links. Return `undefined` from `resolve` to skip private routes. Use `pageTitle` or `data-metrics-title` only for public names. [Web options](web/index.d.ts) include custom resource resolution and signed identity.

### Core Web Vitals

To measure page loading, interaction latency and visual stability, install [web-vitals](https://github.com/GoogleChrome/web-vitals) and pass its observers when starting the client. The default bundle has no dependency on it.

```js
import { onCLS, onFCP, onINP, onLCP } from "web-vitals"
import { start } from "@panewslab/metrics-browser"

const metrics = start({ endpoint, webVitals: { onCLS, onFCP, onINP, onLCP } })
```

Each document load or back/forward cache restore gets one opening. Add `onFCP` to measure first contentful paint alongside the three Core Web Vitals. Ready paint measurements (`fcp_ms`, `lcp_ms`) travel with existing progress batches. The SDK sends the latest interaction latency (`inp_ms`) and layout shift (`cls`) when the document becomes hidden. No element text, selectors, entry URLs or performance entries are sent.

Treat `web.vitals` as a snapshot, keeping only the highest `vital_revision` for that opening. Missing values are unknown. For example, a visit without an eligible interaction has no INP.

Client-side route changes keep the original document as the measurement owner. Entering an excluded route, switching accounts or environments, or stopping the client ends reporting for that opening. Restarting the same endpoint in the same document cannot assign the cumulative values to a new visitor. Each endpoint can claim a fresh opening after a full load or a back/forward cache restore.

## iOS

Download the [Swift package](https://metrics.panewslab.com/sdk/swift/panewslab/metrics/1.21.0.zip), extract it and use **Add Local** in Xcode to link `Metrics`. The package requires iOS 13+ and Swift 5.9+. Some SwiftPM versions cannot resolve Git URLs with 64-character commit IDs.

For a versioned dependency in another Swift package, configure the registry in your package directory.

```sh
swift package-registry set --scope panewslab https://metrics.panewslab.com/sdk/swift
```

```swift
// In Package.swift, add to dependencies
.package(id: "panewslab.metrics", exact: "1.21.0")
// In your target's dependencies
.product(name: "Metrics", package: "panewslab.metrics")
```

```swift
import Foundation
import Metrics

// Start once on the main actor.
let metrics = Metrics.start(
    endpoint: URL(string: "https://metrics.example.org/api/collect/00000000-0000-4000-8000-000000000002")!,
    diagnostics: true,
    test: true
)

// When the screen appears
metrics.screen("42", label: "Daypack", type: "product")

// In the save success callback only
metrics.track("product.saved", resource: MetricsResource(type: "product", id: "42"))
```

The iOS target links [PLCrashReporter](https://github.com/microsoft/plcrashreporter). It starts crash monitoring only when diagnostics are enabled. A debugger or another crash reporter may intercept the fault. Test crash recovery on an isolated build without an attached debugger.

When upgrading to 1.14.0, iOS retries reports already queued for upload. It cannot recover a pending native crash from the previous reporter directory. To send that report, launch the previous build once before upgrading.

## Android

Add the repository to `dependencyResolutionManagement.repositories` in `settings.gradle.kts`. Keep Maven Central enabled for the Kotlin standard library.

```kotlin
maven {
    url = uri("https://metrics.panewslab.com/sdk/maven")
    content { includeModule("com.panewslab", "metrics-android") }
}
```

Add `implementation("com.panewslab:metrics-android:1.21.0")` to the app's dependencies. Requires Android API 23+.

```kotlin
import com.panewslab.metrics.Metrics
import com.panewslab.metrics.Resource

// In Application.onCreate in the main app process
val metrics = Metrics.start(
    application = this,
    endpoint = "https://metrics.example.org/api/collect/00000000-0000-4000-8000-000000000003",
    diagnostics = true,
    // userId = { currentAccountId() },
    test = true
)

// On screen entry
metrics.screen("42", label = "Daypack", type = "product")

// In the save success callback only
metrics.track("product.saved", resource = Resource("product", "42"))
```

Omit `userId` for anonymous tracking. Kotlin also accepts a trailing lambda, for example `Metrics.start(application, endpoint, test = true) { currentAccountId() }`. Crash capture chains to the previous uncaught exception handler. Android 11+ can also report system-recorded fatal ANRs and native crashes. Android 12+ can provide native stack frames. Trace availability depends on the OS.

## Signed accounts on mobile

Set `userID` (iOS) or `userId` (Android) to a synchronous getter for the current business ID. Return `nil` or `null` for a guest. Call `metrics.identify()` after login, logout and account switches. The getter also runs on foreground entry.

For a source with signature verification, supply `sign` when starting the client. Your API authenticates the session and signs for the requested installation and configured source. Keep the signing key on your server. These examples use an app-specific `api` that returns an `IdentityProof` containing `id`, `expires` (Unix milliseconds, at most 15 minutes ahead) and `signature`.

```swift
let metrics = Metrics.start(
    endpoint: endpoint,
    sign: { device in try await api.metricsProof(deviceID: device) },
    userID: { account.currentID }
)
```

```kotlin
val metrics = Metrics.start(
    application, endpoint,
    sign = { device, complete -> api.metricsProof(device, complete) },
    userId = { account.currentId }
)
```

Start the request without blocking the main thread. On Android, your signer must call `complete(proof)` on success or `complete(null)` on failure. In the foreground, the SDK refreshes one minute before expiry or halfway through the remaining lifetime for proofs with less than two minutes left. Refresh requests are at least one second apart. A request times out after 10 seconds. The SDK retries failures after 30 seconds. A valid proof remains in use during renewal. Events without a valid proof stay anonymous and carry a status for diagnosis. Switching accounts invalidates pending requests. Offline packets keep their original identity, so a proof that has expired by delivery cannot credit a logged-in user.

## Sessions and failures

- Call `screen` on a new mobile screen. The next screen closes the previous one. Use `endScreen()` when leaving for an untracked surface. Background time is excluded. A cold launch, 30 minutes in the background, logout or an account switch starts a new foreground session.
- Call `captureException` with an optional stable code to report a handled error. Automatic reporting is opt-in. The SDK sends structured locations without exception messages. Preserve your build's source maps, dSYM files and R8 mappings for debugging.
- Native crashes are recovered on the next launch. The original session, screen and build travel with the report. Mobile queues retry with the same event IDs. Regular events expire after one day and diagnostic packets after 30 days.
- Start collection according to your app's privacy settings. Avoid personal data in labels and properties. To clear the installation and pending events, use `stop(true)` on Web and Android or `stop(forget: true)` on iOS.

## Development

Run `npm ci` and `npm run check` on Node 24.11+. Run `swift test` for the Swift core, and `gradle -p android test lintRelease` with JDK 17+, Gradle 9.9.4, Android SDK 35 and Build Tools 36.0.0. Use `npm run release` to build all packages and SHA-256 checksums under `dist/`.

Run `npm version patch --no-git-tag-version` (or `minor` / `major`) to update the three clients together. Commit the version change in a pull request. After merge, GitHub Actions tests the actual Swift archive on iOS, verifies the packages and publishes the new version to [Releases](https://github.com/panewslab/metrics-sdk/releases). Existing versions are never overwritten.
