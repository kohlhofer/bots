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
	for why in [SignIn.noToken, .refused, .busy, .starting, .failed(500)] {
		#expect(!PageWindow.explanation(why, port: 7801).contains("not answering"), "\(why)")
	}
	#expect(PageWindow.explanation(.noToken, port: 7801).contains("~/.config/bots/token"))
	#expect(PageWindow.explanation(.busy, port: 7801).contains("Too many sign-in links"))
}

@Test func noTokenFileIsNoToken() async {
	let home = FileManager.default.temporaryDirectory.appendingPathComponent("bots-app-\(UUID().uuidString)")
	// Nothing is asked over the network: the missing token is found first.
	let client = Client(place: Place(home: home, env: [:]))
	#expect(await client.signIn() == .noToken)
}
