// Where the window saves a download the page starts (PageWindow.freeName): the page's name in the folder, numbered when it is taken.
import Foundation
import Testing
@testable import Bots

@MainActor @Test func aDownloadKeepsItsNameAndIsNumberedWhenTaken() {
	let folder = URL(fileURLWithPath: "/tmp/dl")
	#expect(PageWindow.freeName(in: folder, suggested: "ops.zip") { _ in false }.lastPathComponent == "ops.zip")
	let taken: Set<String> = ["ops.zip", "ops 2.zip"]
	#expect(PageWindow.freeName(in: folder, suggested: "ops.zip") { taken.contains($0.lastPathComponent) }.lastPathComponent == "ops 3.zip")
	#expect(PageWindow.freeName(in: folder, suggested: "notes") { $0.lastPathComponent == "notes" }.lastPathComponent == "notes 2")
}

@MainActor @Test func aDownloadNameStaysInTheFolder() {
	let folder = URL(fileURLWithPath: "/tmp/dl")
	let to = PageWindow.freeName(in: folder, suggested: "../../.zshrc") { _ in false }
	#expect(to.deletingLastPathComponent().path == "/tmp/dl")
	#expect(!to.lastPathComponent.hasPrefix("."))
	#expect(PageWindow.freeName(in: folder, suggested: "  ") { _ in false }.lastPathComponent == "download")
}
