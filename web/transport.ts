import {
  maxBytes,
  validPacket,
  validProof,
  type IdentityProof,
  type Envelope,
  type InputEvent,
} from "./protocol.ts"

import type { Sign } from "./index.d.ts"
// undefined is a pending lookup. null is a known anonymous visitor.
type Credentials = () => Pick<Envelope, "actor_id" | "proof" | "identity_status"> | null | undefined

// The callback only receives the installation ID. Session cookies stay at the hosting site.
export function credentials(
  user: string | null | undefined | { identity_status: "account_invalid" | "account_failed" },
  device: string | undefined,
  sign?: Sign,
  signed?: () => void,
): Credentials {
  if (typeof user !== "string") return () => user
  if (!sign) return () => ({ actor_id: user })
  if (!device) return () => ({ identity_status: "sign_device" })
  let proof: IdentityProof | undefined
  let issue: NonNullable<Envelope["identity_status"]> = "sign_pending"
  let retryAt = 0
  const request = async () => {
    retryAt = Infinity
    issue = "sign_pending"
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 10_000)
    })
    try {
      const value = await Promise.race([sign(device), deadline])
      if (value === "timeout") issue = "sign_timeout"
      else if (
        !value ||
        !validProof(value) ||
        value.expires <= Date.now() ||
        value.expires > Date.now() + 900_000
      )
        issue = "sign_failed"
      else if (value.id !== user) issue = "sign_mismatch"
      else {
        const initial = !proof
        proof = value
        if (initial) signed?.()
      }
    } catch {
      issue = "sign_failed"
    } finally {
      clearTimeout(timer)
      retryAt = Math.max(Date.now() + 30_000, (proof?.expires ?? 0) - 60_000)
    }
  }
  const current = () => {
    const now = Date.now()
    if (now >= retryAt) void request()
    return proof && proof.expires > now ? { proof } : { identity_status: issue }
  }
  current()
  return current
}

export function transport(
  endpoint: string,
  identity: Omit<Envelope, "events">,
  signal: AbortSignal,
  account?: (initial: boolean) => ReturnType<Credentials>,
  beforeFirstBatch?: () => void,
) {
  const encoder = new TextEncoder()
  const prefix = JSON.stringify(identity).slice(0, -1)
  const overhead = encoder.encode(prefix).length + 13 + (account ? 720 : 0)
  const events: string[] = []
  let bytes = overhead
  let dispatched = false
  let timer: ReturnType<typeof setTimeout> | undefined

  async function send(body: string, attempt = 0) {
    if (signal.aborted) return
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      keepalive: true,
      signal,
      body,
    }).catch(() => undefined)
    if (signal.aborted || attempt >= 2 || (response && response.status !== 429 && response.status < 500))
      return
    const retry = Number(response?.headers.get("Retry-After"))
    const delay = retry > 0 ? Math.min(retry, 60) * 1000 : 1000 * 2 ** attempt + Math.random() * 300
    setTimeout(() => void send(body, attempt + 1), delay)
  }

  function flush(scheduled = false) {
    clearTimeout(timer)
    timer = undefined
    if (!events.length) return
    const actor = account?.(!dispatched)
    // Only the scheduled send can wait. Navigation, visibility changes
    // and capacity limits always flush immediately with the current identity.
    if (scheduled && account && (actor === undefined || actor?.identity_status === "sign_pending")) {
      timer = setTimeout(flush, 3500)
      return
    }
    const identityFields = account && actor === undefined ? { identity_status: "account_pending" } : actor
    const body =
      prefix +
      (identityFields ? "," + JSON.stringify(identityFields).slice(1, -1) : "") +
      ',"events":[' +
      events.join(",") +
      "]}"
    events.length = 0
    bytes = overhead
    dispatched = true
    void send(body)
  }

  return {
    get dispatched() {
      return dispatched
    },
    diagnose(event: InputEvent) {
      const packet = { ...identity, ...account?.(false), events: [event] }
      if (validPacket(packet, Date.now())) void send(JSON.stringify(packet))
    },
    add(event: InputEvent) {
      if (signal.aborted || !validPacket({ ...identity, events: [event] }, Date.now())) return
      const json = JSON.stringify(event)
      const size = encoder.encode(json).length
      if (size + overhead > maxBytes) return
      if (bytes + size + 1 > maxBytes) flush()
      bytes += size + (events.length ? 1 : 0)
      events.push(json)
      if (events.length === 20) flush()
      else
        timer ??= setTimeout(() => {
          if (!dispatched && !signal.aborted) beforeFirstBatch?.()
          flush(true)
        }, 1500)
    },
    flush,
  }
}
