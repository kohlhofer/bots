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

	/** How far the installer got. */
	enum Install: Equatable, Sendable {
		/** Nothing of it is here. */
		case none
		/** It began and did not finish, or something it made is gone: Repair runs it again. The words say what is missing. */
		case broken(String)
		case whole
	}

	/** What the installer leaves when it ends well (install/install.sh): a finished version (`.bots-release` is written last), the Node that
	 *  version names, the two commands in bin/ and, before there is a login agent, a house. */
	var install: Install {
		let fm = FileManager.default
		func there(_ p: String) -> Bool { fm.fileExists(atPath: appRoot.appendingPathComponent(p).path) }
		func runs(_ p: String) -> Bool { fm.isExecutableFile(atPath: appRoot.appendingPathComponent(p).path) }
		if !there("current/src/cli.ts") {
			let begun = !((try? fm.contentsOfDirectory(atPath: appRoot.path)) ?? []).filter { !$0.hasPrefix(".") }.isEmpty
			return begun || agentInstalled ? .broken("the download did not finish") : .none
		}
		if !there("current/.bots-release") || !there("current/node_modules") { return .broken("its packages are not all there") }
		guard let node = nodeVersion, runs("node/\(node)/bin/node") else { return .broken("the Node it runs on is missing") }
		if !runs("bin/bots") || !runs("bin/launch") { return .broken("its commands are missing") }
		if !agentInstalled && !fm.fileExists(atPath: house.path) { return .broken("your house was not made yet") }
		return .whole
	}

	/** Whether the installer finished. */
	var installed: Bool { install == .whole }

	/** The Node the installed version names. */
	var nodeVersion: String? {
		(try? String(contentsOf: appRoot.appendingPathComponent("current/.node-version"), encoding: .utf8))?.trimmingCharacters(in: CharacterSet(charactersIn: "v \n"))
	}

	/** The tag `current` or `previous` points at. */
	func linked(_ name: String) -> String? {
		(try? FileManager.default.destinationOfSymbolicLink(atPath: appRoot.appendingPathComponent(name).path)).map { URL(fileURLWithPath: $0).lastPathComponent }
	}

	/** The version of the code on disk that the login agent runs: a clone's own folder when the agent names one, else the installed version. */
	var codeVersion: String? {
		var dir = appRoot.appendingPathComponent("current")
		if let data = try? Data(contentsOf: agent), let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
			let cli = (plist["ProgramArguments"] as? [String])?.first(where: { $0.hasSuffix("/src/cli.ts") }) {
			dir = URL(fileURLWithPath: cli).deletingLastPathComponent().deletingLastPathComponent()
		}
		guard let data = try? Data(contentsOf: dir.appendingPathComponent("package.json")) else { return nil }
		return (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["version"] as? String
	}

	/** Whether a version answers GET /api/prove: 0.7.26 and newer. An unknown one counts as new, so nothing is sent on a guess. */
	static func proves(_ version: String?) -> Bool {
		guard let version else { return true }
		let n = version.split(separator: "-")[0].split(separator: ".").map { Int($0) ?? 0 }
		guard n.count == 3 else { return true }
		return (n[0], n[1], n[2]) >= (0, 7, 26)
	}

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
