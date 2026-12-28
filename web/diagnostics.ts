import {
  exceptionName,
  frameFile,
  frameSymbol,
  namePattern,
  type Diagnostic,
  type Frame,
} from "./protocol.ts"

export function scriptFile(url: string): Frame | undefined {
  let src: URL
  try {
    src = new URL(url)
  } catch {
    return
  }
  if (src.protocol !== "https:" && src.protocol !== "http:") return
  // Some CDNs append a content hash after the filename. Keep only the executable name.
  const base = src.pathname
    .replace(/\/v?[0-9a-f]{8,128}\/?$/i, "")
    .split("/")
    .pop()!
  if (frameFile.test(base) && /\.(?:[cm]?js|css|tsx?|jsx|vue|wasm)$/i.test(base))
    return { file: base, ...(globalThis.location && src.origin !== location.origin && { external: true }) }
}

// Keep executable locations. Never serialize the exception, its message,
// source text, a page URL or a rejected value.
export function parseStack(stack: string) {
  const frames: Frame[] = []
  for (const raw of stack.slice(0, 16384).split("\n", 48)) {
    const line = raw.trim()
    const match =
      /^(?:at (?:async )?(?:(.*?) \()?|([^@]*)@)(https?:\/\/[^\s]+?):(\d{1,9}):(\d{1,9})\)?$/.exec(line)
    if (!match) continue
    const file = scriptFile(match[3])
    const symbol = match[1]?.split(" [as ")[0] || match[2]
    if (!file || !Number(match[4])) continue
    frames.push({
      ...file,
      ...(symbol && frameSymbol.test(symbol) && { symbol }),
      line: Number(match[4]),
      column: Number(match[5]),
    })
    if (frames.length === 20) break
  }
  return frames
}

export function exception(
  error: unknown,
  mechanism: "handled" | "script" | "promise",
  code?: string,
): Diagnostic {
  const ex = error instanceof Error ? error : undefined
  return {
    mechanism,
    name:
      ex && typeof ex.name === "string" && exceptionName.test(ex.name) && /(?:Error|Exception)$/.test(ex.name)
        ? ex.name
        : "Error",
    code: code && namePattern.test(code) ? code : undefined,
    frames: typeof ex?.stack === "string" ? parseStack(ex.stack) : [],
  }
}
function browserError(e: Event): Diagnostic | undefined {
  if (e instanceof ErrorEvent) {
    const d = exception(e.error, "script")
    if (!d.frames.length) {
      const file = scriptFile(e.filename)
      if (file) d.frames.push({ ...file, line: e.lineno || undefined, column: e.colno || undefined })
      if (!file && !e.error) d.name = "ScriptError"
    }
    return d
  }
  const el = e.target
  const url =
    el instanceof HTMLScriptElement
      ? el.src
      : el instanceof HTMLLinkElement && (el.rel === "stylesheet" || el.rel === "modulepreload")
        ? el.href
        : undefined
  if (!url) return
  const file = scriptFile(url)
  const alias = el instanceof HTMLElement && el.dataset.metricsAsset
  return {
    mechanism: "resource",
    code: alias && namePattern.test(alias) ? alias : undefined,
    name:
      el instanceof HTMLLinkElement && el.rel === "stylesheet" ? "StylesheetLoadError" : "ScriptLoadError",
    frames: file ? [file] : [],
  }
}

export function diagnostics(
  signal: AbortSignal,
  automatic: boolean,
  send: (d: Diagnostic, at: number) => void,
) {
  const pending = new Map<string, { d: Diagnostic; at: number }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (!signal.aborted) for (const { d, at } of pending.values()) send(d, at)
    pending.clear()
  }
  function capture(d: Diagnostic) {
    const key = JSON.stringify(d)
    const prior = pending.get(key)
    if (prior) {
      prior.d.occurrences = (prior.d.occurrences ?? 1) + 1
      if (prior.d.occurrences === 10000) flush()
      return
    }
    pending.set(key, { d, at: Date.now() })
    if (document.hidden || pending.size === 16) flush()
    else timer ??= setTimeout(flush, 1500)
  }
  if (automatic) {
    window.addEventListener(
      "error",
      (e) => {
        const d = browserError(e)
        if (d) capture(d)
      },
      { signal, capture: true },
    )
    window.addEventListener("unhandledrejection", (e) => capture(exception(e.reason, "promise")), { signal })
  }
  signal.addEventListener("abort", flush, { once: true })
  return { flush, capture }
}
