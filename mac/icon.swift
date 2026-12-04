// Draws the app icon at every size an .iconset needs, from the house's mark: icon.svg, and icon-small.svg (the blob and its two
// biggest buddies, without the dots that would turn to speckle) for 16 and 32 points.
// usage: swift icon.swift <out.iconset>
import AppKit

let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let out = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
guard let full = NSImage(contentsOf: here.appendingPathComponent("icon.svg")), let small = NSImage(contentsOf: here.appendingPathComponent("icon-small.svg")) else {
	FileHandle.standardError.write("icon.svg or icon-small.svg did not load\n".data(using: .utf8)!)
	exit(1)
}
for (points, scales) in [(16, [1, 2]), (32, [1, 2]), (128, [1, 2]), (256, [1, 2]), (512, [1, 2])] {
	for scale in scales {
		let px = points * scale
		let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
		NSGraphicsContext.saveGraphicsState()
		NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
		NSGraphicsContext.current?.imageInterpolation = .high
		(px <= 64 ? small : full).draw(in: NSRect(x: 0, y: 0, width: px, height: px))
		NSGraphicsContext.restoreGraphicsState()
		let name = scale == 1 ? "icon_\(points)x\(points).png" : "icon_\(points)x\(points)@2x.png"
		try rep.representation(using: .png, properties: [:])!.write(to: out.appendingPathComponent(name))
	}
}
