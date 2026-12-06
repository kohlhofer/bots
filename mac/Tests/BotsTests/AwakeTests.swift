// Keep this Mac awake: what the menu shows when macOS refuses the power assertion.
import Foundation
import Testing
@testable import Bots

@MainActor @Test func keepAwakeThatMacOSRefusesIsWantedButNotHeld() {
	let defaults = UserDefaults(suiteName: "bots-test-\(UUID().uuidString)")!
	var grant = false
	let awake = Awake(defaults: defaults, take: { grant ? 7 : nil })
	awake.set(true)
	#expect(!awake.on && awake.refused && awake.wanted, "the menu shows it as asked for, not held")
	grant = true
	awake.set(true)
	#expect(awake.on && !awake.refused)
	awake.set(false)
	#expect(!awake.on && !awake.refused && !awake.wanted)
}
