import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

final class Sender: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let endpoint: URL
  private lazy var client: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 15
    config.timeoutIntervalForResource = 30
    return URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }()

  init(endpoint: URL) { self.endpoint = endpoint }

  func post(_ bytes: Data, completion: @escaping @Sendable (Int) -> Void) {
    var request = URLRequest(url: endpoint)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = bytes
    client.dataTask(with: request) { _, response, error in
      completion(error == nil ? (response as? HTTPURLResponse)?.statusCode ?? 0 : 0)
    }.resume()
  }
  func cancel() { client.invalidateAndCancel() }

  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

struct Packet: Encodable {
  enum CodingKeys: CodingKey { case events }
  let headers: Headers
  var events: [Event]

  func encode(to encoder: Encoder) throws {
    try headers.encode(to: encoder)
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(events, forKey: .events)
  }
}

// The capture queue serializes writes. Never extend a packet once it is in flight.
final class Outbox: @unchecked Sendable {
  typealias Post = (Data, @escaping @Sendable (Int) -> Void) -> Void

  private let folder: URL
  private let queue: DispatchQueue
  private let post: Post
  private var files: [URL]
  private var batch: (URL, Packet)?
  private var sending: URL?
  private var timer: DispatchWorkItem?
  private var delay = 1
  private var stopped = false
  private let encoder = JSONEncoder()
  private let maxBytes = 48 * 1024

  init(folder: URL, queue: DispatchQueue, post: @escaping Post) throws {
    self.folder = folder
    self.queue = queue
    self.post = post
    files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "packet" }.sorted {
        $0.lastPathComponent < $1.lastPathComponent
      }
  }

  @discardableResult
  func append(_ headers: Headers, _ event: Event) throws -> Bool {
    if event.diagnostic == nil, let (file, pending) = batch,
      pending.headers == headers, pending.events.count < 20
    {
      let next = Packet(headers: headers, events: pending.events + [event])
      let payload = try encoder.encode(next)
      if payload.count <= maxBytes {
        try payload.write(to: file, options: .atomic)
        batch = (file, next)
        return true
      }
    }
    let packet = Packet(headers: headers, events: [event])
    let data = try encoder.encode(packet)
    guard data.count <= maxBytes else { return false }
    let deadline = event.at + (event.diagnostic == nil ? 1 : 30) * 86_400_000
    let file = folder.appendingPathComponent("\(deadline)-\(event.event_id.uuidString).packet")
    try data.write(to: file, options: .atomic)
    batch = event.diagnostic == nil ? (file, packet) : nil
    if !files.contains(file) { files.append(file) }
    while files.count > 256,
      let index = files.indices.filter({ files[$0] != sending && files[$0] != file })
        .min(by: { files[$0].lastPathComponent < files[$1].lastPathComponent })
    {
      try? FileManager.default.removeItem(at: files.remove(at: index))
    }
    schedule(1)
    return true
  }

  private func schedule(_ seconds: Int) {
    guard sending == nil, timer == nil, !files.isEmpty, !stopped else { return }
    let item = DispatchWorkItem { [weak self] in self?.flush() }
    timer = item
    queue.asyncAfter(deadline: .now() + .seconds(seconds), execute: item)
  }

  func flush() {
    timer?.cancel()
    timer = nil
    guard sending == nil, !stopped else { return }
    while let file = files.first {
      if file == batch?.0 { batch = nil }
      guard let deadline = Int64(file.lastPathComponent.prefix(while: { $0 != "-" })),
        deadline > Instant.now.at
      else {
        files.removeFirst()
        try? FileManager.default.removeItem(at: file)
        continue
      }
      guard let data = try? Data(contentsOf: file) else {
        schedule(30)
        return
      }
      sending = file
      post(data) { [weak self] status in
        self?.queue.async { [weak self] in self?.finish(file, status: status) }
      }
      return
    }
  }

  private func finish(_ file: URL, status: Int) {
    guard !stopped else { return }
    sending = nil
    if (200..<300).contains(status)
      || ((400..<500).contains(status) && status != 408 && status != 429)
    {
      try? FileManager.default.removeItem(at: file)
      files.removeFirst()
      delay = 1
      flush()
    } else {
      schedule(delay)
      delay = min(delay * 2, 300)
    }
  }

  func close() {
    stopped = true
    timer?.cancel()
  }
}
