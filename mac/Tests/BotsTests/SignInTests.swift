// Why the window could not sign in: each failure says its own thing, not "bots is not answering" for all of them.
import Foundation
import Testing
@testable import Bots

@Test func aSignInAnswerSaysWhichWayItFailed() {
	let base = URL(string: "http://127.0.0.1:7801")!
	#expect(SignIn.of(status: 200, code: "abc", base: base) == .url(URL(string: "http://127.0.0.1:7801/#/signin/abc")!))
	#expect(SignIn.of(status: 200, code: nil, base: base) == .failed(200), "an answer without a code")
	#expect(SignIn.of(status: 401, code: nil, base: base) == .refused)
	#expect(SignIn.of(status: 429, code: nil, base: base) == .busy)
	#expect(SignIn.of(status: 503, code: nil, base: base) == .starting)
	#expect(SignIn.of(status: 500, code: nil, base: base) == .failed(500))
}

@MainActor @Test func onlyNothingAnsweringIsCalledNotAnswering() {
	let notAnswering = PageWindow.explanation(.notAnswering, port: 7801)
	#expect(notAnswering.contains("bots is not answering") && notAnswering.contains("port 7801"))
	for why in [SignIn.noToken, .refused, .unproven, .busy, .starting, .failed(500)] {
		#expect(!PageWindow.explanation(why, port: 7801).contains("not answering"), "\(why)")
	}
	#expect(PageWindow.explanation(.noToken, port: 7801).contains("~/.config/bots/token"))
	#expect(PageWindow.explanation(.unproven, port: 7801).contains("did not send it your token"))
	#expect(PageWindow.explanation(.notAnswering, port: 7801, start: true).contains("bots-app:start"))
	#expect(!notAnswering.contains("bots-app:start"), "no Start when the menu has none")
	#expect(PageWindow.explanation(.busy, port: 7801).contains("Too many sign-in links"))
}

@Test func noTokenFileIsNoToken() async {
	let home = FileManager.default.temporaryDirectory.appendingPathComponent("bots-app-\(UUID().uuidString)")
	// Nothing is asked over the network: the missing token is found first.
	let client = Client(place: Place(home: home, env: [:]))
	#expect(await client.signIn() == .noToken)
}

@Test func theTokenIsSentOnlyToAListenerThatProvesItHoldsIt() {
	// The value src/prove.ts gives for the same token, port and nonce.
	let nonce = String(repeating: "ab", count: 32)
	let expected = Proof.expected(token: String(repeating: "t", count: 64), port: 7801, nonce: nonce)
	#expect(expected == "f74ffcbc6c876abd081a713609c80f6808f79abb0eea3d381eff4bcf3ae16897")
	#expect(Proof.of(status: 200, proof: expected, expected: expected, proves: true) == .good)
	#expect(Proof.of(status: 200, proof: "00", expected: expected, proves: false) == .wrong, "a wrong proof is wrong whatever the version")
	#expect(Proof.of(status: 200, proof: nil, expected: expected, proves: true) == .wrong)
	#expect(Proof.of(status: 401, proof: nil, expected: expected, proves: true) == .wrong, "a bots that should know the question")
	#expect(Proof.of(status: 401, proof: nil, expected: expected, proves: false) == .older)
	#expect(Proof.of(status: nil, proof: nil, expected: expected, proves: true) == .silent)
}

@Test func onlyAKnownOlderVersionIsExcusedFromTheProof() {
	#expect(!Place.proves("0.7.25"))
	#expect(!Place.proves("0.6.99"))
	#expect(Place.proves("0.7.26"))
	#expect(Place.proves("0.8.0"))
	#expect(Place.proves("1.0.0-rc.1"))
	#expect(Place.proves(nil))
	#expect(Place.proves("nonsense"))
}
