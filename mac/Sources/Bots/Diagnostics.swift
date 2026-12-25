// Copy diagnostics in the menu: a few lines about the install to paste into a bug report. Only what is listed in `text` is in it: no log, no
// token or key, no bots or messages, and your home folder's name is left out. Pure, so a test covers what it says.
import Foundation

struct Diagnostics: Sendable {
	var app: String
	var macOS: String
	var arch: String
	var install: Place.Install
	var version: String?
	var previous: String?
	var node: String?
	var agentInstalled: Bool
	var loaded: Bool?
	var ownHouse: Bool
	var port: Int
	var status: Status?
	var proof: Proof?

	@MainActor
	static func gather(_ place: Place, watch: Watch) async -> Diagnostics {
		let v = ProcessInfo.processInfo.operatingSystemVersion
		#if arch(arm64)
		let arch = "arm64"
		#else
		let arch = "x86_64"
		#endif
		await watch.tick()
		return Diagnostics(
			app: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown",
			macOS: "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)", arch: arch, install: place.install, version: place.codeVersion,
			previous: place.linked("previous"), node: place.nodeVersion, agentInstalled: place.agentInstalled, loaded: watch.loaded,
			ownHouse: place.house.standardizedFileURL != place.home.appendingPathComponent("Bots").standardizedFileURL, port: place.port,
			status: watch.last, proof: watch.last == nil ? nil : await watch.proof())
	}

	var text: String {
		let whole: String
		switch install {
		case .none: whole = "not installed"
		case .whole: whole = "complete"
		case .broken(let why): whole = "not complete: \(why)"
		}
		let agent = !agentInstalled ? "not installed" : loaded == true ? "loaded" : loaded == false ? "installed, not loaded" : "installed, launchctl did not say"
		var lines = [
			"Bots.app \(app), macOS \(macOS), \(arch)",
			"bots: \(version ?? "unknown version"), \(whole)",
			"Version kept to go back to: \(previous ?? "none")",
			"Node: \(node ?? "unknown")",
			"Login agent: \(agent)",
			"House: \(ownHouse ? "in a folder of its own" : "~/Bots")",
			"Port \(port): \(status == nil ? "nothing that reads as bots answers" : "bots answers")",
		]
		if let s = status {
			lines.append("Model: \(s.model)")
			lines.append("Going: \(s.running?.count ?? 0) running, \(s.pending?.count ?? 0) waiting, \(s.approvals ?? 0) approvals")
			switch proof {
			case .good?: lines.append("The listener holds this Mac's token: yes")
			case .older?: lines.append("The listener holds this Mac's token: it is too old to say")
			case .wrong?: lines.append("The listener holds this Mac's token: NO")
			case .silent?, nil: lines.append("The listener holds this Mac's token: not asked")
			}
		}
		return lines.joined(separator: "\n")
	}
}
