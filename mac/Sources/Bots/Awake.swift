// Keep this Mac awake while the app runs, for schedules that must run on time: one power assertion that stops idle sleep (the display may
// still sleep). A closed lid or a sleep chosen from the menu still sleeps. Off by default; the choice is kept in the app's defaults.
import Foundation
import IOKit.pwr_mgt

@MainActor
final class Awake {
	private var assertion: IOPMAssertionID = 0
	private(set) var on = false
	private let defaults: UserDefaults
	static let key = "keepAwake"

	init(defaults: UserDefaults = .standard) {
		self.defaults = defaults
		if defaults.bool(forKey: Self.key) { set(true) }
	}

	func set(_ want: Bool) {
		defaults.set(want, forKey: Self.key)
		if want == on { return }
		if want {
			var id: IOPMAssertionID = 0
			let ok = IOPMAssertionCreateWithName(kIOPMAssertPreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), "Bots keeps this Mac awake for schedules" as CFString, &id)
			if ok == kIOReturnSuccess {
				assertion = id
				on = true
			}
		} else {
			IOPMAssertionRelease(assertion)
			assertion = 0
			on = false
		}
	}
}
