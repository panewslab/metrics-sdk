import Foundation

struct Instant: Sendable {
  let at: Int64
  let elapsed: Int64
  static var now: Self {
    Self(
      at: Int64(Date().timeIntervalSince1970 * 1000),
      elapsed: Int64(ProcessInfo.processInfo.systemUptime * 1000))
  }
}

struct Screen: Sendable {
  let resource: MetricsResource
  let refs: [String: MetricsResource]?
}

func references(_ refs: [String: MetricsResource]) -> [String: MetricsResource]? {
  guard !refs.isEmpty, refs.count <= 12 else { return nil }
  return refs.filter { $0.key.validName && $0.value.valid }.mapValues(\.reference)
}

final class Session {
  typealias Emit = (Headers, Event) -> Void
  typealias Remember = (Snapshot) -> Void

  private var headers: Headers
  private let renewable: Bool
  private let scheduleRenewal: (Renewal?) -> Void
  private var account: Account?
  private var bound = false
  private let emit: Emit
  private let remember: Remember
  private var view: UUID?
  private var screen: Screen?
  private var visible: Int64 = 0
  private var start: Int64 = 0
  private var hidden: Int64?
  private var active = false
  private var opened = false
  var visibleScreen: Bool { active && view != nil }

  init(
    headers: Headers, emit: @escaping Emit, remember: @escaping Remember,
    renewable: Bool = false, scheduleRenewal: @escaping (Renewal?) -> Void = { _ in }
  ) {
    self.renewable = renewable
    self.scheduleRenewal = scheduleRenewal
    self.headers = headers
    self.emit = emit
    self.remember = remember
  }

  func snapshot(_ time: Instant) {
    remember(Snapshot(headers: headers, view: view, resource: screen?.resource, captured: time.at))
  }

  func foreground(_ time: Instant, source: String = "direct") {
    guard !active else { return }
    // Uptime stops during sleep. A locked phone may sleep through the timeout.
    let fresh = headers.session_id == nil || hidden.map { time.at - $0 >= 1_800_000 } == true
    active = true
    hidden = nil
    if account != nil { renew(time, notify: false) }
    if fresh {
      begin(time, source: source)
    } else if view == nil {
      open(time)
    } else {
      start = time.elapsed
    }
  }

  private func begin(_ time: Instant, source: String, resume: Bool = false) {
    headers.session_id = UUID()
    headers.source = source.validID ? source : "direct"
    opened = false
    view = nil
    snapshot(time)
    emit(headers, Event(event: "app.started", at: time.at))
    open(time, resume: resume)
  }

  func setTestMode(_ enabled: Bool, time: Instant) {
    guard (headers.test == true) != enabled else { return }
    progress(time, reason: "environment", terminal: true)
    headers.test = enabled ? true : nil
    headers.session_id = nil
    view = nil
    if active { begin(time, source: "direct") } else { snapshot(time) }
  }

  func identify(_ id: String?, proof: IdentityProof?, time: Instant) {
    let next = id?.validID == true ? id : nil
    let changed = account?.id != next
    guard changed || proof != nil else { return }
    let switching = changed && account != nil
    if switching {
      progress(time, reason: next == nil ? "logout" : "switch", terminal: true)
      headers.session_id = nil
      view = nil
    }
    if changed {
      account = next.map { Account($0, renewable: renewable) }
      bound = false
    }
    if let proof { account?.accept(proof, now: time.at) }
    renew(time, notify: !switching)
    if switching && active { begin(time, source: "resume", resume: true) }
  }

  func signed(_ request: UUID, proof: IdentityProof?, time: Instant) {
    if account?.accept(proof, now: time.at, request: request) == true { renew(time) }
  }

  func renew(_ time: Instant, notify: Bool = true) {
    scheduleRenewal(active ? account?.advance(time.at) : nil)
    headers.proof = account?.proof
    headers.identity_status = account?.issue
    headers.actor_id = headers.proof == nil && headers.identity_status == nil ? account?.id : nil
    snapshot(time)
    guard !bound, let account, account.issue == nil else { return }
    bound = true
    if active && notify {
      emit(
        headers,
        Event(event: "identity.bound", at: time.at, view_id: view, resource: screen?.resource))
    }
  }

  func show(_ next: Screen?, time: Instant) {
    if let next, !next.resource.valid || next.resource.type.count > 57 { return }
    progress(time, reason: "navigate", terminal: true)
    view = nil
    screen = next
    if active && next != nil { open(time) } else { snapshot(time) }
  }

  private func open(_ time: Instant, resume: Bool = false) {
    guard let screen else { return }
    view = UUID()
    start = time.elapsed
    visible = 0
    snapshot(time)
    let properties: [String: MetricValue] = [
      "initial_visibility": "visible",
      "open_source": .string(opened ? "internal" : headers.source),
    ]
    let name = resume ? "view.resumed" : screen.resource.type + ".opened"
    emit(
      headers,
      Event(
        event: name, at: time.at, view_id: view, resource: screen.resource, properties: properties,
        refs: screen.refs))
    opened = true
  }

  func background(_ time: Instant) {
    guard active else { return }
    progress(time, reason: "hidden")
    hidden = time.at
    active = false
    account?.pause()
    scheduleRenewal(nil)
  }

  func progress(_ time: Instant, reason: String, terminal: Bool = false) {
    guard visibleScreen else { return }
    visible += max(time.elapsed - start, 0)
    start = time.elapsed
    let properties: [String: MetricValue] = [
      "visible_ms": .number(Double(visible)),
      "reason": .string(reason),
      "terminal": .boolean(terminal),
    ]
    emit(
      headers,
      Event(
        event: "view.progress", at: time.at, view_id: view, resource: screen?.resource,
        properties: properties))
  }

  func track(
    _ name: String, properties: [String: MetricValue], resource: MetricsResource?,
    refs: [String: MetricsResource], time: Instant
  ) {
    guard name.validName, !name.hasPrefix("diagnostic."), name != "app.started",
      resource?.valid != false,
      properties.count <= 24, properties.allSatisfy({ $0.key.validName && $0.value.valid })
    else { return }
    emit(
      headers,
      Event(
        event: name, at: time.at, view_id: view, resource: resource ?? screen?.resource,
        properties: properties, refs: references(refs)))
  }

  func capture(_ diagnostic: Diagnostic, time: Instant) {
    emit(
      headers,
      Event(
        event: "diagnostic.error", at: time.at, view_id: view, resource: screen?.resource,
        diagnostic: diagnostic))
  }
}
