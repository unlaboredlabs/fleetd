// Types into an app's window and scrolls it on a Mac, and reads both from the pictures the window server makes of it, so
// today's app and this one are measured the same way (`bench/probe` does this on Linux). The chat on show is the long
// one, its box to write in at the window's bottom. Needs what GitHub's Macs give a shell: the rights to press keys and
// to record the screen.
//
// `mac <picture.png> -- <program> <args…>`, one JSON line out:
// - 100 letters 100 ms apart, each from the press to the first picture on screen that has it;
// - 4 s of a trackpad's scrolling, 30 points every 16 ms, back through the chat: pictures a second that differ, the
//   longest wait between two, and the processor time of all the program's processes.
import AppKit
import CoreMedia
import ScreenCaptureKit

struct Failed: Error, CustomStringConvertible { let description: String }

let args = CommandLine.arguments
guard args.count > 3, args[2] == "--" else {
  FileHandle.standardError.write(Data("usage: mac <picture.png> -- <program> <args…>\n".utf8))
  exit(2)
}

var base = mach_timebase_info_data_t()
mach_timebase_info(&base)
func ms(_ ticks: UInt64) -> Double { Double(ticks) * Double(base.numer) / Double(base.denom) / 1e6 }

/// The program and every process it started.
func tree(_ root: pid_t) -> [pid_t] {
  var kids = [pid_t](repeating: 0, count: 256)
  let n = proc_listchildpids(root, &kids, Int32(kids.count * MemoryLayout<pid_t>.size))
  return [root] + kids.prefix(Int(max(0, n))).filter { $0 > 0 }.flatMap(tree)
}

func cpu(_ root: pid_t) -> Double {
  tree(root).reduce(0) { sum, pid in
    var used = rusage_info_v2()
    let ok = withUnsafeMutablePointer(to: &used) {
      $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V2, $0) }
    }
    return ok == 0 ? sum + ms(used.ri_user_time + used.ri_system_time) : sum
  }
}

/// Keeps what is needed of each picture: when it was on screen, and the part that is watched.
final class Watcher: NSObject, SCStreamOutput, SCStreamDelegate {
  private let lock = NSLock()
  private var area = CGRect.zero
  private var bytes: [UInt8] = []
  private var times: [UInt64] = []
  private var last: CVPixelBuffer?
  private var stopped: Error?

  func watch(_ of: CGRect) { lock.withLock { (area, bytes, times) = (of, [], []) } }
  /// The part as it is now, and when each picture that changed it was shown.
  func now() throws -> ([UInt8], [UInt64]) {
    try lock.withLock {
      if let stopped { throw stopped }
      return (bytes, times)
    }
  }
  func picture() -> CVPixelBuffer? { lock.withLock { last } }
  func stream(_ stream: SCStream, didStopWithError error: Error) { lock.withLock { stopped = error } }

  func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
    let all = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
    guard let info = all?.first, info[.status] as? Int == SCFrameStatus.complete.rawValue,
      let shown = info[.displayTime] as? UInt64, let image = buffer.imageBuffer
    else { return }
    CVPixelBufferLockBaseAddress(image, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
    lock.withLock {
      last = image
      let (row, from) = (CVPixelBufferGetBytesPerRow(image), CVPixelBufferGetBaseAddress(image)!)
      let wide = Int(area.width) * 4
      var part = [UInt8](repeating: 0, count: wide * Int(area.height))
      part.withUnsafeMutableBytes { to in
        for y in 0..<Int(area.height) {
          memcpy(to.baseAddress! + y * wide, from + (y + Int(area.minY)) * row + Int(area.minX) * 4, wide)
        }
      }
      if part != bytes {
        bytes = part
        times.append(shown)
      }
    }
  }
}

/// Columns of pixels that differ: a letter changes several, a caret two.
func columns(_ a: [UInt8], _ b: [UInt8], _ wide: Int) -> Int {
  guard a.count == b.count else { return 0 }
  var hit = [Bool](repeating: false, count: wide)
  for i in stride(from: 0, to: a.count, by: 4) where a[i] != b[i] || a[i + 1] != b[i + 1] || a[i + 2] != b[i + 2] {
    hit[i / 4 % wide] = true
  }
  return hit.filter { $0 }.count
}

let codes: [Character: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "h": 4, "x": 7, "c": 8, "v": 9, "b": 11, "w": 13, "e": 14, "o": 31, "u": 32, "p": 35, "n": 45,
  "m": 46, " ": 49,
]

func measure(_ app: Process) async throws -> String {
  let pid = app.processIdentifier
  var found: SCWindow?
  for _ in 0..<60 where found == nil {
    try await Task.sleep(for: .milliseconds(500))
    guard app.isRunning else { throw Failed(description: "the program ended") }
    let all = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true).windows
    found = all.first { $0.owningApplication?.processID == pid && $0.frame.width > 500 && $0.frame.height > 400 }
  }
  guard found != nil else { throw Failed(description: "no window") }
  // Until all of its chat has arrived.
  try await Task.sleep(for: .seconds(5))
  let here = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true).windows
  guard let window = here.first(where: { $0.windowID == found!.windowID }) else { throw Failed(description: "its window went") }
  let at = window.frame

  let set = SCStreamConfiguration()
  (set.width, set.height) = (Int(at.width), Int(at.height))
  set.minimumFrameInterval = CMTime(value: 1, timescale: 120)
  set.queueDepth = 8
  set.pixelFormat = kCVPixelFormatType_32BGRA
  set.showsCursor = false
  let watcher = Watcher()
  let stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: set, delegate: watcher)
  try stream.addStreamOutput(watcher, type: .screen, sampleHandlerQueue: DispatchQueue(label: "pictures"))
  try await stream.startCapture()

  let source = CGEventSource(stateID: .hidSystemState)
  func mouse(_ type: CGEventType, _ to: CGPoint) {
    CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: to, mouseButton: .left)?.post(tap: .cghidEventTap)
  }
  let middle = at.minX + at.width * 0.45
  let (box, chat) = (CGPoint(x: middle, y: at.maxY - 40), CGPoint(x: middle, y: at.midY))
  NSRunningApplication(processIdentifier: pid)?.activate()
  for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] { mouse(type, box) }
  try await Task.sleep(for: .seconds(1))

  let strip = CGRect(x: Int(at.width * 0.2), y: Int(at.height) - 130, width: Int(at.width * 0.5), height: 130)
  watcher.watch(strip)
  var waits: [Double] = []
  var missed = 0
  for (n, letter) in "a cow moved some deep snow and a hen saw some ax become a dune ".cycled(110).enumerated() {
    let (before, _) = try watcher.now()
    let from = mach_absolute_time()
    for down in [true, false] {
      CGEvent(keyboardEventSource: source, virtualKey: codes[letter]!, keyDown: down)?.post(tap: .cghidEventTap)
    }
    var wait: Double?
    while ms(mach_absolute_time() - from) < 100 {
      try await Task.sleep(for: .milliseconds(1))
      let (now, times) = try watcher.now()
      if wait == nil, let shown = times.last, shown > from, columns(before, now, Int(strip.width)) >= 5 { wait = ms(shown - from) }
    }
    // A space moves only the caret, which also blinks: its wait isn't counted. Ten letters warm it up.
    if letter != " ", n >= 10 {
      missed += wait == nil ? 1 : 0
      waits.append(wait ?? 100)
    }
  }
  waits.sort()
  func part(_ q: Double) -> Double { waits[Int((Double(waits.count - 1) * q).rounded())] }

  mouse(.mouseMoved, chat)
  try await Task.sleep(for: .seconds(1))
  watcher.watch(CGRect(x: Int(at.width * 0.25), y: 120, width: Int(at.width * 0.4), height: Int(at.height) - 280))
  try await Task.sleep(for: .milliseconds(200))
  let (used, from) = (cpu(pid), mach_absolute_time())
  while ms(mach_absolute_time() - from) < 4000 {
    if let turn = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: 30, wheel2: 0, wheel3: 0) {
      turn.location = chat
      turn.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
      turn.post(tap: .cghidEventTap)
    }
    try await Task.sleep(for: .milliseconds(16))
  }
  let (to, spent) = (mach_absolute_time(), cpu(pid) - used)
  let shown = try watcher.now().1.filter { $0 > from && $0 <= to }.map(ms)
  let worst = zip(shown.dropFirst(), shown).map { $0 - $1 }.max() ?? 0
  if let picture = watcher.picture() {
    let image = CIImage(cvPixelBuffer: picture)
    try CIContext().writePNGRepresentation(of: image, to: URL(fileURLWithPath: args[1]), format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
  }
  try await stream.stopCapture()
  let out: [(String, Double)] = [
    ("width", at.width), ("height", at.height), ("keyP50Ms", part(0.5)), ("keyP95Ms", part(0.95)), ("keyMaxMs", part(1)),
    ("keysMissed", Double(missed)), ("scrollFps", Double(shown.count) / (ms(to - from) / 1000)), ("scrollWorstMs", worst),
    ("scrollCpuPercent", spent / ms(to - from) * 100),
  ]
  return "{" + out.map { "\"\($0)\":\(String(format: "%.1f", $1))" }.joined(separator: ",") + "}"
}

extension String {
  func cycled(_ n: Int) -> [Character] { let all = Array(self); return (0..<n).map { all[$0 % all.count] } }
}

/// Ends it and waits until it is gone, as the next start of today's app ends at once while another still runs.
func end(_ app: Process) async {
  app.terminate()
  for _ in 0..<500 where app.isRunning { try? await Task.sleep(for: .milliseconds(20)) }
  if app.isRunning { kill(app.processIdentifier, SIGKILL) }
}

let app = Process()
app.executableURL = URL(fileURLWithPath: args[3])
app.arguments = Array(args.dropFirst(4))
(app.standardOutput, app.standardError, app.standardInput) = (FileHandle.nullDevice, FileHandle.nullDevice, FileHandle.nullDevice)
_ = NSApplication.shared
try app.run()
do {
  print(try await measure(app))
  await end(app)
} catch {
  await end(app)
  FileHandle.standardError.write(Data("\(error) (keys \(CGPreflightPostEventAccess()), screen \(CGPreflightScreenCaptureAccess()))\n".utf8))
  exit(1)
}
