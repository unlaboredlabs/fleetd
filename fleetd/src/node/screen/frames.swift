// fleetd-frames: a screen of the agents' Mac as live frames, for the node (src/node/screen/mac_frames.ts). It reads
// the screen only when it changes and sends each change as a JPEG or as H.264 from the Mac's hardware encoder
// (VideoToolbox), at most `fps` a second, a keyframe at least every KEY_SECONDS so a recording of it seeks.
//
//   fleetd-frames sim <device set> <udid>    an iOS simulator's display: its framebuffer's IOSurface (CoreSimulator,
//                                            loaded at run time), looked at every few ms and read when its seed moves,
//                                            turned upright as its UI is (the framebuffer lies as the panel does: an
//                                            iPhone Duo's open inner panel holds a landscape UI sideways); of a
//                                            foldable's two panels, the one the node names (`panel`), else the one that
//                                            changed last (the lit one)
//   fleetd-frames screen                     the Mac's main display through ScreenCaptureKit, which sends a frame only
//                                            when something on it changed
//   fleetd-frames phone <udid> [<name>]      a real iPhone's screen over its USB cable, as QuickTime shows it: iOS
//                                            devices' screen-capture devices (CoreMediaIO's, hidden until a process
//                                            asks for them) through AVFoundation, which sends a frame as the screen
//                                            changes (none while it is still); the one whose id is the UDID, else the
//                                            one named `name`, else the only one there. It ends when the phone's screen
//                                            goes (unplugged), or if none comes within PHONE_WAIT seconds
//   fleetd-frames camera [ask]               whether macOS lets the phone's capture use the camera: `authorized`,
//                                            `denied`, `restricted` or `undetermined` on stdout (`ask`: asks first,
//                                            macOS's prompt at the Mac, and says the answer)
//
// macOS counts an iPhone's screen as a camera: its capture needs the Camera permission, which the node can't hold (its
// hardened runtime has no camera entitlement and it has no Info.plist to say why it asks). So `phone` and `camera` run
// the helper as its own responsible process (it starts itself again, disclaimed), asking under its own name with the
// reason in the Info.plist built into it (mac_frames.ts ensureHelper). macOS keys that grant to the helper's build: a
// new build of it asks again.
//
// Each frame on stdout: a 28-byte header, little-endian: kind (u8: 1 JPEG, 2 H.264 access unit, Annex B, 3 a word
// from the helper in UTF-8), key (u8: 1 for a keyframe or a JPEG), 2 bytes unused, the screen's own size (u32 width,
// u32 height: input coordinates are in it; a simulator's upright), the picture's size (u32, u32), the payload's length
// (u32), a sequence number (u32); then the payload.
// Commands on stdin, one a line: `jpeg`, `h264` or `both` (what frames are, from the next on; JPEG at first; `both` is
// H.264, and JPEG beside it at JPEG_FPS at most for watchers that take only JPEG), `key` (the next H.264 frame is a
// keyframe), `still` (a JPEG of the screen now, changed or not), `kbps <n>` (the H.264 bit rate), `fps <n>`, `side <n>`
// (the picture's longer side at most), `panel <name>` (a simulator's display to show, by CoreSimulator's name:
// `primary`, an iPhone Duo's inner `primary-1`; `panel -` the one that changed last). stdin closing ends it.
//
// A simulator's helper says which display it shows, each time that changes: a word `display <name> <orientation>
// <width> <height>` (UIDeviceOrientation: 1 portrait, 2 upside down, 3 landscape left, 4 landscape right; the upright
// size in pixels). It also takes a person's input straight into the simulator's HID service (dtuhidd), as
// Simulator.app's own does: a word `input` says it can from then on, `noinput <why>` that it can't (the node then sends
// input through agent-device). `touch down|move|up|cancel <x> <y> <edge>` moves one finger, in the upright screen's pixels
// (`edge` 0, or 1 top, 2 left, 3 bottom, 4 right for a touch that starts at that edge: the system's edge gestures; a
// down's holds until its finger lifts), on the display shown, `keyboard <usage> down|up` a key (a USB HID keyboard
// usage), `button home` presses the home button.
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import AVFoundation
import CoreMediaIO
import ImageIO
import IOSurface
import ScreenCaptureKit
import VideoToolbox
import XPC

/// The helper started again as its own responsible process (disclaimForCamera), while this one waits for it.
var disclaimed: pid_t = 0
disclaimForCamera()
setvbuf(stdout, nil, _IOFBF, 1 << 20)

func fail(_ why: String) -> Never {
  FileHandle.standardError.write("fleetd-frames: \(why)\n".data(using: .utf8)!)
  exit(1)
}

/// What the node asked for, changed by stdin's commands.
final class Wants {
  private let lock = NSLock()
  private var _h264 = false
  private var _jpeg = true
  private var _key = true
  private var _still = true
  private var _kbps = 2500
  private var _fps = 30.0
  private var _side = 1280
  private var _panel: String?
  func read<T>(_ f: (Wants) -> T) -> T { lock.lock(); defer { lock.unlock() }; return f(self) }
  var h264: Bool { read { $0._h264 } }
  /// JPEG beside H.264, for watchers that take only JPEG.
  var jpeg: Bool { read { $0._jpeg } }
  var kbps: Int { read { $0._kbps } }
  var fps: Double { read { $0._fps } }
  var side: Int { read { $0._side } }
  /// The display the node names to show (a foldable's lit panel, by its CoreSimulator name), if it does.
  var panel: String? { read { $0._panel } }
  /// Whether a still waits, without taking it (send takes it).
  var stillWaiting: Bool { read { $0._still } }
  /// Whether an H.264 keyframe waits, without taking it (encode takes it once VideoToolbox is ready).
  var keyWaiting: Bool { read { $0._key } }
  /// Whether the next H.264 frame must be a keyframe, once.
  func takeKey() -> Bool { lock.lock(); defer { lock.unlock() }; let k = _key; _key = false; return k }
  func takeStill() -> Bool { lock.lock(); defer { lock.unlock() }; let s = _still; _still = false; return s }
  func command(_ line: String) {
    let parts = line.split(separator: " ")
    guard let word = parts.first else { return }
    let n = parts.count > 1 ? Double(parts[1]) : nil
    lock.lock(); defer { lock.unlock() }
    switch word {
    case "jpeg": _h264 = false; _jpeg = true
    case "h264", "both":
      if !_h264 { _h264 = true; _key = true }
      _jpeg = word == "both"
    case "key": _key = true
    case "still": _still = true
    case "kbps": if let n, n >= 50 { _kbps = Int(n) }
    case "fps": if let n, n >= 1 { _fps = min(n, 60) }
    case "side": if let n, n >= 64 { _side = Int(n) }
    case "panel": _panel = parts.count > 1 && parts[1] != "-" ? String(parts[1]) : nil
    default: break
    }
  }
}

let wants = Wants()
let commandLock = NSLock()
var _onCommand: () -> Void = {}
func setOnCommand(_ fn: @escaping () -> Void) {
  commandLock.lock()
  _onCommand = fn
  commandLock.unlock()
}
func fireOnCommand() {
  commandLock.lock()
  let fn = _onCommand
  commandLock.unlock()
  fn()
}
/// A person's input (`touch`, `keyboard`, `button`), on the thread that reads stdin, so it goes in the order it came.
var onInput: (_ words: [Substring]) -> Void = { _ in }
if CommandLine.arguments.dropFirst().first != "camera" {
  Thread.detachNewThread { readCommands() }
}
func readCommands() {
  while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    let words = trimmed.split(separator: " ")
    if let first = words.first, ["touch", "keyboard", "button"].contains(first) {
      onInput(words)
      continue
    }
    wants.command(trimmed)
    fireOnCommand()
  }
  exit(0)
}

let out = DispatchQueue(label: "out")
var seq: UInt32 = 0
func emit(kind: UInt8, key: Bool, screen: (Int, Int), picture: (Int, Int), _ payload: Data) {
  out.sync {
    seq &+= 1
    var head = Data(count: 28)
    head.withUnsafeMutableBytes { b in
      b[0] = kind
      b[1] = key ? 1 : 0
      for (i, v) in [UInt32(screen.0), UInt32(screen.1), UInt32(picture.0), UInt32(picture.1), UInt32(payload.count), seq].enumerated() {
        b.storeBytes(of: v.littleEndian, toByteOffset: 4 + i * 4, as: UInt32.self)
      }
    }
    head.withUnsafeBytes { _ = fwrite($0.baseAddress, 1, 28, stdout) }
    payload.withUnsafeBytes { _ = fwrite($0.baseAddress, 1, payload.count, stdout) }
    fflush(stdout)
  }
}

/// A word to the node (kind 3): `input`, `noinput <why>`.
func tell(_ word: String) {
  emit(kind: 3, key: false, screen: (0, 0), picture: (0, 0), Data(word.utf8))
}

/// The picture's size for a screen of `w` x `h`: its longer side `side` at most, even numbers (H.264 needs them).
func fitted(_ w: Int, _ h: Int, _ side: Int) -> (Int, Int) {
  let s = min(1.0, Double(side) / Double(max(w, h)))
  return (max(2, Int((Double(w) * s) / 2) * 2), max(2, Int((Double(h) * s) / 2) * 2))
}

let ciLock = NSLock()
var _ci: CIContext?
func ciContext() -> CIContext {
  ciLock.lock(); defer { ciLock.unlock() }
  if let c = _ci { return c }
  let c = CIContext(options: [.cacheIntermediates: false])
  _ci = c
  return c
}
let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

/// How often a keyframe comes at least, in seconds of the screen's time: a recording's seek decodes from the one before.
let KEY_SECONDS = 2

/// `image` turned upright (`turn`, as an EXIF orientation says how the stored picture lies) and scaled to `size`, its
/// origin at 0,0.
func upright(_ image: CIImage, _ turn: CGImagePropertyOrientation, _ size: (Int, Int)) -> CIImage {
  let turned = image.oriented(turn)
  let moved = turned.transformed(by: CGAffineTransform(translationX: -turned.extent.minX, y: -turned.extent.minY))
  return moved.transformed(by: CGAffineTransform(scaleX: CGFloat(size.0) / moved.extent.width, y: CGFloat(size.1) / moved.extent.height))
}

var jpegScaler: VTPixelTransferSession?
var jpegPool: CVPixelBufferPool?
var jpegPoolSize = (0, 0)

/// Fast JPEG encode without initializing Metal CIContext when upright (`turn == .up`): hardware scale into BGRA +
/// ImageIO JPEG (~15 ms cold instead of ~150 ms with CIContext). Falls back to CoreImage when rotated.
func jpeg(_ pixels: CVPixelBuffer, _ turn: CGImagePropertyOrientation, _ size: (Int, Int)) -> Data? {
  if turn == .up {
    if jpegScaler == nil { VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &jpegScaler) }
    if jpegPool == nil || jpegPoolSize != size {
      var p: CVPixelBufferPool?
      let attrs: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey: size.0, kCVPixelBufferHeightKey: size.1,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
      ]
      CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &p)
      jpegPool = p
      jpegPoolSize = size
    }
    var scaled: CVPixelBuffer?
    if let scaler = jpegScaler, let pool = jpegPool,
      CVPixelBufferPoolCreatePixelBuffer(nil, pool, &scaled) == kCVReturnSuccess,
      let scaled,
      VTPixelTransferSessionTransferImage(scaler, from: pixels, to: scaled) == noErr
    {
      var cg: CGImage?
      if VTCreateCGImageFromCVPixelBuffer(scaled, options: nil, imageOut: &cg) == noErr, let cg {
        let out = NSMutableData()
        if let dest = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) {
          CGImageDestinationAddImage(dest, cg, [kCGImageDestinationLossyCompressionQuality: 0.7] as CFDictionary)
          if CGImageDestinationFinalize(dest) { return out as Data }
        }
      }
    }
  }
  return ciContext().jpegRepresentation(of: upright(CIImage(cvPixelBuffer: pixels), turn, size), colorSpace: srgb, options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.7])
}

/// H.264 from VideoToolbox: low-latency rate control, no frame reordering, a keyframe only when asked.
/// Prepares its VTCompressionSession asynchronously so first-frame JPEG never blocks ~2.2 s on VideoToolbox init.
final class Encoder {
  private let stateLock = NSLock()
  private let vtQueue = DispatchQueue(label: "vt-init")
  private var session: VTCompressionSession?
  private var size = (0, 0)
  private var preparing: (Int, Int)?
  private var generation = 0
  private var kbps = 0
  private var scaler: VTPixelTransferSession?
  private var pool: CVPixelBufferPool?

  /// Whether VideoToolbox is already prepared for `screen`'s fitted size.
  func isReady(for screen: (Int, Int)) -> Bool {
    let want = fitted(screen.0, screen.1, wants.side)
    stateLock.lock(); defer { stateLock.unlock() }
    return session != nil && pool != nil && size == want
  }

  /// Starts preparing a VideoToolbox session for `want` in the background if not already ready or preparing.
  func warm(_ want: (Int, Int)) {
    stateLock.lock()
    if (session != nil && size == want) || (preparing.map { $0 == want } ?? false) {
      stateLock.unlock()
      return
    }
    preparing = want
    generation &+= 1
    let gen = generation
    let fps = wants.fps
    stateLock.unlock()

    vtQueue.async { [weak self] in
      guard let self else { return }
      let spec: [CFString: Any] = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true]
      var s: VTCompressionSession?
      let made = VTCompressionSessionCreate(
        allocator: nil, width: Int32(want.0), height: Int32(want.1), codecType: kCMVideoCodecType_H264,
        encoderSpecification: spec as CFDictionary, imageBufferAttributes: nil, compressedDataAllocator: nil,
        outputCallback: nil, refcon: nil, compressionSessionOut: &s)
      guard made == noErr, let s else { fail("VideoToolbox made no H.264 encoder (\(made))") }
      VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
      VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Main_AutoLevel)
      VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
      // A keyframe at least every KEY_SECONDS of the screen's time, so a recording seeks from one close by.
      VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: 100_000 as CFNumber)
      VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: KEY_SECONDS as CFNumber)
      VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
      VTCompressionSessionPrepareToEncodeFrames(s)
      var p: CVPixelBufferPool?
      let attrs: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        kCVPixelBufferWidthKey: want.0, kCVPixelBufferHeightKey: want.1,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
      ]
      CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &p)

      self.stateLock.lock()
      if gen != self.generation {
        self.stateLock.unlock()
        VTCompressionSessionInvalidate(s)
        return
      }
      if let old = self.session { VTCompressionSessionInvalidate(old) }
      self.session = s
      self.pool = p
      self.size = want
      self.kbps = 0
      self.preparing = nil
      self.stateLock.unlock()
      wants.command("key")
      fireOnCommand()
    }
  }

  /// Encodes `pixels` if VideoToolbox is ready for its fitted size; else kicks off background warmup and returns false.
  func encode(_ pixels: CVPixelBuffer, turn: CGImagePropertyOrientation, screen: (Int, Int), at: CMTime) -> Bool {
    let want = fitted(screen.0, screen.1, wants.side)
    stateLock.lock()
    let s = session
    let p = pool
    let ready = s != nil && p != nil && want == size
    let curKbps = kbps
    stateLock.unlock()
    if !ready {
      warm(want)
      return false
    }
    guard let session = s, let pool = p else { return false }
    let key = wants.takeKey()
    let targetKbps = wants.kbps
    if curKbps != targetKbps {
      stateLock.lock(); kbps = targetKbps; stateLock.unlock()
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: (targetKbps * 1000) as CFNumber)
    }
    // The picture at its size, in the encoder's own format: scaled by the hardware, or turned upright and scaled on the
    // GPU (Core Image) when the screen's UI is turned against its framebuffer.
    var into: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, pool, &into)
    guard let into else { return false }
    if turn == .up {
      if scaler == nil { VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &scaler) }
      guard let scaler, VTPixelTransferSessionTransferImage(scaler, from: pixels, to: into) == noErr else { return false }
    } else {
      ciContext().render(upright(CIImage(cvPixelBuffer: pixels), turn, want), to: into, bounds: CGRect(x: 0, y: 0, width: want.0, height: want.1), colorSpace: srgb)
    }
    let props = key ? [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary : nil
    VTCompressionSessionEncodeFrame(session, imageBuffer: into, presentationTimeStamp: at, duration: .invalid, frameProperties: props, infoFlagsOut: nil) { status, _, sample in
      guard status == noErr, let sample, let data = annexB(sample) else { return }
      emit(kind: 2, key: data.key, screen: screen, picture: want, data.bytes)
    }
    return true
  }
}

/// A sample's access unit as Annex B, its parameter sets first on a keyframe.
func annexB(_ sample: CMSampleBuffer) -> (bytes: Data, key: Bool)? {
  guard let block = CMSampleBufferGetDataBuffer(sample), let format = CMSampleBufferGetFormatDescription(sample) else { return nil }
  let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
  let key = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
  let start: [UInt8] = [0, 0, 0, 1]
  var out = Data()
  if key {
    var count = 0
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
    for i in 0..<count {
      var p: UnsafePointer<UInt8>?
      var n = 0
      CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: i, parameterSetPointerOut: &p, parameterSetSizeOut: &n, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
      if let p { out.append(contentsOf: start); out.append(p, count: n) }
    }
  }
  var length = 0
  var base: UnsafeMutablePointer<CChar>?
  guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &base) == noErr, let base else { return nil }
  var at = 0
  while at + 4 <= length {
    let raw = UnsafeRawPointer(base + at)
    let n = Int(UInt32(bigEndian: raw.loadUnaligned(as: UInt32.self)))
    at += 4
    guard at + n <= length else { break }
    out.append(contentsOf: start)
    out.append(Data(bytes: raw + 4, count: n))
    at += n
  }
  return (out, key)
}

let encoder = Encoder()
let clock = Date()
var lastSent = 0.0
var lastJpeg = -1.0
/// A change the JPEG watchers haven't had yet: beside H.264, JPEG comes at its own lower rate.
var jpegOwed = false
/// JPEG's frames a second at most beside H.264 (a phone-sized picture is ~40-100 KB).
let JPEG_FPS = 20.0

let sending = NSLock()

/// One look at the screen (`changed`: it changed since the last that went): an H.264 frame of it if one is due (the
/// fps), a JPEG if one is due or a still is asked for. False if the change wasn't sent, for the caller to look again.
@discardableResult
func send(_ pixels: CVPixelBuffer, screen: (Int, Int), turn: CGImagePropertyOrientation = .up, changed: Bool = true) -> Bool {
  sending.lock()
  defer { sending.unlock() }
  let now = Date().timeIntervalSince(clock)
  let h264 = wants.h264
  let pictures = !h264 || wants.jpeg
  let still = wants.stillWaiting
  let keyReady = h264 && wants.keyWaiting && encoder.isReady(for: screen)
  let videoDue = h264 && (changed || still || keyReady) && (keyReady || now - lastSent >= 1.0 / wants.fps - 0.002)
  let jpegDue = still || (pictures && (changed || jpegOwed) && now - lastJpeg >= (h264 ? 1.0 / JPEG_FPS : 1.0 / wants.fps) - 0.002)
  if changed && pictures && !jpegDue { jpegOwed = true }
  // A still is a new watcher's first picture: emit it immediately before VideoToolbox so the viewer sees a frame right away.
  if still && h264 { wants.command("key") }
  var sentJpeg = false
  if jpegDue {
    _ = wants.takeStill()
    lastJpeg = now
    jpegOwed = false
    if !h264 { lastSent = now }
    let size = fitted(screen.0, screen.1, wants.side)
    if let data = jpeg(pixels, turn, size) {
      emit(kind: 1, key: true, screen: screen, picture: size, data)
      sentJpeg = true
    }
  }
  var sentVideo = false
  if videoDue {
    if encoder.encode(pixels, turn: turn, screen: screen, at: CMTime(seconds: now, preferredTimescale: 1000)) {
      lastSent = now
      sentVideo = true
    } else if !sentJpeg && (still || (changed && now - lastJpeg >= 1.0 / JPEG_FPS - 0.002)) {
      // VideoToolbox is still warming up on a background thread: stream JPEG frames meanwhile so the screen stays live.
      lastJpeg = now
      lastSent = now
      let size = fitted(screen.0, screen.1, wants.side)
      if let data = jpeg(pixels, turn, size) {
        emit(kind: 1, key: true, screen: screen, picture: size, data)
        sentJpeg = true
      }
    }
  }
  return !changed || (h264 ? (sentVideo || sentJpeg) : jpegDue)
}

/// Whether a JPEG is owed and due now.
func jpegDueNow() -> Bool {
  sending.lock()
  defer { sending.unlock() }
  return jpegOwed && Date().timeIntervalSince(clock) - lastJpeg >= 1.0 / JPEG_FPS - 0.002
}

/// How long until a frame is due again: uses `JPEG_FPS` while VideoToolbox warms up, with a small floor so `later()`
/// never busy-loops if an encode fails transiently.
func untilDue(for screen: (Int, Int)) -> Double {
  sending.lock()
  let now = Date().timeIntervalSince(clock)
  let warming = wants.h264 && !encoder.isReady(for: screen)
  let due = warming ? lastJpeg + 1.0 / JPEG_FPS : lastSent + 1.0 / wants.fps
  sending.unlock()
  return max(0.005, due - now)
}

// MARK: an iOS simulator's framebuffer

/// One of a simulator's displays: its framebuffer, and what CoreSimulator says of its screen (`screenProperties`):
/// its name (`primary`, a foldable's inner `primary-1`), its id (input names it) and how its UI is turned.
struct Panel {
  let surface: IOSurfaceRef
  let name: String
  let id: UInt64
  /// UIDeviceOrientation: 1 portrait, 2 upside down, 3 landscape left, 4 landscape right (0: not said).
  var orientation: Int
}

/// How a panel's framebuffer turns to be upright as its UI is: an EXIF orientation of the stored picture.
func turnOf(_ orientation: Int) -> CGImagePropertyOrientation {
  switch orientation {
  case 2: return .down
  case 3: return .right
  case 4: return .left
  default: return .up
  }
}

/// The screen's upright size for a framebuffer of `w` x `h` turned `turn`.
func uprightSize(_ w: Int, _ h: Int, _ turn: CGImagePropertyOrientation) -> (Int, Int) {
  turn == .left || turn == .right ? (h, w) : (w, h)
}

/// A point of the upright picture (0...1 each way) as a point of the framebuffer, which input takes.
func framebufferPoint(_ x: Double, _ y: Double, _ turn: CGImagePropertyOrientation) -> (Double, Double) {
  switch turn {
  case .right: return (y, 1 - x)
  case .left: return (1 - y, x)
  case .down: return (1 - x, 1 - y)
  default: return (x, y)
  }
}

/// An edge of the upright picture (1 top, 2 left, 3 bottom, 4 right) as the framebuffer's.
func framebufferEdge(_ edge: UInt64, _ turn: CGImagePropertyOrientation) -> UInt64 {
  guard (1...4).contains(edge) else { return edge }
  // Each edge in turn going clockwise round the picture, and how many steps the framebuffer's lies behind.
  let clockwise: [UInt64] = [1, 4, 3, 2]
  let steps: Int
  switch turn {
  case .right: steps = 3
  case .left: steps = 1
  case .down: steps = 2
  default: steps = 0
  }
  return clockwise[(clockwise.firstIndex(of: edge)! + steps) % 4]
}

func simulator(set: String, udid: String) -> Never {
  guard dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW) != nil else { fail("no CoreSimulator") }
  let developer = xcodeDeveloperDir()
  guard let contextClass = NSClassFromString("SimServiceContext") as? NSObject.Type else { fail("CoreSimulator has no SimServiceContext") }
  let shared = NSSelectorFromString("sharedServiceContextForDeveloperDir:error:")
  guard let context = contextClass.perform(shared, with: developer, with: nil)?.takeUnretainedValue() as? NSObject else { fail("no simulator service") }
  guard let deviceSet = context.perform(NSSelectorFromString("deviceSetWithPath:error:"), with: set, with: nil)?.takeUnretainedValue() as? NSObject else { fail("no device set at \(set)") }
  guard let devices = deviceSet.value(forKey: "devices") as? [NSObject],
    let device = devices.first(where: { ($0.value(forKey: "UDID") as? NSUUID)?.uuidString == udid.uppercased() })
  else { fail("no simulator \(udid) in \(set)") }
  let renderable = NSProtocolFromString("SimDisplayIOSurfaceRenderable")
  let hid = Hid(device: device)
  onInput = { hid.input($0) }
  Thread.detachNewThread { hid.connect() }

  /// What CoreSimulator says of a display's screen (`screenProperties`, a proxy: its getters, not key-value coding).
  func screen(_ descriptor: NSObject) -> (name: String, id: UInt64, orientation: Int)? {
    typealias IntGetter = @convention(c) (AnyObject, Selector) -> Int
    guard descriptor.responds(to: NSSelectorFromString("screenProperties")),
      let props = descriptor.perform(NSSelectorFromString("screenProperties"))?.takeUnretainedValue() as? NSObject
    else { return nil }
    func int(_ name: String) -> Int {
      let sel = NSSelectorFromString(name)
      guard props.responds(to: sel) else { return 0 }
      return unsafeBitCast(props.method(for: sel), to: IntGetter.self)(props, sel)
    }
    let name = props.responds(to: NSSelectorFromString("deviceName")) ? props.perform(NSSelectorFromString("deviceName"))?.takeUnretainedValue() as? String : nil
    return (name ?? "", UInt64(truncatingIfNeeded: int("screenID") & 0xffff_ffff), int("uiOrientation") & 0xffff_ffff)
  }

  /// The device's displays now, each with its framebuffer: a rotation or a restart of the display may replace one. A
  /// foldable phone has two panels.
  func panels() -> [Panel] {
    guard let io = device.perform(NSSelectorFromString("io"))?.takeUnretainedValue() as? NSObject,
      let ports = io.value(forKey: "ioPorts") as? [NSObject]
    else { return [] }
    var found: [Panel] = []
    for port in ports {
      guard let d = port.perform(NSSelectorFromString("descriptor"))?.takeUnretainedValue() as? NSObject else { continue }
      if let renderable, !d.conforms(to: renderable) { continue }
      for name in ["framebufferSurface", "ioSurface"] where d.responds(to: NSSelectorFromString(name)) {
        guard let s = d.perform(NSSelectorFromString(name))?.takeUnretainedValue() else { continue }
        let said = screen(d)
        found.append(Panel(surface: unsafeBitCast(s, to: IOSurfaceRef.self), name: said?.name ?? "", id: said?.id ?? 0, orientation: said?.orientation ?? 0))
        break
      }
    }
    return found
  }

  // Each panel's seed as last seen. The one shown is the one the node names (`panel`, a foldable's pose), else the one
  // that changed last (the lit one: a dark panel never changes), the largest until any has.
  var seeds: [UInt32] = []
  var all: [Panel] = []
  var shown: Int?
  var shownSeed: UInt32 = 0
  var lastLook = -1.0
  var lastTold = ""
  let wake = DispatchSemaphore(value: 0)
  setOnCommand { wake.signal() }
  while true {
    // Four times a second the displays again: a replaced framebuffer, a turned UI. Between, only their seeds.
    let now = Date().timeIntervalSince(clock)
    let named = wants.panel
    if all.isEmpty || now - lastLook > 0.25 || (named != nil && shown.map({ all[$0].name }) != named) {
      let next = panels()
      if next.map({ IOSurfaceGetID($0.surface) }) != all.map({ IOSurfaceGetID($0.surface) }) {
        seeds = next.map { IOSurfaceGetSeed($0.surface) }
        shown = next.indices.max { IOSurfaceGetWidth(next[$0].surface) * IOSurfaceGetHeight(next[$0].surface) < IOSurfaceGetWidth(next[$1].surface) * IOSurfaceGetHeight(next[$1].surface) }
        shownSeed = 0
      }
      // Turned: the picture turns with the panel's next frame, drawn as it now lies (the frame before is still the old
      // way round: turned now, it would show sideways for a moment).
      all = next
      if let named, let i = all.firstIndex(where: { $0.name == named }), i != shown { shown = i; shownSeed = 0 }
      lastLook = now
    }
    for (i, p) in all.enumerated() {
      let seed = IOSurfaceGetSeed(p.surface)
      if seed != seeds[i] {
        seeds[i] = seed
        if named == nil && shown != i { shown = i; shownSeed = 0 }
      }
    }
    if let i = shown {
      let p = all[i]
      let s = p.surface
      let turn = turnOf(p.orientation)
      let screen = uprightSize(IOSurfaceGetWidth(s), IOSurfaceGetHeight(s), turn)
      hid.target(screen: screen, turn: turn, id: p.id)
      // The node hears which display shows and how it is turned, each time that changes.
      let told = "display \(p.name.isEmpty ? "-" : p.name) \(p.orientation) \(screen.0) \(screen.1)"
      if told != lastTold { lastTold = told; tell(told) }
      let seed = IOSurfaceGetSeed(s)
      // A change that isn't due yet waits for its time: seen only once it is sent, so the last one always goes.
      if seed != shownSeed || wants.stillWaiting || (wants.h264 && wants.keyWaiting && encoder.isReady(for: screen)) || jpegDueNow() {
        var pixels: Unmanaged<CVPixelBuffer>?
        if CVPixelBufferCreateWithIOSurface(nil, s, nil, &pixels) == kCVReturnSuccess, let px = pixels?.takeRetainedValue(),
          send(px, screen: screen, turn: turn, changed: seed != shownSeed)
        {
          shownSeed = seed
        }
      }
    }
    _ = wake.wait(timeout: .now() + .milliseconds(8))
  }
}

/// A person's input, straight into the simulator's HID service: dtuhidd's digitizer, which Xcode 27's CoreSimulator
/// starts in each device (it drops the older Indigo messages), over the XPC connection CoreSimulator vends into the
/// device, as Simulator.app and idb do. A tap lands within a frame or two of the touch, where agent-device takes a
/// process and an XCTest round trip (0.4-0.9 s).
final class Hid {
  static let service = "com.apple.coredevice.feature.remote.hid.digitizer"
  private let device: NSObject
  private let lock = NSLock()
  private var connection: xpc_connection_t?
  private var _screen = (0, 0)
  private var turn = CGImagePropertyOrientation.up
  /// The shown display's screen id: dtuhidd's `target` for a touch (0 is the first display, which a foldable's inner
  /// panel isn't).
  private var display: UInt64 = 0
  /// Whether a finger is down, as dtuhidd knows it: a connection it dropped loses the finger.
  private var down = false
  /// The edge the finger down started at: every contact of an edge gesture carries it, or iOS ignores it.
  private var edge: UInt64 = 0

  init(device: NSObject) { self.device = device }

  /// The shown display: its upright size (touches come in its pixels), how its framebuffer turns to be upright, and
  /// its screen id.
  func target(screen: (Int, Int), turn: CGImagePropertyOrientation, id: UInt64) {
    lock.lock()
    _screen = screen
    self.turn = turn
    display = id
    lock.unlock()
  }

  /// Connects and waits for dtuhidd to answer, then says `input`. It starts on demand, and one that started before the
  /// device's display was up dies and is held back by launchd for a few seconds: so a few tries.
  func connect() {
    var why = "dtuhidd did not answer"
    let waits: [Double] = [0.25, 0.5, 1.0, 2.0]
    for attempt in 0..<5 {
      if attempt > 0 { Thread.sleep(forTimeInterval: waits[min(attempt - 1, waits.count - 1)]) }
      guard let c = open(&why) else { continue }
      let answered = DispatchSemaphore(value: 0)
      var ok = false
      xpc_connection_send_message_with_reply(c, message("IndigoKeyboardButtonEvent", barrier: true) { p in
        // Usage 0 is no key: the guest sees nothing.
        xpc_dictionary_set_uint64(p, "usageCode", 0)
        xpc_dictionary_set_uint64(p, "state", 2)
      }, DispatchQueue.global()) { reply in
        ok = xpc_get_type(reply) != XPC_TYPE_ERROR
        answered.signal()
      }
      if answered.wait(timeout: .now() + 4) == .success, ok {
        // The device opens for it just after its answer.
        Thread.sleep(forTimeInterval: 0.05)
        lock.lock(); connection = c; lock.unlock()
        return tell("input")
      }
      xpc_connection_cancel(c)
      why = "dtuhidd did not answer"
    }
    tell("noinput \(why)")
  }

  /// The connection to the device's dtuhidd, made from the service's port in the device's own namespace.
  private func open(_ why: inout String) -> xpc_connection_t? {
    typealias Lookup = @convention(c) (AnyObject, Selector, NSString, UnsafeMutablePointer<NSError?>?) -> mach_port_t
    typealias EndpointFromPort = @convention(c) (mach_port_t, UInt64, UInt64) -> Unmanaged<AnyObject>?
    typealias ConnectionFromEndpoint = @convention(c) (xpc_object_t) -> Unmanaged<AnyObject>?
    typealias EnableSim2Host = @convention(c) (xpc_connection_t) -> Void
    let lookup = NSSelectorFromString("lookup:error:")
    guard device.responds(to: lookup) else { why = "CoreSimulator has no service lookup"; return nil }
    let here = dlopen(nil, RTLD_NOW)
    guard let fromPort = dlsym(here, "xpc_endpoint_create_mach_port_4sim"), let fromEndpoint = dlsym(here, "xpc_connection_create_from_endpoint"),
      let sim2host = dlsym(here, "xpc_connection_enable_sim2host_4sim")
    else { why = "no simulator XPC in this macOS"; return nil }
    var error: NSError?
    let port = unsafeBitCast(device.method(for: lookup), to: Lookup.self)(device, lookup, Hid.service as NSString, &error)
    guard port != MACH_PORT_NULL else { why = "no \(Hid.service) in the simulator (\(error?.localizedDescription ?? "no port"))"; return nil }
    guard let endpoint = unsafeBitCast(fromPort, to: EndpointFromPort.self)(port, 0, 0)?.takeRetainedValue() as? xpc_object_t,
      let c = unsafeBitCast(fromEndpoint, to: ConnectionFromEndpoint.self)(endpoint)?.takeRetainedValue() as? xpc_connection_t
    else { why = "no connection to dtuhidd"; return nil }
    // Without it dtuhidd sees the connection but never a message.
    unsafeBitCast(sim2host, to: EnableSim2Host.self)(c)
    xpc_connection_set_target_queue(c, DispatchQueue(label: "hid"))
    xpc_connection_set_event_handler(c) { [weak self] event in
      guard let self, xpc_get_type(event) == XPC_TYPE_ERROR else { return }
      self.lock.lock()
      // Interrupted: the next message reconnects, but the finger is gone. Invalid: no more input this way.
      self.down = false
      let lost = event === XPC_ERROR_CONNECTION_INVALID && self.connection != nil
      if lost { self.connection = nil }
      self.lock.unlock()
      if lost { tell("noinput dtuhidd's connection ended") }
    }
    xpc_connection_resume(c)
    return c
  }

  private func message(_ type: String, barrier: Bool = false, _ fill: (xpc_object_t) -> Void) -> xpc_object_t {
    let m = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_string(m, "messageType", type)
    xpc_dictionary_set_bool(m, "isBarrier", barrier)
    xpc_dictionary_set_string(m, "featureIdentifier", Hid.service)
    let payload = xpc_dictionary_create(nil, nil, 0)
    fill(payload)
    xpc_dictionary_set_value(m, "payload", payload)
    return m
  }

  /// One input command, its words as the node wrote them.
  func input(_ words: [Substring]) {
    lock.lock()
    guard let c = connection else { lock.unlock(); return }
    var m: xpc_object_t?
    switch (words.first ?? "", words.count) {
    case ("touch", 5):
      let (w, h) = _screen
      guard w > 0, h > 0, let x = Double(words[2]), let y = Double(words[3]) else { break }
      // A move with no finger down (dtuhidd lost it) starts one; an up with none is nothing.
      let phase: UInt64
      switch words[1] {
      case "down": phase = 0; down = true; edge = framebufferEdge(UInt64(words[4]) ?? 0, turn)
      case "move": phase = down ? 1 : 0; if !down { edge = 0 }; down = true
      case "up" where down: phase = 2; down = false
      case "cancel" where down: phase = 3; down = false
      default: lock.unlock(); return
      }
      let edge = self.edge
      let display = self.display
      // The digitizer lies as the framebuffer does, whichever way the UI is turned.
      let (fx, fy) = framebufferPoint(min(max(x / Double(w), 0), 1), min(max(y / Double(h), 0), 1), turn)
      m = message("IndigoDigitizerEvent") { p in
        let point = xpc_dictionary_create(nil, nil, 0)
        xpc_dictionary_set_double(point, "x", fx)
        xpc_dictionary_set_double(point, "y", fy)
        xpc_dictionary_set_value(p, "pointOne", point)
        xpc_dictionary_set_uint64(p, "eventType", phase)
        xpc_dictionary_set_uint64(p, "edge", edge)
        xpc_dictionary_set_uint64(p, "target", display)
      }
    case ("keyboard", 3):
      guard let usage = UInt64(words[1]) else { break }
      m = message("IndigoKeyboardButtonEvent") { p in
        xpc_dictionary_set_uint64(p, "usageCode", usage)
        xpc_dictionary_set_uint64(p, "state", words[2] == "down" ? 1 : 2)
      }
    case ("button", 2) where words[1] == "home":
      // The consumer page's Menu usage: Home. Down then up.
      for state: UInt64 in [1, 2] {
        xpc_connection_send_message(c, message("IndigoButtonEvent") { p in
          xpc_dictionary_set_uint64(p, "usagePage", 0x0C)
          xpc_dictionary_set_uint64(p, "usageCode", 0x40)
          xpc_dictionary_set_uint64(p, "state", state)
        })
      }
    default: break
    }
    lock.unlock()
    if let m { xpc_connection_send_message(c, m) }
  }
}

func xcodeDeveloperDir() -> String {
  if let env = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !env.isEmpty, FileManager.default.fileExists(atPath: env) {
    return env
  }
  let standard = "/Applications/Xcode.app/Contents/Developer"
  if FileManager.default.fileExists(atPath: standard) { return standard }
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
  p.arguments = ["-p"]
  let pipe = Pipe()
  p.standardOutput = pipe
  try? p.run()
  p.waitUntilExit()
  let s = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return s.isEmpty ? standard : s
}

// MARK: the Mac's main display

final class Display: NSObject, SCStreamOutput, SCStreamDelegate {
  private let framesQueue = DispatchQueue(label: "frames")
  private let lock = NSLock()
  var stream: SCStream?
  private var _last: CVPixelBuffer?
  private var _screen = (0, 0)

  private func snapshot() -> (CVPixelBuffer, (Int, Int))? {
    lock.lock(); defer { lock.unlock() }
    guard let px = _last else { return nil }
    return (px, _screen)
  }

  func onCommand() {
    framesQueue.async { [weak self] in
      guard let self, let (px, screen) = self.snapshot() else { return }
      _ = send(px, screen: screen, changed: false)
    }
  }

  func start() {
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, error in
      guard let self else { return }
      guard let content else { fail("macOS refused the screen's content: \(error?.localizedDescription ?? "no answer")") }
      let main = CGMainDisplayID()
      guard let display = content.displays.first(where: { $0.displayID == main }) ?? content.displays.first else { fail("no display") }
      // Frames at the display's points: CGEvent's coordinates.
      self.lock.lock()
      self._screen = (display.width, display.height)
      self.lock.unlock()
      // Start warming up VideoToolbox in parallel with ScreenCaptureKit startup.
      encoder.warm(fitted(display.width, display.height, wants.side))
      let config = SCStreamConfiguration()
      config.width = display.width
      config.height = display.height
      config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
      config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
      config.showsCursor = true
      config.queueDepth = 4
      let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: config, delegate: self)
      do {
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.framesQueue)
      } catch { fail("no stream output: \(error.localizedDescription)") }
      stream.startCapture { error in if let error { fail("the screen is not captured: \(error.localizedDescription)") } }
      self.stream = stream
    }
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sample.isValid,
      let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
      let raw = info.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
      let pixels = CMSampleBufferGetImageBuffer(sample)
    else { return }
    lock.lock()
    _last = pixels
    let screen = _screen
    lock.unlock()
    if !send(pixels, screen: screen) { later(pixels, screen: screen) }
  }

  /// A frame that wasn't due goes when it is, unless a newer one came meanwhile: the screen's last change always shows.
  func later(_ pixels: CVPixelBuffer, screen: (Int, Int)) {
    framesQueue.asyncAfter(deadline: .now() + untilDue(for: screen)) { [weak self] in
      guard let self, let (cur, curScreen) = self.snapshot(), cur === pixels else { return }
      if !send(pixels, screen: curScreen) { self.later(pixels, screen: curScreen) }
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    fail("the screen's capture stopped: \(error.localizedDescription)")
  }
}

// MARK: a real iPhone on its cable

/// `phone` and `camera` start the helper again as its own responsible process, so macOS asks for the Camera permission
/// in its name and keeps the answer for it, not for the node (the file's header says why). This process passes a
/// SIGTERM on, waits, and exits as the other does; it never reads stdin or writes stdout, which the other has.
func disclaimForCamera() {
  let argv = CommandLine.arguments
  guard argv.count > 1, ["phone", "camera"].contains(argv[1]), getenv("FLEETD_FRAMES_DISCLAIMED") == nil else { return }
  typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
  // Not in the SDK's headers; libSystem has had it since macOS 10.14 (Chromium and LLDB disclaim their children so).
  guard let sym = dlsym(dlopen(nil, RTLD_NOW), "responsibility_spawnattrs_setdisclaim") else { return }
  var attr: posix_spawnattr_t?
  posix_spawnattr_init(&attr)
  defer { posix_spawnattr_destroy(&attr) }
  guard unsafeBitCast(sym, to: Disclaim.self)(&attr, 1) == 0 else { return }
  setenv("FLEETD_FRAMES_DISCLAIMED", "1", 1)
  let cargs: [UnsafeMutablePointer<CChar>?] = argv.map { strdup($0) } + [nil]
  defer { cargs.forEach { free($0) } }
  var pid: pid_t = 0
  // Spawned with this one's stdin, stdout and stderr.
  guard posix_spawn(&pid, Bundle.main.executablePath ?? argv[0], nil, &attr, cargs, environ) == 0 else {
    unsetenv("FLEETD_FRAMES_DISCLAIMED")
    return
  }
  disclaimed = pid
  signal(SIGTERM) { _ in if disclaimed > 0 { kill(disclaimed, SIGTERM) } }
  var status: Int32 = 0
  while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
  // Exited: its code; killed: 128 and its signal, as a shell says it.
  exit(status & 0x7f == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f))
}

/// How long the phone's screen may take to show as a capture device: an iPhone comes back on USB as one a few seconds
/// after a process first asks for screen-capture devices.
let PHONE_WAIT = 12.0
/// How long the phone's capture waits for the person's answer to macOS's Camera prompt before it ends (the node shows
/// screenshots meanwhile; the prompt stays up at the Mac, and the next capture finds the answer).
let CAMERA_WAIT = 3.0

/// Lets this process see iOS devices' screens as capture devices, as QuickTime does.
func allowScreenCaptureDevices() {
  var prop = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
  var allow: UInt32 = 1
  let set = CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &prop, 0, nil, UInt32(MemoryLayout<UInt32>.size), &allow)
  if set != 0 { fail("macOS didn't show iOS devices' screens as capture devices (\(set))") }
}

func cameraWord(_ status: AVAuthorizationStatus) -> String {
  switch status {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  default: return "undetermined"
  }
}

/// The Camera permission, asked for where nobody has answered yet (macOS's prompt, at the Mac), waiting `seconds` at
/// most for the answer.
func askCamera(seconds: Double) -> AVAuthorizationStatus {
  if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
    let answered = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .video) { _ in answered.signal() }
    _ = answered.wait(timeout: .now() + seconds)
  }
  return AVCaptureDevice.authorizationStatus(for: .video)
}

/// An id's hex digits alone, lowercased: a UDID with its dash or without.
func bareId(_ id: String) -> String { String(id.lowercased().filter(\.isHexDigit)) }

/// The phone's screen among the capture devices there are: the one whose id is its UDID, else the one with its name,
/// else the only one (macOS may give an iPhone's screen an id of its own).
func phoneDevice(udid: String, name: String?) -> AVCaptureDevice? {
  let all = AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed, position: .unspecified).devices
  if let d = all.first(where: { bareId($0.uniqueID) == bareId(udid) }) { return d }
  if let name, let d = all.first(where: { $0.localizedName == name }) { return d }
  return all.count == 1 ? all[0] : nil
}

/// An iPhone's screen, captured: each frame as it comes (iOS sends one as the screen changes, none while it is still),
/// at its own size and the way its UI is turned.
final class Phone: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  private let session = AVCaptureSession()
  private let device: AVCaptureDevice
  private let lock = NSLock()
  private var _last: CVPixelBuffer?
  private var lastTold = ""

  init(device: AVCaptureDevice) { self.device = device }

  /// The newest frame: a still asked for on a screen that isn't changing sends it again.
  var last: CVPixelBuffer? { lock.lock(); defer { lock.unlock() }; return _last }

  func start() {
    let input: AVCaptureDeviceInput
    do { input = try AVCaptureDeviceInput(device: device) } catch { fail("the iPhone's screen can't be captured: \(error.localizedDescription)") }
    let output = AVCaptureVideoDataOutput()
    // The encoder's own format: VideoToolbox scales it without a conversion.
    output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
    output.alwaysDiscardsLateVideoFrames = true
    output.setSampleBufferDelegate(self, queue: DispatchQueue(label: "frames"))
    session.beginConfiguration()
    guard session.canAddInput(input) else { fail("the iPhone's screen is captured by another app") }
    session.addInput(input)
    guard session.canAddOutput(output) else { fail("the iPhone's screen gives no frames here") }
    session.addOutput(output)
    session.commitConfiguration()
    let center = NotificationCenter.default
    center.addObserver(forName: .AVCaptureSessionRuntimeError, object: session, queue: nil) { note in
      let error = note.userInfo?[AVCaptureSessionErrorKey] as? Error
      fail("the iPhone's screen capture stopped: \(error?.localizedDescription ?? "no reason given")")
    }
    center.addObserver(forName: .AVCaptureDeviceWasDisconnected, object: device, queue: nil) { _ in
      fail("the iPhone's screen went: it was unplugged, or its cable stopped")
    }
    session.startRunning()
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer, from connection: AVCaptureConnection) {
    guard let pixels = CMSampleBufferGetImageBuffer(sample) else { return }
    let screen = (CVPixelBufferGetWidth(pixels), CVPixelBufferGetHeight(pixels))
    // The picture comes the way the phone's UI is turned: wider than tall is landscape (which way, it doesn't say).
    let told = "display - \(screen.0 > screen.1 ? 3 : 1) \(screen.0) \(screen.1)"
    if told != lastTold { lastTold = told; tell(told) }
    lock.lock(); _last = pixels; lock.unlock()
    if !send(pixels, screen: screen) { later(pixels) }
  }

  /// A frame that wasn't due goes when it is, unless a newer one came meanwhile: the screen's last change always shows.
  func later(_ pixels: CVPixelBuffer) {
    let screen = (CVPixelBufferGetWidth(pixels), CVPixelBufferGetHeight(pixels))
    DispatchQueue.global().asyncAfter(deadline: .now() + untilDue(for: screen)) {
      guard self.last === pixels else { return }
      if !send(pixels, screen: screen) { self.later(pixels) }
    }
  }
}

func phone(udid: String, name: String?) -> Never {
  allowScreenCaptureDevices()
  let until = Date().addingTimeInterval(PHONE_WAIT)
  var device = phoneDevice(udid: udid, name: name)
  while device == nil && Date() < until {
    Thread.sleep(forTimeInterval: 0.25)
    device = phoneDevice(udid: udid, name: name)
  }
  guard let device else { fail("no iPhone screen on a cable: the phone isn't plugged in, isn't trusted yet, or is on Wi-Fi only") }
  switch askCamera(seconds: CAMERA_WAIT) {
  case .authorized: break
  case .notDetermined: fail("waiting for the Camera permission: press Allow in macOS's prompt at the Mac")
  default: fail("macOS doesn't let fleetd capture the iPhone's screen: turn on fleetd-frames in System Settings › Privacy & Security › Camera")
  }
  let captured = Phone(device: device)
  setOnCommand {
    guard let p = captured.last else { return }
    DispatchQueue.global().async { send(p, screen: (CVPixelBufferGetWidth(p), CVPixelBufferGetHeight(p)), changed: false) }
  }
  captured.start()
  dispatchMain()
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "sim" where args.count == 4:
  simulator(set: args[2], udid: args[3])
case "screen":
  let display = Display()
  // A still or keyframe asked for on a screen that isn't changing: the newest frame again.
  setOnCommand {
    display.onCommand()
  }
  display.start()
  dispatchMain()
case "phone" where args.count == 3 || args.count == 4:
  phone(udid: args[2], name: args.count == 4 ? args[3] : nil)
case "camera" where args.count == 2 || (args.count == 3 && args[2] == "ask"):
  print(cameraWord(args.count == 3 ? askCamera(seconds: 120) : AVCaptureDevice.authorizationStatus(for: .video)))
  fflush(stdout)
  exit(0)
default:
  fail("usage: fleetd-frames sim <device set> <udid> | fleetd-frames screen | fleetd-frames phone <udid> [<name>] | fleetd-frames camera [ask]")
}
