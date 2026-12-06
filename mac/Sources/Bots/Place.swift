// Where the bots on this Mac lives and how to reach it: the app root the installer made, the house, the port and the page token. Everything
// is read from the files bots itself writes (the login agent's plist, bots.yaml, ~/.config/bots/token); nothing here is configured twice.
import Foundation

struct Place: Sendable {
	let home: URL
	/** ~/.local/share/bots, or BOTS_APP_ROOT. */
	let appRoot: URL
	/** The login agent's plist. */
	let agent: URL

	init(home: URL? = nil, env: [String: String] = ProcessInfo.processInfo.environment) {
		self.home = home ?? env["HOME"].map { URL(fileURLWithPath: $0) } ?? FileManager.default.homeDirectoryForCurrentUser
		appRoot = env["BOTS_APP_ROOT"].map { URL(fileURLWithPath: $0) } ?? self.home.appendingPathComponent(".local/share/bots")
		agent = self.home.appendingPathComponent("Library/LaunchAgents/\(env["BOTS_SERVICE_LABEL"] ?? "local.bots").plist")
	}

	/** Whether the installer has put a version in place. */
	var installed: Bool { FileManager.default.fileExists(atPath: appRoot.appendingPathComponent("current/src/cli.ts").path) }

	/** The `bots` command the installer puts in place. */
	var command: URL { appRoot.appendingPathComponent("bin/bots") }

	var token: String? {
		(try? String(contentsOf: home.appendingPathComponent(".config/bots/token"), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
	}

	/** The login agent's environment, when it is installed. */
	var agentEnv: [String: String] {
		guard let data = try? Data(contentsOf: agent), let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return [:] }
		return plist["EnvironmentVariables"] as? [String: String] ?? [:]
	}

	var agentInstalled: Bool { FileManager.default.fileExists(atPath: agent.path) }

	/** The login agent's label, from its file's name: local.bots, or BOTS_SERVICE_LABEL. */
	var label: String { agent.deletingPathExtension().lastPathComponent }

	var house: URL { agentEnv["BOTS_HOUSE"].map { URL(fileURLWithPath: $0) } ?? home.appendingPathComponent("Bots") }

	/** The port bots listens on: the agent's BOTS_PORT, else bots.yaml's `port:`, else 7766. */
	var port: Int {
		if let p = agentEnv["BOTS_PORT"].flatMap(Int.init) { return p }
		if let yaml = try? String(contentsOf: house.appendingPathComponent("bots.yaml"), encoding: .utf8), let p = Place.yamlPort(yaml) { return p }
		return 7766
	}

	var base: URL { URL(string: "http://127.0.0.1:\(port)")! }

	/** The top-level `port:` of a bots.yaml, ignoring comments; nil when there is none. */
	static func yamlPort(_ text: String) -> Int? {
		for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
			guard line.hasPrefix("port:") else { continue }
			let value = line.dropFirst(5).split(separator: "#").first?.trimmingCharacters(in: .whitespaces) ?? ""
			if let p = Int(value), (1...65535).contains(p) { return p }
		}
		return nil
	}
}
