import Foundation

#if canImport(UIKit)
  import UIKit
#endif

/// Start once in your app delegate or SwiftUI app, after enabling analytics.
@MainActor
public final class Metrics: NSObject {
  private static var clients: [URL: Metrics] = [:]
  private let endpoint: URL
  private let runtime: Runtime
  private let userID: (() -> String?)?
  private var source: String
  private var stopped = false

  public static func start(
    endpoint: URL, diagnostics: Bool = false, test: Bool? = nil, source: String = "direct",
    sign: IdentitySigner? = nil, userID: (() -> String?)? = nil
  ) -> Metrics {
    precondition(
      endpoint.scheme == "https" && endpoint.host != nil && endpoint.user == nil
        && endpoint.password == nil && endpoint.query == nil && endpoint.fragment == nil
        && UUID(uuidString: endpoint.lastPathComponent) != nil)
    if let current = clients[endpoint] {
      if let test { current.setTestMode(test) }
      return current
    }
    let client = Metrics(
      endpoint: endpoint, diagnostics: diagnostics, test: test ?? false, source: source,
      sign: sign, userID: userID)
    clients[endpoint] = client
    return client
  }

  private init(
    endpoint: URL, diagnostics: Bool, test: Bool, source: String, sign: IdentitySigner?,
    userID: (() -> String?)?
  ) {
    self.endpoint = endpoint
    self.userID = userID
    self.source = source
    let bundle = Bundle.main
    var environment: [String: MetricValue] = ["sdk_version": "1.21.0", "os": "iOS"]
    let keys = ["CFBundleShortVersionString": "app_version", "CFBundleVersion": "app_build"]
    for (name, key) in keys {
      if let v = bundle.object(forInfoDictionaryKey: name) as? String, v.validID {
        environment[key] = .string(v)
      }
    }
    #if canImport(UIKit)
      environment["os_version"] = .string(UIDevice.current.systemVersion)
      environment["device_type"] = UIDevice.current.userInterfaceIdiom == .pad ? "tablet" : "mobile"
    #endif
    #if arch(arm64)
      environment["architecture"] = "arm64"
    #elseif arch(x86_64)
      environment["architecture"] = "x86_64"
    #endif
    let locale = Locale.preferredLanguages.first ?? "und"
    let language = locale.matches("[a-zA-Z0-9-]{2,24}") ? locale : "und"
    runtime = Runtime(
      Configuration(
        endpoint: endpoint, diagnostics: diagnostics, test: test, language: language,
        environment: environment, sign: sign))
    super.init()
    #if canImport(UIKit)
      let center = NotificationCenter.default
      center.addObserver(
        self, selector: #selector(activate), name: UIApplication.didBecomeActiveNotification,
        object: nil)
      center.addObserver(
        self, selector: #selector(deactivate), name: UIApplication.willResignActiveNotification,
        object: nil)
      if UIApplication.shared.applicationState == .active { activate() }
    #endif
  }

  #if canImport(UIKit)
    @objc private func activate() {
      if let userID { identify(userID()) }
      let entry = source
      runtime.submit { [runtime] session, time in
        session.foreground(time, source: entry)
        runtime.schedule()
      }
      source = "direct"
    }

    @objc private func deactivate() {
      runtime.submit { [runtime] session, time in
        session.background(time)
        runtime.schedule()
      }
      runtime.flush()
    }
  #endif

  /// Change environment without replacing the endpoint or the crash monitor.
  public func setTestMode(_ enabled: Bool) {
    runtime.submit { $0.setTestMode(enabled, time: $1) }
  }

  public func deviceID(_ callback: @escaping @MainActor @Sendable (String) -> Void) {
    runtime.deviceID(callback)
  }
  public func identify() { identify(userID?()) }
  public func identify(_ id: String?) {
    runtime.submit { $0.identify(id, proof: nil, time: $1) }
  }
  public func identify(proof: IdentityProof) {
    runtime.submit { $0.identify(proof.id, proof: proof, time: $1) }
  }

  public func screen(
    _ id: String, label: String? = nil, type: String = "screen",
    refs: [String: MetricsResource] = [:]
  ) {
    let item = MetricsResource(type: type, id: id, label: label)
    runtime.submit { [runtime] session, time in
      session.show(Screen(resource: item, refs: references(refs)), time: time)
      runtime.schedule()
    }
  }

  public func endScreen() {
    runtime.submit { [runtime] session, time in
      session.show(nil, time: time)
      runtime.schedule()
    }
  }

  public func track(
    _ name: String, properties: [String: MetricValue] = [:], resource: MetricsResource? = nil,
    refs: [String: MetricsResource] = [:]
  ) {
    runtime.submit {
      $0.track(name, properties: properties, resource: resource, refs: refs, time: $1)
    }
  }

  /// Reports the error type and the capture location, excluding the message.
  public func captureException(
    _ error: Error, code: String? = nil, file: String = #fileID,
    line: Int = #line, function: String = #function
  ) {
    let details = Diagnostic.handled(error, code: code, file: file, line: line, function: function)
    runtime.submit { $0.capture(details, time: $1) }
  }

  public func flush() { runtime.flush() }

  public func stop(forget: Bool = false) {
    guard !stopped else { return }
    stopped = true
    NotificationCenter.default.removeObserver(self)
    runtime.stop(forget: forget)
    Self.clients.removeValue(forKey: endpoint)
  }
}
