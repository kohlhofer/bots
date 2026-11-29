// Draws the app icon, the page's own mark (a rounded square in the accent purple with a B), at every size an .iconset needs.
// usage: swift icon.swift <out.iconset>
import AppKit

let out = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
for (points, scales) in [(16, [1, 2]), (32, [1, 2]), (128, [1, 2]), (256, [1, 2]), (512, [1, 2])] {
	for scale in scales {
		let px = points * scale
		let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
		NSGraphicsContext.saveGraphicsState()
		NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
		let s = CGFloat(px)
		let inset = s * 0.09
		let rect = NSRect(x: inset, y: inset, width: s - 2 * inset, height: s - 2 * inset)
		let path = NSBezierPath(roundedRect: rect, xRadius: rect.width * 0.23, yRadius: rect.width * 0.23)
		NSGradient(starting: NSColor(srgbRed: 0.45, green: 0.38, blue: 0.95, alpha: 1), ending: NSColor(srgbRed: 0.31, green: 0.25, blue: 0.78, alpha: 1))!.draw(in: path, angle: -90)
		let font = NSFont.systemFont(ofSize: rect.height * 0.56, weight: .bold)
		let text = NSAttributedString(string: "B", attributes: [.font: font, .foregroundColor: NSColor.white])
		let size = text.size()
		text.draw(at: NSPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2))
		NSGraphicsContext.restoreGraphicsState()
		let name = scale == 1 ? "icon_\(points)x\(points).png" : "icon_\(points)x\(points)@2x.png"
		try rep.representation(using: .png, properties: [:])!.write(to: out.appendingPathComponent(name))
	}
}
