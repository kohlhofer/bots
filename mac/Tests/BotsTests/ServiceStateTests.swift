// What the menu says and offers about the login agent, and which poll's answer the app keeps when polls overlap.
import Foundation
import Testing
@testable import Bots

@Test func aStalePollThatLandsAfterANewerOneIsDropped() {
	var order = PollOrder()
	let slow = order.begin()
	let menu = order.begin()
	do { let r = order.finish(menu); #expect(r, "the newer poll answers first and is applied") }
	do { let r = order.finish(slow); #expect(!r, "the older one, timed out or slow, lands after it and is dropped") }
	let next = order.begin()
	do { let r = order.finish(next); #expect(r) }
}

@Test func anOlderPollThatLandsFirstIsStillApplied() {
	var order = PollOrder()
	let a = order.begin()
	let b = order.begin()
	do { let r = order.finish(a); #expect(r, "nothing newer was applied yet") }
	do { let r = order.finish(b); #expect(r) }
	do { let r = order.finish(b); #expect(!r, "one result is applied once") }
}

@Test func startAndStopFollowTheAgentNotWhetherBotsAnswers() {
	#expect(Service.control(agentInstalled: false, loaded: nil, answering: true) == .none)
	#expect(Service.control(agentInstalled: true, loaded: true, answering: true) == .stop)
	#expect(Service.control(agentInstalled: true, loaded: true, answering: false) == .stop, "starting, or failing and started again by launchd: Stop still works")
	#expect(Service.control(agentInstalled: true, loaded: false, answering: false) == .start)
	#expect(Service.control(agentInstalled: true, loaded: false, answering: true) == .outside, "a bots from a terminal: no Stop that cannot stop it")
	#expect(Service.control(agentInstalled: true, loaded: nil, answering: true) == .stop, "launchctl did not say: whether bots answers decides")
	#expect(Service.control(agentInstalled: true, loaded: nil, answering: false) == .start)
}

@Test func theMenuSaysWhatTheAgentIsDoing() throws {
	let ok = try JSONDecoder().decode(Status.self, from: Data("{\"model\":\"ok\"}".utf8))
	let checking = try JSONDecoder().decode(Status.self, from: Data("{\"model\":\"checking\"}".utf8))
	#expect(Service.stateLine(install: .none, agentInstalled: false, loaded: nil, status: nil) == "bots is not installed yet")
	#expect(Service.stateLine(install: .broken("x"), agentInstalled: false, loaded: nil, status: nil) == "bots is not completely installed")
	#expect(Service.stateLine(install: .broken("x"), agentInstalled: true, loaded: true, status: ok) == "bots is running")
	#expect(Service.stateLine(install: .whole, agentInstalled: true, loaded: true, status: ok) == "bots is running")
	#expect(Service.stateLine(install: .whole, agentInstalled: true, loaded: true, status: checking) == "bots runs, but its model is not ready")
	#expect(Service.stateLine(install: .whole, agentInstalled: true, loaded: true, status: nil) == "bots is starting, or not answering")
	#expect(Service.stateLine(install: .whole, agentInstalled: true, loaded: false, status: nil) == "bots is stopped")
	#expect(Service.stateLine(install: .whole, agentInstalled: true, loaded: false, status: ok) == "bots runs, but not from its login agent")
	#expect(Service.stateLine(install: .whole, agentInstalled: false, loaded: false, status: nil) == "bots is not answering")
}

@Test func theAgentsLabelIsItsFileName() {
	let home = URL(fileURLWithPath: "/tmp/h")
	#expect(Place(home: home, env: [:]).label == "local.bots")
	#expect(Place(home: home, env: ["BOTS_SERVICE_LABEL": "local.bots-2"]).label == "local.bots-2")
}

@Test func anAgentLaunchdDoesNotKnowIsNotLoaded() async {
	// Read-only: launchctl print of a label nothing uses.
	let place = Place(home: URL(fileURLWithPath: "/tmp/h"), env: ["BOTS_SERVICE_LABEL": "local.bots-test-\(UUID().uuidString.prefix(8))"])
	#expect(await Service.loaded(place) == false)
}

@Test func repairIsOfferedForAHalfInstallAndForOneWithNothingToRunIt() {
	#expect(Service.offersRepair(install: .broken("x"), agentInstalled: true, answering: true))
	#expect(Service.offersRepair(install: .whole, agentInstalled: false, answering: false))
	#expect(!Service.offersRepair(install: .whole, agentInstalled: false, answering: true), "bots up in a terminal is a choice")
	#expect(!Service.offersRepair(install: .whole, agentInstalled: true, answering: false), "Start is the way there")
	#expect(!Service.offersRepair(install: .none, agentInstalled: false, answering: false), "Set up is")
}
