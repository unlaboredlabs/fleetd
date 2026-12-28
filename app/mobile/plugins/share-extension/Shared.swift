// What the Share Extension decides, apart from its screens and its link: the pairing it reads, the hub's frames, the
// chats it offers and what it sends. Foundation only: test/main.swift checks it on macOS.
import Foundation

/// The paired hub, as the app keeps it (src/vault.ts): `{hub, key, hubName}` under "fleetd.hub".
struct Pairing: Equatable {
  let hub: String
  let key: String
  let hubName: String

  /// Nil when the phone isn't paired: nothing stored, or what is stored isn't a pairing.
  static func parse(_ stored: Data?) -> Pairing? {
    guard let stored, let p = try? JSONSerialization.jsonObject(with: stored) as? [String: Any],
          let hub = p["hub"] as? String, let key = p["key"] as? String, !hub.isEmpty, !key.isEmpty else { return nil }
    return Pairing(hub: hub, key: key, hubName: (p["hubName"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? hub)
  }

  /// `http(s)://host[:port]` → the hub's `ws(s)://host[:port]/app` (src/hub/client.ts socketUrl).
  var socketURL: URL? {
    var origin = hub
    while origin.hasSuffix("/") { origin.removeLast() }
    guard origin.hasPrefix("http://") || origin.hasPrefix("https://") else { return nil }
    return URL(string: "ws" + String(origin.dropFirst(4)) + "/app")
  }

  /// The hub's address without its scheme, as the app names it.
  var host: String {
    hub.replacingOccurrences(of: "https://", with: "").replacingOccurrences(of: "http://", with: "")
  }
}

/// The pairing as the keychain gives it: there, not there, or there and closed while the phone is locked.
enum Stored {
  case found(Data)
  case missing
  case locked
}

/// The link to the hub as its senders use it (HubLink; a fake in tests): sign in for the chats, call tools, and follow
/// the events after the snapshot.
@MainActor
protocol HubCalls: AnyObject {
  /// The member the phone's key is, as the workspace said on signing in; nil when it doesn't say.
  var me: String? { get }
  func open() async throws -> [ChatTarget]
  func call(_ tool: String, _ input: [String: Any]) async throws -> [String: Any]
  func subscribe() async throws
  /// The next event before `until`; nil once that time is up.
  func event(until: Date) async throws -> (type: String, data: [String: Any])?
  func close()
}

extension HubCalls {
  /// A send or a piece of a file, saying which member it is from: the workspace takes it from their key alone.
  private func signed(_ input: [String: Any]) -> [String: Any] {
    guard let me = me else { return input }
    var out = input
    out["by"] = me
    return out
  }

  /// chat_send as `client`; a hub from before it knew that sender takes it again as from the app (the same request id
  /// keeps it one message).
  func chatSend(_ message: [String: Any], client: Client) async throws -> [String: Any] {
    let input = signed(message)
    do {
      return try await call("chat_send", input)
    } catch let problem as Problem where Calls.olderHub(problem, client: client) {
      var plain = input
      plain.removeValue(forKey: "client")
      return try await call("chat_send", plain)
    }
  }

  /// Stores one file in pieces (attachment_part, then the last with attachment_put), telling `sent` the bytes of each
  /// piece as it goes: its attachmentId. `from` goes on with an upload a dropped link cut off, from the bytes the hub
  /// took; `took` hears the upload's id and those bytes after each piece, for the next try to go on from.
  func upload(
    _ file: Upload,
    from: (uploadId: String, offset: Int)? = nil,
    took: (String, Int) -> Void = { _, _ in },
    sent: (Int) -> Void = { _ in }
  ) async throws -> String {
    var uploadId = from?.uploadId
    var offset = from?.offset ?? 0
    let ranges = file.pieceRanges
    for range in ranges.dropLast() where range.lowerBound >= offset {
      uploadId = try await call("attachment_part", signed(Calls.part(file.data.subdata(in: range), uploadId: uploadId, offset: offset)))["uploadId"] as? String
      offset += range.count
      if let uploadId { took(uploadId, offset) }
      sent(range.count)
    }
    let last = ranges.last.map { file.data.subdata(in: $0) } ?? Data()
    guard let id = try await call("attachment_put", signed(Calls.put(file, last: last, uploadId: uploadId)))["attachmentId"] as? String else {
      throw Problem.hub(code: "", message: "The workspace didn't store \(file.name).", fix: nil)
    }
    return id
  }
}

/// Why the sheet can't send, in the phone's words, with what to do.
struct Problem: Equatable, Error {
  let title: String
  let message: String
  /// Whether trying again may help (an unreachable hub), rather than only the app (pairing).
  let retry: Bool
  /// An SF Symbol for it.
  let symbol: String
  /// The hub's error code, for a refusal it sent.
  var code: String? = nil

  static let notPaired = Problem(
    title: "Pair fleetd first",
    message: "This phone isn't connected to a workspace yet. Open fleetd and pair it with your workspace, then share again.",
    retry: false,
    symbol: "qrcode.viewfinder"
  )

  static func unreachable(_ p: Pairing) -> Problem {
    Problem(
      title: "Can't reach \(p.hubName)",
      message: "\(p.host) didn't answer. Check that the workspace is running and that this phone can reach it: if it's on your Tailscale network, that Tailscale is on.",
      retry: true,
      symbol: "wifi.exclamationmark"
    )
  }

  static func refused(_ p: Pairing) -> Problem {
    Problem(
      title: "\(p.hubName) refused this phone",
      message: "Its key was revoked, or the workspace was set up again. Open fleetd and pair it again.",
      retry: false,
      symbol: "lock.slash"
    )
  }

  static func dropped(_ p: Pairing) -> Problem {
    Problem(
      title: "Lost \(p.hubName)",
      message: "The connection dropped before the workspace answered. Nothing is sent twice: try again.",
      retry: true,
      symbol: "wifi.exclamationmark"
    )
  }

  static func unreadable(_ name: String) -> Problem {
    Problem(title: "Can't read \(name)", message: "It isn't an image fleetd can read. Share it as a PNG or JPEG.", retry: false, symbol: "photo")
  }

  /// A file of a kind the hub doesn't take (AttachmentMime::of_file).
  static func unsent(_ name: String) -> Problem {
    Problem(
      title: "Can't send \(name)",
      message: "\(name) isn't a kind of file fleetd takes: images, PDFs, text, CSV, Word, Excel, PowerPoint and zip files.",
      retry: false,
      symbol: "doc"
    )
  }

  static func tooLarge(_ why: String) -> Problem {
    Problem(title: "Too large to send", message: why, retry: false, symbol: "photo")
  }

  static func hub(code: String, message: String, fix: String?) -> Problem {
    Problem(title: "The workspace didn't take it", message: [message, fix].compactMap { $0 }.joined(separator: " "), retry: true, symbol: "exclamationmark.triangle", code: code)
  }
}

/// The hub's frames the extension reads (src/hub/client.ts parseFrame); nil for any other.
enum Frame {
  /// Signed in, as the member it names.
  case ready(me: String?)
  case snapshot([String: Any])
  case result(id: String, output: [String: Any])
  /// One of the hub's events, after an `events` subscription: its type ("chat.message") and data.
  case event(type: String, data: [String: Any])
  case error(id: String?, code: String, message: String, fix: String?)

  static func parse(_ text: Data) -> Frame? {
    guard let f = try? JSONSerialization.jsonObject(with: text) as? [String: Any], let t = f["t"] as? String else { return nil }
    switch t {
    case "ready": return .ready(me: f["me"] as? String)
    case "snapshot": return .snapshot(f)
    case "event":
      guard let type = f["type"] as? String else { return nil }
      return .event(type: type, data: f["data"] as? [String: Any] ?? [:])
    case "result":
      guard let id = f["id"] as? String else { return nil }
      return .result(id: id, output: f["output"] as? [String: Any] ?? [:])
    case "error":
      return .error(id: f["id"] as? String, code: f["code"] as? String ?? "", message: f["message"] as? String ?? "The workspace refused it.", fix: f["fix"] as? String)
    default: return nil
    }
  }
}

/// One chat to send into: a project's.
struct ChatTarget: Identifiable, Equatable {
  let machineId: String
  let projectId: String
  let title: String
  /// The machine's name; nil when the snapshot doesn't name it.
  let machine: String?
  /// When it last spoke, or last did anything (ISO 8601, so it sorts as text).
  let at: String
  /// Its picture's id (project_avatar_get), when it has one; else its bot shows, in its color and shape.
  var avatar: String? = nil
  var color: String? = nil
  var shape: String? = nil

  var id: String { "\(machineId)/\(projectId)" }
  var subtitle: String { machine ?? "Project" }

  /// The snapshot's chats, who spoke last first, as the app's Chats list (src/lists.ts); an archived project is in none.
  static func from(snapshot s: [String: Any]) -> [ChatTarget] {
    var machines: [String: String] = [:]
    for m in s["machines"] as? [[String: Any]] ?? [] {
      if let id = m["machineId"] as? String, let name = m["name"] as? String { machines[id] = name }
    }
    var spoke: [String: String] = [:]
    for c in s["chats"] as? [[String: Any]] ?? [] {
      if let ref = c["projectRef"] as? [String: Any], let m = ref["machineId"] as? String, let p = ref["projectId"] as? String,
         let at = c["lastMessageAt"] as? String { spoke["\(m)/\(p)"] = at }
    }
    let chats = (s["projects"] as? [[String: Any]] ?? []).compactMap { p -> ChatTarget? in
      guard let m = p["machineId"] as? String, let id = p["projectId"] as? String, let title = p["title"] as? String else { return nil }
      if p["archivedAt"] != nil { return nil }
      return ChatTarget(
        machineId: m, projectId: id, title: title, machine: machines[m],
        at: spoke["\(m)/\(id)"] ?? p["lastActivityAt"] as? String ?? "",
        avatar: p["avatar"] as? String, color: p["avatarColor"] as? String, shape: p["avatarShape"] as? String
      )
    }
    return chats.sorted { $0.at != $1.at ? $0.at > $1.at : $0.title.localizedStandardCompare($1.title) == .orderedAscending }
  }

  /// The chats whose name, or machine's, holds the query, ignoring case and accents; all of them for none.
  static func search(_ chats: [ChatTarget], _ query: String) -> [ChatTarget] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if q.isEmpty { return chats }
    let fold = { (s: String) in s.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil) }
    return chats.filter { fold($0.title).contains(fold(q)) || fold($0.subtitle).contains(fold(q)) }
  }
}

/// An outline as the app's bots are drawn (BotLook.swift): absolute moves and cubic curves, each closed.
enum PathOp: Equatable {
  case move(Double, Double)
  case curve(Double, Double, Double, Double, Double, Double)
  case close
}

enum PathData {
  /// `d`'s M, C and Z, in order; nil for any other command or a number short, which draws nothing rather than a
  /// wrong shape.
  static func parse(_ d: String) -> [PathOp]? {
    var ops: [PathOp] = []
    var command: Character?
    var numbers: [Double] = []
    func flush() -> Bool {
      switch command {
      case nil: return numbers.isEmpty
      case "M"?:
        guard numbers.count == 2 else { return false }
        ops.append(.move(numbers[0], numbers[1]))
      case "C"?:
        guard numbers.count % 6 == 0, !numbers.isEmpty else { return false }
        for i in stride(from: 0, to: numbers.count, by: 6) {
          ops.append(.curve(numbers[i], numbers[i + 1], numbers[i + 2], numbers[i + 3], numbers[i + 4], numbers[i + 5]))
        }
      case "Z"?:
        guard numbers.isEmpty else { return false }
        ops.append(.close)
      default: return false
      }
      numbers = []
      return true
    }
    var word = ""
    for c in d + " " {
      if c.isLetter || c == " " || c == "," {
        if !word.isEmpty {
          guard let n = Double(word) else { return nil }
          numbers.append(n)
          word = ""
        }
        if c.isLetter {
          guard flush() else { return nil }
          command = c
        }
      } else {
        word.append(c)
      }
    }
    return flush() ? ops : nil
  }
}

/// The hub's limits (ATTACHMENT_MAX_BYTES, ATTACHMENT_PART_BYTES, ATTACHMENTS_MAX,
/// CHAT_TEXT_MAX).
enum Limits {
  static let fileBytes = 25 * 1024 * 1024
  static let pieceBytes = 512 * 1024
  static let files = 20
  static let textChars = 100_000
}

/// The file types the hub takes (AttachmentMime).
enum Mime: String {
  case png = "image/png"
  case jpeg = "image/jpeg"
  case webp = "image/webp"
  case gif = "image/gif"
  case text = "text/plain"
  case pdf = "application/pdf"
  case csv = "text/csv"
  case docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  case xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  case pptx = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  case zip = "application/zip"

  /// Names that say a file is text (the hub's TEXT_EXTENSIONS).
  static let textExtensions: Set<String> = [
    "txt", "md", "markdown", "log", "json", "yaml", "yml", "toml", "xml", "ics", "vcf", "eml", "tsv", "srt", "vtt", "py", "js", "ts",
    "rs", "go", "sql",
  ]

  /// An image's type by its first bytes (AttachmentMime::of_image); nil for any other, which goes as JPEG.
  static func ofImage(_ data: Data) -> Mime? {
    let b = [UInt8](data.prefix(12))
    if b.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return .png }
    if b.starts(with: [0xFF, 0xD8, 0xFF]) { return .jpeg }
    if b.starts(with: Array("GIF87a".utf8)) || b.starts(with: Array("GIF89a".utf8)) { return .gif }
    if b.count == 12 && b.starts(with: Array("RIFF".utf8)) && Array(b[8..<12]) == Array("WEBP".utf8) { return .webp }
    return nil
  }

  /// A file's type by its name and bytes, as the hub decides it (AttachmentMime::of_file): an image by its bytes, what
  /// its name says when its bytes agree, and text for any other name whose start is UTF-8 with no NUL, or UTF-16 with
  /// its byte-order mark. nil for a file the hub doesn't take (a HEIC photo, which goes as JPEG).
  static func ofFile(name: String, data: Data) -> Mime? {
    if let image = ofImage(data) { return image }
    let head = data.prefix(64 * 1024)
    let utf16 = head.starts(with: [0xFE, 0xFF]) || head.starts(with: [0xFF, 0xFE])
    // Any 8-bit text a name says is text (Windows-1252 too); with no such name, UTF-8 only (a character cut at the
    // 64 KiB mark still is).
    let eightBit = utf16 || !head.contains(0)
    let utf8 = (0...3).contains { cut in String(data: head.dropLast(head.count == 64 * 1024 ? cut : 0), encoding: .utf8) != nil }
    let zipped = data.starts(with: [0x50, 0x4B, 0x03, 0x04])
    let ext = (name as NSString).pathExtension.lowercased()
    switch ext {
    case "png", "jpg", "jpeg", "webp", "gif": return nil
    case "pdf": return data.starts(with: Array("%PDF-".utf8)) ? .pdf : nil
    case "csv": return eightBit ? .csv : nil
    case "docx": return zipped ? .docx : nil
    case "xlsx": return zipped ? .xlsx : nil
    case "pptx": return zipped ? .pptx : nil
    case "zip": return zipped ? .zip : nil
    case _ where textExtensions.contains(ext): return eightBit ? .text : nil
    default: return utf16 || (utf8 && !head.contains(0)) ? .text : nil
    }
  }

  var ext: String {
    switch self {
    case .png: return "png"
    case .jpeg: return "jpg"
    case .webp: return "webp"
    case .gif: return "gif"
    case .text: return "txt"
    case .pdf: return "pdf"
    case .csv: return "csv"
    case .docx: return "docx"
    case .xlsx: return "xlsx"
    case .pptx: return "pptx"
    case .zip: return "zip"
    }
  }
}

/// The preview's thumbnails, decoded from the files at this many pixels at most: one image fills the card (200 pt
/// at 3x), several sit in a row of 96 pt squares: 20 of those are about 7 MB together, decoded.
enum Thumbnail {
  static func side(images: Int) -> Int { images == 1 ? 600 : 300 }
}

/// One file to upload.
struct Upload: Equatable {
  let name: String
  let mime: Mime
  let data: Data

  /// The shared file's own name with the extension its type has (IMG_0042.HEIC sent as JPEG is IMG_0042.jpg), or
  /// image-N (file-N for one that isn't); at most 120 characters, the hub's limit.
  static func name(_ original: String?, mime: Mime, index: Int) -> String {
    let base = (original.map { ($0 as NSString).deletingPathExtension } ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let image = [Mime.png, .jpeg, .webp, .gif].contains(mime)
    let stem = base.isEmpty ? (mime == .text ? "shared" : image ? "image-\(index + 1)" : "file-\(index + 1)") : String(base.prefix(110))
    return "\(stem).\(mime.ext)"
  }

  /// A shared file's own name, as the hub reads its kind from it too (notes.md stays notes.md); at most 120
  /// characters. One with no extension is named for its kind, as `name` does.
  static func fileName(_ original: String?, mime: Mime, index: Int) -> String {
    let name = (original ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let ext = (name as NSString).pathExtension
    if ext.isEmpty || ext.count > 9 { return Upload.name(original, mime: mime, index: index) }
    return "\(String((name as NSString).deletingPathExtension.prefix(110))).\(ext)"
  }

  /// The byte ranges it goes up in, each read only as it goes: all but the last with attachment_part, the last with
  /// attachment_put.
  var pieceRanges: [Range<Int>] {
    if data.isEmpty { return [0..<0] }
    return stride(from: 0, to: data.count, by: Limits.pieceBytes).map { $0..<min($0 + Limits.pieceBytes, data.count) }
  }

  /// Why the hub won't take it, or nil.
  var tooLarge: String? {
    data.count > Limits.fileBytes ? "\(name) is \(Upload.size(data.count)); fleetd takes files up to 25 MB." : nil
  }

  static func size(_ bytes: Int) -> String {
    bytes >= 1024 * 1024 ? String(format: "%.1f MB", Double(bytes) / 1_048_576) : "\(max(1, bytes / 1024)) KB"
  }
}

/// A shared web page: its address and, when the app said, its title.
struct SharedLink: Equatable {
  let url: URL
  let title: String?
}

/// What goes to the chat: chat_send's text, and a text file for shared text past its limit.
struct Outgoing: Equatable {
  let text: String
  let textFile: Upload?

  /// The note first, then the shared text, then each link (its title over it), then, for images or files alone, a line
  /// saying so: chat_send needs words.
  static func build(note: String, texts: [String], links: [SharedLink], images: Int, files: Int = 0) -> Outgoing {
    let note = note.trimmingCharacters(in: .whitespacesAndNewlines)
    // A page shared as its address in text too (some apps do) is one link.
    let shared = texts.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { t in !t.isEmpty && !links.contains { $0.url.absoluteString == t } }
      .joined(separator: "\n\n")
    let linkLines = links.filter { !shared.contains($0.url.absoluteString) }.map { link -> String in
      guard let title = link.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty, title != link.url.absoluteString else { return link.url.absoluteString }
      return "\(title)\n\(link.url.absoluteString)"
    }
    let said = files == 0
      ? (images == 1 ? "Shared an image." : "Shared \(images) images.")
      : (images + files == 1 ? "Shared a file." : "Shared \(images + files) files.")
    let body = [shared, linkLines.joined(separator: "\n\n")].filter { !$0.isEmpty }.joined(separator: "\n\n")
    let whole = [note, body].filter { !$0.isEmpty }.joined(separator: "\n\n")
    if whole.utf16.count <= Limits.textChars || shared.isEmpty {
      return Outgoing(text: whole.isEmpty ? (images + files > 0 ? said : "") : clip(whole), textFile: nil)
    }
    // Too long for a message: the shared text goes as a file, the rest as the message.
    let file = Upload(name: Upload.name(nil, mime: .text, index: 0), mime: .text, data: Data(shared.utf8))
    let rest = [note, linkLines.joined(separator: "\n\n")].filter { !$0.isEmpty }.joined(separator: "\n\n")
    return Outgoing(text: rest.isEmpty ? "Shared a long text, attached." : clip(rest), textFile: file)
  }

  /// At most the hub's length, counted as JSON counts it (UTF-16).
  private static func clip(_ text: String) -> String {
    if text.utf16.count <= Limits.textChars { return text }
    var out = ""
    var units = 0
    for c in text {
      units += c.utf16.count
      if units > Limits.textChars { break }
      out.append(c)
    }
    return out
  }
}

/// The tools' inputs, as the hub takes them (AttachmentPartInput, AttachmentPutInput, ChatSendInput).
enum Calls {
  /// A piece before the last: the first starts the upload, each next one names it and the bytes sent so far.
  static func part(_ piece: Data, uploadId: String?, offset: Int) -> [String: Any] {
    guard let uploadId else { return ["dataB64": piece.base64EncodedString()] }
    return ["dataB64": piece.base64EncodedString(), "uploadId": uploadId, "offset": offset]
  }

  /// The last piece, or the whole file, which stores it.
  static func put(_ file: Upload, last: Data, uploadId: String?) -> [String: Any] {
    var input: [String: Any] = ["name": file.name, "mime": file.mime.rawValue, "dataB64": last.base64EncodedString()]
    if let uploadId { input["uploadId"] = uploadId }
    return input
  }

  /// The same requestId on a retry returns the message already sent, never a second one. `client` is where it was
  /// written, which the chat shows under it and the lead reads: each sender names its own, never its input.
  static func send(_ chat: ChatTarget, text: String, attachments: [String], requestId: String, client: Client) -> [String: Any] {
    var input: [String: Any] = [
      "projectRef": ["machineId": chat.machineId, "projectId": chat.projectId],
      "text": text,
      "clientRequestId": requestId,
      "client": client.rawValue,
    ]
    if !attachments.isEmpty { input["attachments"] = attachments }
    return input
  }

  /// A hub from before `client` named this sender refuses the input; it goes again without it, as from the app.
  static func olderHub(_ problem: Problem, client: Client) -> Bool {
    problem.code == "invalid" && problem.message.contains("`\(client.rawValue)`")
  }
}

/// Where a message was written (ChatClient in crates/fleetd-contracts/src/chat.rs), for the senders outside the app.
enum Client: String {
  case share
  case shortcuts
}
