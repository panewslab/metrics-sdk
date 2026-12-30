import Foundation

public enum MetricValue: Sendable, Codable, Equatable, ExpressibleByStringLiteral,
  ExpressibleByBooleanLiteral,
  ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral
{
  case string(String)
  case boolean(Bool)
  case number(Double)
  public init(stringLiteral value: String) { self = .string(value) }
  public init(booleanLiteral value: Bool) { self = .boolean(value) }
  public init(integerLiteral value: Int) { self = .number(Double(value)) }
  public init(floatLiteral value: Double) { self = .number(value) }

  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if let b = try? c.decode(Bool.self) {
      self = .boolean(b)
    } else if let n = try? c.decode(Double.self) {
      self = .number(n)
    } else {
      self = .string(try c.decode(String.self))
    }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .boolean(let b): try c.encode(b)
    case .number(let n): try c.encode(n)
    case .string(let s): try c.encode(s)
    }
  }
  var valid: Bool {
    switch self {
    case .boolean: return true
    case .number(let value): return value.isFinite && abs(value) <= 1e12
    case .string(let value): return value.matches(#"[^\\/?#&@=\p{Cc}]{1,128}"#)
    }
  }
}

extension String {
  func matches(_ pattern: String) -> Bool {
    range(of: "\\A(?:" + pattern + ")\\z", options: .regularExpression) != nil
  }
  var validName: Bool { matches("[A-Za-z][A-Za-z0-9_.-]{0,63}") }
  var validID: Bool { matches(#"[\p{L}\p{N}_.:-]{1,128}"#) }
}

public struct MetricsResource: Codable, Sendable, Equatable {
  public let type: String
  public let id: String
  public let label: String?

  public init(type: String, id: String, label: String? = nil) {
    self.type = type
    self.id = id
    self.label = label?.matches(#"[^\p{Cc}]{1,256}"#) == true ? label : nil
  }
  var valid: Bool { type.validName && id.validID }
  var reference: Self { Self(type: type, id: id) }
}

public struct IdentityProof: Codable, Sendable, Equatable {
  public let id: String
  public let expires: Int64
  public let signature: String

  public init(id: String, expires: Int64, signature: String) {
    self.id = id
    self.expires = expires
    self.signature = signature
  }
  var valid: Bool { id.validID && expires > 0 && signature.matches("[A-Za-z0-9_-]{86}") }
}

struct Frame: Codable, Sendable {
  var symbol: String?
  var file: String?
  var line: Int?
  var image: String?
  var offset: UInt64?
}

struct Diagnostic: Codable, Sendable {
  let mechanism: String
  let name: String
  let code: String?
  let frames: [Frame]

  init(mechanism: String, name: String, code: String? = nil, frames: [Frame]) {
    self.mechanism = mechanism
    self.name = name.matches("[a-zA-Z_$][a-zA-Z0-9_.$:-]{0,127}") ? name : "Error"
    self.code = code?.validName == true ? code : nil
    self.frames = frames
  }

  static func handled(_ error: Error, code: String?, file: String, line: Int, function: String)
    -> Self
  {
    let symbol = String(function.prefix(while: { $0 != "(" }))
    let base = String(file.split(separator: "/").last ?? "")
    var frame = Frame()
    if symbol.matches("[a-zA-Z0-9_$~<>][a-zA-Z0-9_$+~<>.:-]{0,159}") { frame.symbol = symbol }
    if base.matches("[a-zA-Z0-9_$-][a-zA-Z0-9_.$+-]{0,127}") { frame.file = base }
    if line > 0 && line <= Int32.max { frame.line = line }
    return Self(
      mechanism: "handled", name: String(reflecting: type(of: error)), code: code,
      frames: frame.file == nil && frame.symbol == nil ? [] : [frame])
  }
}

struct Headers: Codable, Equatable {
  var schema = 1
  var test: Bool?
  let device_id: UUID
  var session_id: UUID?
  var actor_id: String?
  var proof: IdentityProof?
  var identity_status: String?
  var client = "ios"
  var source = "direct"
  let language: String
  let dimensions: [String: MetricValue]
}

struct Event: Codable {
  var event_id = UUID()
  let event: String
  let at: Int64
  var view_id: UUID?
  var resource: MetricsResource?
  var properties: [String: MetricValue]?
  var refs: [String: MetricsResource]?
  var diagnostic: Diagnostic?
}

struct Snapshot: Codable {
  let headers: Headers
  let view: UUID?
  let resource: MetricsResource?
  let captured: Int64
  var id = UUID()
  func crash(at: Int64, diagnostic: Diagnostic) -> Event {
    // PLCrashReporter timestamps are whole seconds. Keep the report
    // after the last screen change when both happened within one second.
    let instant = at < captured && captured - at < 1000 ? captured : at
    return Event(
      event_id: id, event: "diagnostic.crash", at: instant, view_id: view, resource: resource,
      diagnostic: diagnostic)
  }
}
