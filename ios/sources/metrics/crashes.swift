import Foundation

#if canImport(MetricsCrashes)
  import MetricsCrashes
#endif

struct PendingIncident: Decodable {
  let name: String
  let context: Data
  let at: Int64
  let frames: [Frame]

  func recover(installation: UUID, outbox: Outbox) throws {
    let snapshot = try JSONDecoder().decode(Snapshot.self, from: context)
    guard snapshot.headers.device_id == installation else { return }
    let locations = frames.compactMap { frame -> Frame? in
      guard let image = frame.image, image.matches("[a-fA-F0-9]{32}"), let offset = frame.offset,
        offset <= 9_007_199_254_740_991
      else { return nil }
      let file =
        frame.file?.matches("[a-zA-Z0-9_$-][a-zA-Z0-9_.$+-]{0,127}") == true ? frame.file : nil
      return Frame(file: file, image: image, offset: offset)
    }
    let diagnostic = Diagnostic(mechanism: "native", name: name, frames: locations)
    try outbox.append(snapshot.headers, snapshot.crash(at: at, diagnostic: diagnostic))
  }
}

#if canImport(MetricsCrashes)
  // PLCrashReporter can only be enabled once per process.
  final class CrashMonitor {
    private static var installed: CrashMonitor?
    private let directory: URL
    private let monitor: PNMCrashMonitor

    private init(folder: URL) {
      directory = folder
      // Keep pending native reports out of reach of readers that drop the environment.
      monitor = PNMCrashMonitor(
        directory: folder.appendingPathComponent("crashes", isDirectory: true).path)
    }

    static func enable(folder: URL, installation: UUID, outbox: Outbox) -> CrashMonitor? {
      if let existing = installed { return existing.directory == folder ? existing : nil }
      let reporter = CrashMonitor(folder: folder)
      let monitor = reporter.monitor
      if let data = monitor.pendingIncident() {
        do {
          let report = try JSONDecoder().decode(PendingIncident.self, from: data)
          try report.recover(installation: installation, outbox: outbox)
        } catch is DecodingError {
          // A corrupt report must not prevent the next run from being captured.
        } catch { return nil }
        monitor.purge()
      }
      guard monitor.activate() else { return nil }
      installed = reporter
      return reporter
    }

    func remember(_ snapshot: Snapshot?) {
      monitor.updateContext(snapshot.flatMap { try? JSONEncoder().encode($0) })
    }
  }
#endif
