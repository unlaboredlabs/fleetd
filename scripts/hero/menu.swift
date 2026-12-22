// The macOS menu bar over the app on the landing page's laptop, in the Mac's own font and symbols: `swift menu.swift
// menu.png` on a Mac (site/README.md). 1344x33 points, a 14-inch laptop's screen at its next larger text size, drawn at
// twice the pixels render.py puts it at: the ink alone, as render.py draws the desktop under it and the notch.
import AppKit

let scale: CGFloat = 2.3125, width: CGFloat = 1344, pixels = (w: 3108, h: 76)
let height = CGFloat(pixels.h) / scale
let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: pixels.w, pixelsHigh: pixels.h, bitsPerSample: 8, samplesPerPixel: 4,
  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let context = NSGraphicsContext.current!.cgContext
context.scaleBy(x: scale, y: scale)
context.setShouldSmoothFonts(false)
let ink = NSColor.black
/// Everything sits on the middle of the notch, which is a little shorter than the bar.
let line = height - 66 / scale / 2 - 0.6

/// Text on the bar's line, from `x` or up to it; returns its other edge.
@discardableResult func text(_ words: String, _ x: CGFloat, bold: Bool = false, before: Bool = false) -> CGFloat {
  let font = NSFont.systemFont(ofSize: 13, weight: bold ? .bold : .medium)
  let run = NSAttributedString(string: words, attributes: [.font: font, .foregroundColor: ink])
  let from = before ? x - run.size().width : x
  run.draw(at: CGPoint(x: from, y: line - font.capHeight / 2 + font.descender))
  return before ? from : from + run.size().width
}
func symbol(_ name: String, _ x: CGFloat, size: CGFloat, before: Bool = true) -> CGFloat {
  let style = NSImage.SymbolConfiguration(pointSize: size, weight: .medium)
    .applying(NSImage.SymbolConfiguration(paletteColors: [ink]))
  let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)!.withSymbolConfiguration(style)!
  let from = before ? x - image.size.width : x
  image.draw(at: CGPoint(x: from, y: line - image.size.height / 2), from: .zero, operation: .sourceOver, fraction: 1)
  return before ? from : from + image.size.width
}

var x = symbol("apple.logo", 19, size: 14, before: false) + 19
x = text("fleetd", x, bold: true) + 20
for menu in ["File", "Edit", "View", "Window", "Help"] { x = text(menu, x) + 20 }
x = text("Tue Dec 22  9:41 AM", width - 17, before: true) - 15
for (name, size) in [("switch.2", 13.5), ("magnifyingglass", 13.5), ("wifi", 13.5), ("battery.100percent", 15.5)] {
  x = symbol(name, x, size: size) - 15
}
NSGraphicsContext.current!.flushGraphics()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
