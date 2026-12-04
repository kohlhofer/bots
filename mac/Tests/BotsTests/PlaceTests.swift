// What the app reads from the files bots writes: the port from the login agent or bots.yaml, and when an approval notification is due.
import Foundation
import Testing
@testable import Bots

@Test func yamlPortReadsTheTopLevelKeyOnly() {
	#expect(Place.yamlPort("concurrency: 2\nport: 7791  # mine\n") == 7791)
	#expect(Place.yamlPort("model:\n  port: 1\n") == nil)
	#expect(Place.yamlPort("port: nope\n") == nil)
	#expect(Place.yamlPort("port: 70000\n") == nil)
}

@Test func thePortComesFromTheAgentThenBotsYamlThenTheDefault() throws {
	let home = FileManager.default.temporaryDirectory.appendingPathComponent("bots-app-\(UUID().uuidString)")
	defer { try? FileManager.default.removeItem(at: home) }
	try FileManager.default.createDirectory(at: home.appendingPathComponent("Bots"), withIntermediateDirectories: true)
	let place = Place(home: home, env: [:])
	#expect(place.port == 7766)
	try "port: 7800\n".write(to: home.appendingPathComponent("Bots/bots.yaml"), atomically: true, encoding: .utf8)
	#expect(place.port == 7800)
	try FileManager.default.createDirectory(at: place.agent.deletingLastPathComponent(), withIntermediateDirectories: true)
	let plist: [String: Any] = ["EnvironmentVariables": ["BOTS_PORT": "7900", "BOTS_HOUSE": home.appendingPathComponent("Bots").path]]
	try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: place.agent)
	#expect(place.port == 7900)
	#expect(place.installed == false)
}

@Test func theDockMoodIsNeedsThenBusyThenQuiet() throws {
	let s = { (json: String) -> Status in try! JSONDecoder().decode(Status.self, from: Data(json.utf8)) }
	#expect(dockMood(nil) == nil, "bots not answering keeps the plain icon")
	#expect(dockMood(s("{\"model\":\"ok\",\"approvals\":0,\"running\":[]}")) == "quiet")
	#expect(dockMood(s("{\"model\":\"ok\",\"approvals\":0,\"running\":[{\"persona\":\"ops\"}]}")) == "busy")
	#expect(dockMood(s("{\"model\":\"ok\",\"approvals\":2,\"running\":[{\"persona\":\"ops\"}]}")) == "needs", "a card waiting wins over a run")
}

@Test func onlyARiseInApprovalsNotifies() throws {
	let s = { (n: Int?) -> Status in try! JSONDecoder().decode(Status.self, from: Data((n.map { "{\"model\":\"ok\",\"approvals\":\($0)}" } ?? "{\"model\":\"ok\"}").utf8)) }
	#expect(newApprovals(before: nil, now: s(3)) == 0, "the first answer only sets the count")
	#expect(newApprovals(before: s(1), now: s(3)) == 2)
	#expect(newApprovals(before: s(3), now: s(1)) == 0)
	#expect(newApprovals(before: s(1), now: nil) == 0, "a bots that stopped answering")
	#expect(newApprovals(before: s(nil), now: s(2)) == 0, "an older bots that does not count")
}

@Test func stopAsksFirstOnlyWhenWorkIsGoing() {
	#expect(Service.stopWarning(running: 0, pending: 0) == nil)
	#expect(Service.stopWarning(running: 1, pending: 0)?.hasPrefix("1 run is going. ") == true)
	#expect(Service.stopWarning(running: 2, pending: 1)?.hasPrefix("2 runs are going and 1 waits to start. ") == true)
}

@Test func serviceRunsWithTheAgentsHouseAndPort() throws {
	let home = FileManager.default.temporaryDirectory.appendingPathComponent("bots-app-\(UUID().uuidString)")
	defer { try? FileManager.default.removeItem(at: home) }
	let place = Place(home: home, env: [:])
	#expect(Service.environment(place, base: ["HOME": home.path]) == ["HOME": home.path])
	try FileManager.default.createDirectory(at: place.agent.deletingLastPathComponent(), withIntermediateDirectories: true)
	let plist: [String: Any] = ["EnvironmentVariables": ["BOTS_PORT": "7900", "BOTS_HOUSE": "/h", "PATH": "/agent/bin"]]
	try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: place.agent)
	#expect(Service.environment(place, base: ["HOME": home.path, "PATH": "/usr/bin"]) == ["HOME": home.path, "PATH": "/usr/bin", "BOTS_PORT": "7900", "BOTS_HOUSE": "/h"])
}

@Test @MainActor func aLoadAnotherTookOverIsNoFailureButARefusedConnectionIs() {
	#expect(PageWindow.interrupted(NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)))
	#expect(PageWindow.interrupted(NSError(domain: "WebKitErrorDomain", code: 102)))
	#expect(!PageWindow.interrupted(NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost)))
	#expect(!PageWindow.interrupted(NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost)))
}
