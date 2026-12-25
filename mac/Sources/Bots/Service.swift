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

	/** Whether the login agent is loaded: a read-only `launchctl print gui/<uid>/<label>`, as `bots service status` asks. Nil when launchctl
	 *  did not answer within 5 seconds or could not run, and the menu falls back to whether bots answers. */
	static func loaded(_ place: Place) async -> Bool? {
		let target = "gui/\(getuid())/\(place.label)"
		return await withCheckedContinuation { done in
			DispatchQueue.global().async {
				let p = Process()
				p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
				p.arguments = ["print", target]
				p.standardOutput = FileHandle.nullDevice
				p.standardError = FileHandle.nullDevice
				let finished = DispatchSemaphore(value: 0)
				p.terminationHandler = { _ in finished.signal() }
				do { try p.run() } catch {
					done.resume(returning: nil)
					return
				}
				if finished.wait(timeout: .now() + 5) == .timedOut && p.isRunning {
					p.terminate()
					done.resume(returning: nil)
					return
				}
				p.waitUntilExit()
				done.resume(returning: p.terminationStatus == 0)
			}
		}
	}

	/** What the menu offers for the login agent. */
	enum Control: Equatable {
		/** No agent to start or stop. */
		case none
		case start
		case stop
		/** bots answers, but the agent is not loaded: it was started some other way (a terminal), and Stop could not stop it. */
		case outside
	}

	/** The control follows the agent, not whether bots answers: a loaded agent that does not answer (starting, or failing and started again
	 *  by launchd) can still be stopped, and a bots from a terminal cannot be stopped from here. Without an answer from launchctl, whether
	 *  bots answers decides, as before. Pure, so a test covers it. */
	static func control(agentInstalled: Bool, loaded: Bool?, answering: Bool) -> Control {
		guard agentInstalled else { return .none }
		switch loaded {
		case true?: return .stop
		case false?: return answering ? .outside : .start
		case nil: return answering ? .stop : .start
		}
	}

	/** Whether the menu offers Repair…: the installer did not finish, or it finished without its last step (no login agent) and nothing answers. */
	static func offersRepair(install: Place.Install, agentInstalled: Bool, answering: Bool) -> Bool {
		if case .broken = install { return true }
		return install == .whole && !agentInstalled && !answering
	}

	/** The menu's first line. Pure, so a test covers it. */
	static func stateLine(install: Place.Install, agentInstalled: Bool, loaded: Bool?, status: Status?) -> String {
		if install == .none { return "bots is not installed yet" }
		if case .broken = install, status == nil { return "bots is not completely installed" }
		guard let s = status else {
			if agentInstalled && loaded == true { return "bots is starting, or not answering" }
			if agentInstalled && loaded == false { return "bots is stopped" }
			return "bots is not answering"
		}
		if agentInstalled && loaded == false { return "bots runs, but not from its login agent" }
		return s.model == "ok" ? "bots is running" : "bots runs, but its model is not ready"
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
