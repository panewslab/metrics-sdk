import Foundation

/// Ask your authenticated backend to sign for the current installation. The ID must match userID().
public typealias IdentitySigner =
  @MainActor @Sendable (_ deviceID: String) async throws -> IdentityProof

struct Renewal {
  let delay: Int64
  let request: UUID?
}

// The capture queue owns the account. Each login has its own request, even
// after logout and login as the same user. Keep a usable proof during refresh.
final class Account {
  let id: String
  private let renewable: Bool
  private(set) var proof: IdentityProof?
  private var failure: String?
  var issue: String? { proof == nil ? failure : nil }
  private var pending: UUID?
  private var due: Int64 = 0

  init(_ id: String, renewable: Bool) {
    self.id = id
    self.renewable = renewable
    failure = renewable ? "sign_pending" : nil
  }

  @discardableResult
  func accept(_ value: IdentityProof?, now: Int64, request: UUID? = nil) -> Bool {
    if let request, request != pending || now >= due { return false }
    pending = nil
    if let value, value.valid, value.expires > now, value.expires <= now + 900_000 {
      if value.id == id {
        proof = value
        failure = nil
      } else {
        failure = "sign_mismatch"
      }
    } else {
      failure = "sign_failed"
    }
    if failure == nil, let value {
      due = max(now + 1_000, value.expires - min(60_000, (value.expires - now) / 2))
    } else {
      due = now + 30_000
    }
    return true
  }

  func pause() {
    if pending != nil {
      pending = nil
      due = 0
    }
  }

  func advance(_ now: Int64) -> Renewal? {
    if let expires = proof?.expires, expires <= now {
      proof = nil
      failure = failure ?? "sign_failed"
    }
    if !renewable { return proof.map { Renewal(delay: $0.expires - now, request: nil) } }
    if now >= due {
      if pending == nil {
        pending = UUID()
        failure = "sign_pending"
        due = now + 10_000
      } else {
        pending = nil
        failure = "sign_timeout"
        due = now + 30_000
      }
    }
    return Renewal(delay: min(due, proof?.expires ?? due) - now, request: pending)
  }
}
