// Start and Stop in the menu: the app runs the installed `bots service start | stop` (src/service.ts), so the login agent stays the one
// thing that runs bots. Stop unloads the agent and keeps its file: bots is off until Start or the next login.
import Foundation

enum Service {
	/** The environment `bots service` runs with: the app's own, plus the house and port the agent was written with. */
	static func environment(_ place: Place, base: [String: String]) -> [String: String] {
		var env = base
		for k in ["BOTS_HOUSE", "BOTS_PORT", "BOTS_APP_ROOT", "BOTS_KEYCHAIN_SERVICE"] { if let v = place.agentEnv[k] { env[k] = v } }
		return env
	}

	/** Runs `bots service <sub>` and says whether it worked and what it printed. */
	static func run(_ place: Place, _ sub: String) async -> (ok: Bool, said: String) {
		let command = place.command
		let env = environment(place, base: ProcessInfo.processInfo.environment)
		return await withCheckedContinuation { done in
			DispatchQueue.global().async {
				let p = Process()
				p.executableURL = command
				p.arguments = ["service", sub]
				p.environment = env
				let pipe = Pipe()
				p.standardOutput = pipe
				p.standardError = pipe
				do { try p.run() } catch {
					done.resume(returning: (false, error.localizedDescription))
					return
				}
				let data = pipe.fileHandleForReading.readDataToEndOfFile()
				p.waitUntilExit()
				done.resume(returning: (p.terminationStatus == 0, String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)))
			}
		}
	}

	/** What Stop asks first when work is going, or nil when nothing is. */
	static func stopWarning(running: Int, pending: Int) -> String? {
		if running == 0 && pending == 0 { return nil }
		var parts: [String] = []
		if running > 0 { parts.append(running == 1 ? "1 run is going" : "\(running) runs are going") }
		if pending > 0 { parts.append(pending == 1 ? "1 waits to start" : "\(pending) wait to start") }
		return parts.joined(separator: " and ") + ". Stopping bots pauses them where they are; they carry on when bots starts again, and schedules wait until then."
	}
}
