import Foundation

struct Configuration: Sendable {
  let endpoint: URL
  let diagnostics: Bool
  let test: Bool
  let language: String
  let environment: [String: MetricValue]
  let sign: IdentitySigner?
}

final class Runtime: @unchecked Sendable {
  static let queue = DispatchQueue(label: "com.panewslab.metrics", qos: .utility)
  let sender: Sender
  private var folder: URL?
  private var heartbeat: DispatchSourceTimer?
  private var renewal: DispatchWorkItem?
  private var signing: (id: UUID, task: Task<Void, Never>)?
  private let sign: IdentitySigner?
  private var outbox: Outbox?
  private var install: UUID?
  private var session: Session?
  #if canImport(MetricsCrashes)
    private var crashes: CrashMonitor?
  #endif

  init(_ configuration: Configuration) {
    sender = Sender(endpoint: configuration.endpoint)
    sign = configuration.sign
    Self.queue.async { [self] in
      do { try start(configuration) } catch { NSLog("Metrics could not open local storage") }
    }
  }

  private func start(_ configuration: Configuration) throws {
    let manager = FileManager.default
    let host = configuration.endpoint.host! + "-" + String(configuration.endpoint.port ?? 443)
    var dir = try manager.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    )
    .appendingPathComponent("metrics", isDirectory: true)
    .appendingPathComponent(host, isDirectory: true)
    .appendingPathComponent(configuration.endpoint.lastPathComponent, isDirectory: true)
    folder = dir
    try manager.createDirectory(at: dir, withIntermediateDirectories: true)
    #if os(iOS)
      var flags = URLResourceValues()
      flags.isExcludedFromBackup = true
      try dir.setResourceValues(flags)
    #endif
    let path = dir.appendingPathComponent("installation")
    let device: UUID
    if manager.fileExists(atPath: path.path) {
      device = try JSONDecoder().decode(UUID.self, from: Data(contentsOf: path))
    } else {
      device = UUID()
      try JSONEncoder().encode(device).write(to: path, options: .atomic)
    }
    install = device
    let box = try Outbox(folder: dir, queue: Self.queue, post: sender.post)
    outbox = box
    var dimensions = configuration.environment
    var remember: Session.Remember = { _ in }
    #if canImport(MetricsCrashes)
      if configuration.diagnostics {
        crashes = CrashMonitor.enable(folder: dir, installation: device, outbox: box)
        if let crashes { remember = { crashes.remember($0) } }
      }
      dimensions["diagnostics"] = .boolean(crashes != nil)
    #else
      dimensions["diagnostics"] = false
    #endif
    let headers = Headers(
      test: configuration.test ? true : nil, device_id: device, language: configuration.language,
      dimensions: dimensions)
    session = Session(
      headers: headers,
      emit: { headers, event in
        do { try box.append(headers, event) } catch { NSLog("Metrics could not save a packet") }
      }, remember: remember, renewable: sign != nil,
      scheduleRenewal: { [weak self] in self?.scheduleRenewal($0) })
    session?.snapshot(.now)
    box.flush()
  }

  func submit(_ action: @escaping @Sendable (Session, Instant) -> Void) {
    let time = Instant.now
    Self.queue.async { [self] in
      guard let session else { return }
      action(session, time)
    }
  }

  func deviceID(_ callback: @escaping @MainActor @Sendable (String) -> Void) {
    Self.queue.async { [self] in
      guard let install else { return }
      DispatchQueue.main.async { callback(install.uuidString) }
    }
  }

  private func scheduleRenewal(_ next: Renewal?) {
    renewal?.cancel()
    if next?.request != signing?.id {
      signing?.task.cancel()
      signing = nil
    }
    guard let next else {
      renewal = nil
      return
    }
    let timer = DispatchWorkItem { [weak self] in self?.session?.renew(.now) }
    renewal = timer
    Self.queue.asyncAfter(deadline: .now() + .milliseconds(Int(next.delay)), execute: timer)
    guard let request = next.request, signing == nil, let sign, let install else { return }
    let task = Task { @MainActor [weak self] in
      guard !Task.isCancelled else { return }
      let proof = try? await sign(install.uuidString)
      guard !Task.isCancelled else { return }
      self?.submit { $0.signed(request, proof: proof, time: $1) }
    }
    signing = (request, task)
  }

  func schedule() {
    heartbeat?.cancel()
    heartbeat = nil
    guard let session, session.visibleScreen else { return }
    let timer = DispatchSource.makeTimerSource(queue: Self.queue)
    var initial = true
    timer.schedule(
      deadline: .now() + .milliseconds(1500), repeating: .seconds(30), leeway: .milliseconds(300))
    timer.setEventHandler {
      session.progress(.now, reason: initial ? "initial" : "heartbeat")
      initial = false
    }
    heartbeat = timer
    timer.resume()
  }

  func flush() {
    Self.queue.async { [self] in outbox?.flush() }
  }

  func stop(forget: Bool) {
    Self.queue.async { [self] in
      heartbeat?.cancel()
      heartbeat = nil
      scheduleRenewal(nil)
      session = nil
      #if canImport(MetricsCrashes)
        crashes?.remember(nil)
      #endif
      outbox?.close()
      sender.cancel()
      install = nil
      if forget, let folder { try? FileManager.default.removeItem(at: folder) }
    }
  }
}
