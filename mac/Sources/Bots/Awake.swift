// Keep this Mac awake while the app runs, for schedules that must run on time: one power assertion that stops idle sleep (the display may
// still sleep). A closed lid or a sleep chosen from the menu still sleeps. Off by default; the choice is kept in the app's defaults.
import Foundation
import IOKit.pwr_mgt

@MainActor
final class Awake {
	private var assertion: IOPMAssertionID = 0
	private(set) var on = false
	/** Wanted but not held: macOS refused the assertion. The menu shows it as such, and the next choice or launch tries again. */
	private(set) var refused = false
	private let defaults: UserDefaults
	private let take: () -> IOPMAssertionID?
	static let key = "keepAwake"

	init(defaults: UserDefaults = .standard, take: @escaping () -> IOPMAssertionID? = Awake.hold) {
		self.defaults = defaults
		self.take = take
		if defaults.bool(forKey: Self.key) { set(true) }
	}

	/** Whether the owner asked for it, held or not. */
	var wanted: Bool { defaults.bool(forKey: Self.key) }

	nonisolated static func hold() -> IOPMAssertionID? {
		var id: IOPMAssertionID = 0
		let ok = IOPMAssertionCreateWithName(kIOPMAssertPreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), "Bots keeps this Mac awake for schedules" as CFString, &id)
		return ok == kIOReturnSuccess ? id : nil
	}

	func set(_ want: Bool) {
		defaults.set(want, forKey: Self.key)
		if want == on {
			refused = false
			return
		}
		if want {
			if let id = take() {
				assertion = id
				on = true
				refused = false
			} else {
				refused = true
			}
		} else {
			IOPMAssertionRelease(assertion)
			assertion = 0
			on = false
			refused = false
		}
	}
}
