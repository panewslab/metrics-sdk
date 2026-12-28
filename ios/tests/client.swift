import XCTest

@testable import Metrics

final class ClientTests: XCTestCase {
  private func time(_ value: Int64) -> Instant { Instant(at: value, elapsed: value) }

  func testVisibilityAndIdentityBoundaries() {
    var events: [(Headers, Event)] = []
    let session = Session(
      headers: Headers(device_id: UUID(), language: "en", dimensions: [:]),
      emit: { events.append(($0, $1)) }, remember: { _ in })
    session.foreground(time(0), source: "push")
    session.show(
      Screen(resource: MetricsResource(type: "article", id: "42"), refs: nil), time: time(10))
    session.identify("alice", proof: nil, time: time(40))
    session.background(time(110))
    session.foreground(time(10_110))
    session.identify(nil, proof: nil, time: time(10_130))
    session.background(time(10_200))
    session.foreground(time(1_810_201))
    let starts = events.filter { $0.1.event == "app.started" }.map { $0.0 }
    XCTAssertEqual(Set(starts.compactMap(\.session_id)).count, 3)
    XCTAssertEqual(starts.map(\.source), ["push", "resume", "direct"])
    XCTAssertNil(events[1].0.actor_id)
    let last = events.first { $0.1.properties?["terminal"] == true }
    XCTAssertEqual(last?.0.actor_id, "alice")
    XCTAssertEqual(last?.1.properties?["visible_ms"], 120)
    XCTAssertEqual(last?.1.view_id, events[1].1.view_id)
    XCTAssertNil(starts.last?.actor_id)

    session.setTestMode(true, time: time(1_810_211))
    session.setTestMode(true, time: time(1_810_212))
    let boundary = events.suffix(3)
    XCTAssertEqual(boundary.map { $0.1.event }, ["view.progress", "app.started", "article.opened"])
    XCTAssertEqual(boundary.map { $0.0.test == true }, [false, true, true])
    XCTAssertNotEqual(boundary.first?.0.session_id, boundary.last?.0.session_id)
  }

  func testPendingCrashPreservesItsBuildAndView() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let queue = DispatchQueue(label: "test")
    let headers = Headers(
      test: true, device_id: UUID(), session_id: UUID(), actor_id: "alice", language: "en",
      dimensions: ["app_version": "2.0.1", "diagnostics": true])
    let now = Instant.now
    let previous = Snapshot(
      headers: headers, view: UUID(), resource: MetricsResource(type: "screen", id: "home"),
      captured: now.at)
    let report = PendingIncident(
      name: "SIGABRT", context: try JSONEncoder().encode(previous), at: now.at - 70,
      frames: [Frame(file: "App", image: String(repeating: "a", count: 32), offset: 13)])
    try queue.sync {
      let box = try Outbox(folder: root, queue: queue) { _, _ in XCTFail("upload during capture") }
      defer { box.close() }
      try report.recover(installation: headers.device_id, outbox: box)
      try report.recover(installation: headers.device_id, outbox: box)
    }
    let files = try FileManager.default.contentsOfDirectory(
      at: root, includingPropertiesForKeys: nil)
    XCTAssertEqual(files.count, 1)
    let body = try Data(contentsOf: XCTUnwrap(files.first))
    let packet = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    XCTAssertEqual(packet["test"] as? Bool, true)
    XCTAssertEqual(packet["session_id"] as? String, headers.session_id?.uuidString)
    XCTAssertEqual((packet["dimensions"] as? [String: Any])?["app_version"] as? String, "2.0.1")
    let events = try XCTUnwrap(packet["events"] as? [[String: Any]])
    XCTAssertEqual(events.count, 1)
    XCTAssertEqual(events[0]["event"] as? String, "diagnostic.crash")
    XCTAssertEqual(events[0]["view_id"] as? String, previous.view?.uuidString)
    XCTAssertEqual(events[0]["event_id"] as? String, previous.id.uuidString)
    XCTAssertEqual(events[0]["at"] as? Int64, now.at)
  }
}
