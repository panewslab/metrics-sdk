export type Dimensions = Record<string, string | number | boolean>
export type Resource = { type: string; id: string }
export type IdentityProof = { id: string; expires: number; signature: string }

export const DAY = 86_400_000
export const maxBytes = 48 * 1024

export const diagnosticKinds = {
  script: "diagnostic.error",
  promise: "diagnostic.error",
  resource: "diagnostic.error",
  handled: "diagnostic.error",
  uncaught: "diagnostic.crash",
  native: "diagnostic.crash",
  anr: "diagnostic.hang",
  hang: "diagnostic.hang",
} as const
export type Mechanism = keyof typeof diagnosticKinds
export type Category = (typeof diagnosticKinds)[Mechanism]
const categories = new Set<string>(Object.values(diagnosticKinds))
export type Frame = {
  file?: string
  external?: boolean
  symbol?: string
  line?: number
  column?: number
  image?: string
  offset?: number
}
export type Diagnostic = {
  mechanism: Mechanism
  name: string
  code?: string
  occurrences?: number
  frames: Frame[]
}
export const exceptionName = /^[a-zA-Z_$][a-zA-Z0-9_.$:-]{0,127}$/
export const frameFile = /^[a-zA-Z0-9_$-][a-zA-Z0-9_.$+-]{0,127}$/
export const frameSymbol = /^[a-zA-Z0-9_$~<>][a-zA-Z0-9_$+~<>.:-]{0,159}$/

const clientIssues = [
  "account_pending",
  "account_failed",
  "account_invalid",
  "sign_pending",
  "sign_timeout",
  "sign_failed",
  "sign_mismatch",
  "sign_device",
] as const
export type IdentityIssue = (typeof clientIssues)[number]

export type InputEvent = {
  event_id: string
  event: string
  at: number
  view_id?: string
  resource?: Resource & { label?: string; path?: string }
  refs?: Record<string, Resource>
  properties?: Dimensions
  diagnostic?: Diagnostic
}
export type Envelope = {
  schema: 1
  test?: boolean
  session_id?: string
  device_id?: string
  actor_id?: string
  proof?: IdentityProof
  identity_status?: IdentityIssue
  source?: string
  client?: string
  language?: string
  dimensions?: Dimensions
  events: InputEvent[]
}
export const uuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/
export const namePattern = /^[a-zA-Z][a-zA-Z0-9_.\x2d]{0,63}$/
export const resourcePattern = /^[\p{Letter}\p{Number}_.:-]{1,128}$/u
export const scalar = /^[^\\/?#&@=\u0000-\u001f\u007f]{1,128}$/u
export const match = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v)
export const between = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max
export const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
function known(o: unknown, keys: string[]) {
  return record(o) && Object.keys(o).every((k) => keys.includes(k))
}
function validDimensions(d: Dimensions) {
  return (
    record(d) &&
    Object.keys(d).length <= 24 &&
    Object.entries(d).every(
      ([k, v]) =>
        namePattern.test(k) &&
        (typeof v === "boolean" ||
          match(v, scalar) ||
          (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e12)),
    )
  )
}
export const publicPath = /^\/(?!\/)(?:[\p{Letter}\p{Number}_.~\/-]){0,512}$/u
function validResource(value: Resource, primary = false) {
  if (!known(value, primary ? ["type", "id", "label", "path"] : ["type", "id"])) return false
  const { label, path } = value as NonNullable<InputEvent["resource"]>
  return (
    match(value.type, namePattern) &&
    match(value.id, resourcePattern) &&
    (label === undefined || match(label, /^[^\u0000-\u001f\u007f]{1,256}$/u)) &&
    (path === undefined || match(path, publicPath))
  )
}
export function validProof(p: IdentityProof) {
  return (
    known(p, ["id", "expires", "signature"]) &&
    match(p.id, resourcePattern) &&
    between(p.expires, 1, Number.MAX_SAFE_INTEGER) &&
    match(p.signature, /^[a-zA-Z0-9_-]{86}$/)
  )
}
function validFrame(frame: Frame) {
  return (
    known(frame, ["file", "external", "symbol", "line", "column", "image", "offset"]) &&
    (frame.external === undefined || (frame.file !== undefined && typeof frame.external === "boolean")) &&
    (frame.file !== undefined || frame.symbol !== undefined || frame.image !== undefined) &&
    (frame.file === undefined || match(frame.file, frameFile)) &&
    (frame.symbol === undefined || match(frame.symbol, frameSymbol)) &&
    (frame.line === undefined || between(frame.line, 1, 2147483647)) &&
    (frame.column === undefined || between(frame.column, 0, 2147483647)) &&
    (frame.image === undefined || match(frame.image, /^[a-fA-F0-9]{16,64}$/)) &&
    (frame.offset === undefined ||
      (frame.image !== undefined && between(frame.offset, 0, Number.MAX_SAFE_INTEGER)))
  )
}
function validDiagnostic(e: InputEvent) {
  const d = e.diagnostic
  if (d === undefined) return !categories.has(e.event)
  return (
    known(d, ["mechanism", "name", "code", "frames", "occurrences"]) &&
    (d.occurrences === undefined || (e.event === "diagnostic.error" && between(d.occurrences, 1, 10000))) &&
    typeof d.mechanism === "string" &&
    Object.hasOwn(diagnosticKinds, d.mechanism) &&
    e.event === diagnosticKinds[d.mechanism] &&
    match(d.name, exceptionName) &&
    (d.code === undefined || match(d.code, namePattern)) &&
    Array.isArray(d.frames) &&
    d.frames.length <= 32 &&
    d.frames.every(validFrame)
  )
}
export function validPacket(raw: unknown, now: number): raw is Envelope {
  const b = raw as Envelope
  return (
    known(b, [
      "schema",
      "test",
      "session_id",
      "device_id",
      "actor_id",
      "proof",
      "identity_status",
      "source",
      "client",
      "language",
      "events",
      "dimensions",
    ]) &&
    b.schema === 1 &&
    (b.test === undefined || typeof b.test === "boolean") &&
    (b.session_id === undefined || match(b.session_id, uuid)) &&
    (b.device_id === undefined || match(b.device_id, uuid)) &&
    (b.proof === undefined || (!!b.device_id && !b.actor_id && validProof(b.proof))) &&
    (b.identity_status === undefined ||
      (!b.actor_id &&
        !b.proof &&
        typeof b.identity_status === "string" &&
        clientIssues.includes(b.identity_status))) &&
    (b.actor_id === undefined || match(b.actor_id, resourcePattern)) &&
    (b.source === undefined || match(b.source, resourcePattern)) &&
    (b.client === undefined || match(b.client, resourcePattern)) &&
    (b.language === undefined || match(b.language, /^[a-zA-Z0-9-]{2,24}$/)) &&
    (b.dimensions === undefined || validDimensions(b.dimensions)) &&
    Array.isArray(b.events) &&
    between(b.events.length, 1, 20) &&
    b.events.every(
      (e: InputEvent) =>
        known(e, ["event_id", "event", "at", "view_id", "resource", "refs", "properties", "diagnostic"]) &&
        match(e.event_id, uuid) &&
        match(e.event, namePattern) &&
        validDiagnostic(e) &&
        (e.diagnostic === undefined || b.events.length === 1) &&
        between(e.at, now - (e.diagnostic ? 30 : 1) * DAY, now + 300000) &&
        (e.view_id === undefined || match(e.view_id, uuid)) &&
        (e.resource === undefined || validResource(e.resource, true)) &&
        (e.refs === undefined ||
          (record(e.refs) &&
            Object.keys(e.refs).length <= 12 &&
            Object.entries(e.refs).every(([name, ref]) => namePattern.test(name) && validResource(ref)))) &&
        (e.properties === undefined || validDimensions(e.properties)),
    )
  )
}
