import type { Dimensions, Resource, IdentityProof } from "./protocol.js"
export type { Dimensions, Resource, IdentityProof } from "./protocol.js"
export type Sign = (device: string) => Promise<IdentityProof | null>
export type Item = {
  resource: Resource
  /** Public display name of this item. Excluded from relationship keys. */
  label?: string
  refs?: Record<string, Resource>
  properties?: Dimensions
}
type UserId = string | number | undefined | null
/** Return undefined while the account is loading, null after logout. */
export type Binding = UserId | (() => UserId)
type ObserveVital = (
  report: (metric: { value: number }) => void,
  options?: { reportAllChanges: boolean },
) => void
/** Pass the corresponding observer functions from the web-vitals package. */
export type WebVitals = {
  onFCP?: ObserveVital
  onLCP: ObserveVital
  onINP: ObserveVital
  onCLS: ObserveVital
}
export type Options = {
  endpoint: string
  /** Return undefined to skip a private route. */
  resolve?: (url: URL, current: boolean) => Resource | undefined
  /** Return a public page name. Avoid personal data and search terms. */
  pageTitle?: (resource: Resource) => string | undefined
  item?: (element: HTMLElement) => Item | undefined
  /** Send to the test environment of this endpoint. Defaults to production. */
  test?: boolean
  userId?: Binding
  sign?: Sign
  consent?: boolean
  language?: () => string
  /** Public application version or build ID. */
  appVersion?: string
  /** Capture uncaught JS errors, unhandled rejections and script or stylesheet load failures. */
  errors?: boolean
  /** Record Core Web Vitals for document loads and back/forward cache restores. */
  webVitals?: WebVitals
}
export type Client = {
  /** Start a fresh visit when changing environments. */
  setTestMode(enabled: boolean): void
  navigate(): void
  click(href: string, newTab: boolean, item?: Item): string
  track(event: string, properties?: Dimensions, item?: Item): void
  /** Report a handled error. Use a stable public code, never a message or customer data. */
  captureException(error: unknown, code?: string): void
  identify(...args: [] | [Binding]): void
  flush(): void
  stop(forget?: boolean): void
}
export type EventOptions = Pick<Options, "endpoint" | "test" | "consent">
/** Dispatch a single action without creating a visit. True means dispatched, not acknowledged. */
export declare function recordEvent(options: EventOptions, event: string, item?: Item): boolean
export declare function start(options: Options): Client | undefined
