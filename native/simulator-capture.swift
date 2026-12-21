import Foundation
import ScreenCaptureKit
import VideoToolbox
import CoreMedia
import CoreVideo
import CoreGraphics
import IOSurface

func logErr(_ s: String) {
  try? FileHandle.standardError.write(contentsOf: Data((s + "\n").utf8))
}

func writeOut(_ data: Data) {
  try? FileHandle.standardOutput.write(contentsOf: data)
}

func parameterSet(_ fd: CMFormatDescription, _ index: Int) -> Data? {
  var ptr: UnsafePointer<UInt8>? = nil
  var size = 0
  let status = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
    fd, parameterSetIndex: index, parameterSetPointerOut: &ptr, parameterSetSizeOut: &size,
    parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
  guard status == noErr, let p = ptr, size > 0 else { return nil }
  return Data(bytes: p, count: size)
}

final class FrameEncoder: NSObject, SCStreamOutput, SCStreamDelegate {
  private var session: VTCompressionSession?
  private var paramsSent = false
  private var metaSent = false
  private let fps: Int
  private let aspect: Double
  private var frameCount = 0
  private let fullFrame: Bool

  init(width: Int, height: Int, fps: Int, bitrate: Int, fullFrame: Bool = false) {
    self.fps = fps
    self.fullFrame = fullFrame
    self.aspect = Double(width) / Double(max(1, height))
    super.init()
    var s: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault, width: Int32(width), height: Int32(height),
      codecType: kCMVideoCodecType_H264, encoderSpecification: nil,
      imageBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA] as CFDictionary,
      compressedDataAllocator: nil,
      outputCallback: { refcon, _, status, _, sampleBuffer in
        guard status == noErr, let refcon = refcon, let sb = sampleBuffer else { return }
        Unmanaged<FrameEncoder>.fromOpaque(refcon).takeUnretainedValue().handle(sb)
      },
      refcon: Unmanaged.passUnretained(self).toOpaque(),
      compressionSessionOut: &s)
    guard status == noErr, let session = s else {
      logErr("VTCompressionSessionCreate failed: \(status)")
      exit(3)
    }
    self.session = session
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps * 2))
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 1))
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
    VTCompressionSessionPrepareToEncodeFrames(session)
  }

  private func detectScreenRect(_ image: CVImageBuffer) -> [Double]? {
    CVPixelBufferLockBaseAddress(image, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
    let w = CVPixelBufferGetWidth(image)
    let h = CVPixelBufferGetHeight(image)
    let bpr = CVPixelBufferGetBytesPerRow(image)
    guard let base = CVPixelBufferGetBaseAddress(image) else { return nil }
    let ptr = base.assumingMemoryBound(to: UInt8.self)
    var minX = w, minY = h, maxX = -1, maxY = -1
    var bright = 0, sampled = 0
    var y = 0
    while y < h {
      var x = 0
      while x < w {
        let p = y * bpr + x * 4
        let r = Int(ptr[p + 2]), g = Int(ptr[p + 1]), b = Int(ptr[p])
        sampled += 1
        if r + g + b > 90 {
          bright += 1
          if x < minX { minX = x }
          if x > maxX { maxX = x }
          if y < minY { minY = y }
          if y > maxY { maxY = y }
        }
        x += 2
      }
      y += 2
    }
    // A bright, centered panel is the device screen; a mostly dark window still booting is not.
    guard sampled > 0, Double(bright) / Double(sampled) > 0.25, maxX > minX, maxY > minY else { return nil }
    return [Double(minX) / Double(w), Double(minY) / Double(h), Double(maxX - minX + 1) / Double(w), Double(maxY - minY + 1) / Double(h)]
  }

  private func handle(_ sb: CMSampleBuffer) {
    frameCount += 1
    // A simulator framebuffer is the device screen edge to edge; a window capture has chrome around it.
    if !metaSent, let rect = fullFrame ? [0, 0, 1, 1] : CMSampleBufferGetImageBuffer(sb).flatMap({ detectScreenRect($0) }) {
      metaSent = true
      let meta: [String: Any] = ["screen": rect, "aspect": aspect]
      if let data = try? JSONSerialization.data(withJSONObject: meta), let line = String(data: data, encoding: .utf8) {
        logErr("META " + line)
      }
    }
    guard let fd = CMSampleBufferGetFormatDescription(sb) else { return }
    let key = !isNotSync(sb)
    var out = Data()
    if key {
      if let sps = parameterSet(fd, 0) { out.append(contentsOf: [0, 0, 0, 1]); out.append(sps) }
      if let pps = parameterSet(fd, 1) { out.append(contentsOf: [0, 0, 0, 1]); out.append(pps) }
      paramsSent = true
    }
    guard let db = CMSampleBufferGetDataBuffer(sb) else { return }
    var length = 0
    var dataPtr: UnsafeMutablePointer<Int8>? = nil
    let status = CMBlockBufferGetDataPointer(db, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &dataPtr)
    guard status == kCMBlockBufferNoErr, let base = dataPtr else { return }
    var offset = 0
    while offset + 4 <= length {
      let b0 = UInt32(UInt8(bitPattern: base[offset]))
      let b1 = UInt32(UInt8(bitPattern: base[offset + 1]))
      let b2 = UInt32(UInt8(bitPattern: base[offset + 2]))
      let b3 = UInt32(UInt8(bitPattern: base[offset + 3]))
      let nalLength = Int((b0 << 24) | (b1 << 16) | (b2 << 8) | b3)
      if nalLength <= 0 || offset + 4 + nalLength > length { break }
      out.append(contentsOf: [0, 0, 0, 1])
      let start = UnsafeRawPointer(base + offset + 4).assumingMemoryBound(to: UInt8.self)
      out.append(contentsOf: UnsafeBufferPointer(start: start, count: nalLength))
      offset += 4 + nalLength
    }
    if out.isEmpty { return }
    // Length-prefixed access unit: lets the server forward each frame without waiting for the next one.
    var framed = Data()
    var prefix = UInt32(out.count).bigEndian
    withUnsafeBytes(of: &prefix) { framed.append(contentsOf: $0) }
    framed.append(out)
    writeOut(framed)
  }

  private func isNotSync(_ sb: CMSampleBuffer) -> Bool {
    guard let att = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]],
          let first = att.first else { return false }
    return (first[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
    guard outputType == .screen, sampleBuffer.isValid, let session = session else { return }
    guard let image = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    VTCompressionSessionEncodeFrame(session, imageBuffer: image, presentationTimeStamp: CMSampleBufferGetPresentationTimeStamp(sampleBuffer), duration: .invalid, frameProperties: nil, sourceFrameRefcon: nil, infoFlagsOut: nil)
  }

  func encode(_ image: CVPixelBuffer, at pts: CMTime) {
    guard let session = session else { return }
    VTCompressionSessionEncodeFrame(session, imageBuffer: image, presentationTimeStamp: pts, duration: .invalid, frameProperties: nil, sourceFrameRefcon: nil, infoFlagsOut: nil)
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    logErr("stream stopped: \(error)")
    exit(4)
  }
}

func findSimulatorWindow() async -> SCWindow? {
  let deadline = Date().addingTimeInterval(40)
  while Date() < deadline {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
      let matches = content.windows.filter { w in
        guard let app = w.owningApplication else { return false }
        let bid = app.bundleIdentifier.lowercased()
        return bid.contains("simulator") && w.frame.width >= 250 && w.frame.height >= 400
      }
      if let best = matches.max(by: { ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height) }) {
        return best
      }
    } catch {
      logErr("shareable content failed: \(error)")
      return nil
    }
    try? await Task.sleep(nanoseconds: 500_000_000)
  }
  return nil
}

var fps = 60
var scale = 0.5
var bitrate = 2_000_000
let args = CommandLine.arguments
var i = 1
while i < args.count {
  switch args[i] {
  case "--fps": if i + 1 < args.count, let v = Int(args[i + 1]) { fps = max(5, min(60, v)); i += 1 }
  case "--scale": if i + 1 < args.count, let v = Double(args[i + 1]) { scale = max(0.2, min(1.0, v)); i += 1 }
  case "--bitrate": if i + 1 < args.count, let v = Int(args[i + 1]) { bitrate = max(100_000, v); i += 1 }
  default: break
  }
  i += 1
}

func developerDir() -> String {
  if let dir = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !dir.isEmpty { return dir }
  let proc = Process()
  let pipe = Pipe()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
  proc.arguments = ["-p"]
  proc.standardOutput = pipe
  try? proc.run()
  proc.waitUntilExit()
  let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
  return out.trimmingCharacters(in: .whitespacesAndNewlines)
}

func perform(_ obj: AnyObject, _ name: String) -> AnyObject? {
  let sel = NSSelectorFromString(name)
  guard obj.responds(to: sel) else { return nil }
  return obj.perform(sel)?.takeUnretainedValue()
}

/// The booted simulator's main display surface, read through CoreSimulator (as idb does): it needs no
/// Screen Recording permission and no logged-in desktop, unlike a ScreenCaptureKit window capture.
func findFramebuffer() -> IOSurfaceRef? {
  guard dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW) != nil,
        let ctxClass = NSClassFromString("SimServiceContext") as? NSObject.Type else { return nil }
  let devDir = developerDir()
  guard let ctx = ctxClass.perform(NSSelectorFromString("sharedServiceContextForDeveloperDir:error:"), with: devDir, with: nil)?.takeUnretainedValue(),
        let set = ctx.perform(NSSelectorFromString("defaultDeviceSetWithError:"), with: nil)?.takeUnretainedValue(),
        let devices = perform(set, "devices") as? [AnyObject] else { return nil }
  let wanted = ProcessInfo.processInfo.environment["IOS_SIM_UDID"]
  let booted = devices.filter { (perform($0, "stateString") as? String) == "Booted" }
  let device = booted.first { wanted != nil && (perform($0, "UDID") as? NSUUID)?.uuidString == wanted } ?? booted.first
  guard let device, let io = perform(device, "io"), let ports = perform(io, "ioPorts") as? [AnyObject] else { return nil }
  // Several displays can exist (CarPlay, external): the largest is the phone screen.
  let surfaces = ports.compactMap { perform($0, "descriptor") }.compactMap { perform($0, "framebufferSurface") }.map { unsafeBitCast($0, to: IOSurfaceRef.self) }
  return surfaces.max { IOSurfaceGetWidth($0) * IOSurfaceGetHeight($0) < IOSurfaceGetWidth($1) * IOSurfaceGetHeight($1) }
}

var keepStream: SCStream?
var keepEncoder: FrameEncoder?
var keepTimer: DispatchSourceTimer?

func startFramebufferCapture(_ surface: IOSurfaceRef) {
  let width = max(160, Int(Double(IOSurfaceGetWidth(surface)) * scale)) & ~1
  let height = max(160, Int(Double(IOSurfaceGetHeight(surface)) * scale)) & ~1
  let encoder = FrameEncoder(width: width, height: height, fps: fps, bitrate: bitrate, fullFrame: true)
  keepEncoder = encoder
  var transfer: VTPixelTransferSession?
  var pool: CVPixelBufferPool?
  VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &transfer)
  let attrs: [String: Any] = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
    kCVPixelBufferIOSurfacePropertiesKey as String: [:],
  ]
  CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &pool)
  var source: Unmanaged<CVPixelBuffer>?
  guard let transfer, let pool,
        CVPixelBufferCreateWithIOSurface(nil, surface, nil, &source) == kCVReturnSuccess, let source = source?.takeRetainedValue() else {
    logErr("framebuffer setup failed")
    exit(6)
  }
  logErr("capturing simulator framebuffer \(IOSurfaceGetWidth(surface))x\(IOSurfaceGetHeight(surface)) -> \(width)x\(height)")
  let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "opencloudsim.framebuffer"))
  timer.schedule(deadline: .now(), repeating: .nanoseconds(1_000_000_000 / fps), leeway: .milliseconds(1))
  timer.setEventHandler {
    // The surface seed does not track simulator drawing, so every tick encodes; static frames cost a few bytes.
    var target: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &target) == kCVReturnSuccess, let target else { return }
    // Copy (and scale) out of the live surface so the encoder never reads a half-drawn frame.
    guard VTPixelTransferSessionTransferImage(transfer, from: source, to: target) == noErr else { return }
    encoder.encode(target, at: CMClockGetTime(CMClockGetHostTimeClock()))
  }
  timer.resume()
  keepTimer = timer
}

if let surface = findFramebuffer() {
  startFramebufferCapture(surface)
  RunLoop.main.run()
}

// Without any CoreGraphics call first, creating an SCContentFilter aborts with CGS_REQUIRE_INIT.
_ = CGMainDisplayID()

Task {
  guard let window = await findSimulatorWindow() else {
    logErr("no Simulator window found")
    exit(2)
  }
  let filter = SCContentFilter(desktopIndependentWindow: window)
  let cfg = SCStreamConfiguration()
  cfg.width = max(160, Int(window.frame.width * CGFloat(scale)))
  cfg.height = max(160, Int(window.frame.height * CGFloat(scale)))
  cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
  cfg.pixelFormat = kCVPixelFormatType_32BGRA
  cfg.showsCursor = false
  cfg.queueDepth = 3
  let encoder = FrameEncoder(width: cfg.width, height: cfg.height, fps: fps, bitrate: bitrate)
  keepEncoder = encoder
  do {
    let stream = SCStream(filter: filter, configuration: cfg, delegate: encoder)
    try stream.addStreamOutput(encoder, type: .screen, sampleHandlerQueue: DispatchQueue(label: "opencloudsim.capture"))
    try await stream.startCapture()
    keepStream = stream
  } catch {
    logErr("startCapture failed: \(error)")
    exit(5)
  }
}

RunLoop.main.run()
