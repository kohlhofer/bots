// What the menu bar shows and what the app tells the owner: GET /api/status every 15 seconds while the app runs. A rise in the number of
// waiting approvals is a notification that opens the Approvals page; nothing about the card itself is in it, so nothing of a card is
// shown on the lock screen. The first answer after launch only sets the count: the page shows what was already waiting.
import AppKit
import UserNotifications

/** What changed between two answers, for the notification: how many approvals arrived. Pure, so a test covers it. */
func newApprovals(before: Status?, now: Status?) -> Int {
	guard let b = before?.approvals, let n = now?.approvals else { return 0 }
	return max(0, n - b)
}

/** The house's mood for the Dock icon, as the page's swarm shows it: a card waits on the owner ("needs"), some bot is working ("busy"),
 * or all is quiet. Nil when bots does not answer, so the Dock keeps the plain icon. Pure, so a test covers it. */
func dockMood(_ s: Status?) -> String? {
	guard let s else { return nil }
	if (s.needs_you ?? s.approvals ?? 0) > 0 { return "needs" }
	if !(s.running ?? []).isEmpty { return "busy" }
	return "quiet"
}

/** The order of polls. Polls overlap (the timer, the menu opening, Start or Stop each start one), and each awaits its request: only a
 *  result newer than the one applied last is applied, so a slow or timed-out poll that lands after a newer one is dropped instead of
 *  rolling the count back (a lost or a repeated notification). Pure, so a test covers it. */
struct PollOrder {
	private var started = 0
	private var applied = 0

	/** A new poll's number. */
	mutating func begin() -> Int {
		started += 1
		return started
	}

	/** Whether poll `id`'s result is to be applied: true when no newer poll's result was applied before it. */
	mutating func finish(_ id: Int) -> Bool {
		guard id > applied else { return false }
		applied = id
		return true
	}
}

@MainActor
final class Watch {
	private let client: Client
	private var timer: Timer?
	private(set) var last: Status?
	private(set) var answered = false
	/** Whether the login agent is loaded, as launchctl says; nil when it did not say (Service.loaded). */
	private(set) var loaded: Bool?
	private var order = PollOrder()
	private var mood: String?
	var changed: (() -> Void)?

	init(client: Client) {
		self.client = client
	}

	/** Whether what answers holds this Mac's token, for Copy diagnostics. */
	func proof() async -> Proof? {
		guard let token = client.place.token, !token.isEmpty else { return nil }
		return await client.proof(token)
	}

	func start() {
		guard timer == nil else { return }
		UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
		Task { await tick() }
		timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
			Task { @MainActor in await self?.tick() }
		}
	}

	func tick() async {
		let id = order.begin()
		let place = client.place
		async let status = client.status()
		async let agent: Bool? = place.agentInstalled ? Service.loaded(place) : false
		let (now, on) = await (status, agent)
		guard order.finish(id) else { return }
		loaded = on
		let arrived = newApprovals(before: last, now: now)
		answered = now != nil
		// A bots that stopped answering forgets the count, so its return is not taken for new approvals.
		last = now
		if arrived > 0 { notify(arrived, total: now?.approvals ?? arrived) }
		let waiting = now?.needs_you ?? now?.approvals ?? 0
		NSApp.dockTile.badgeLabel = waiting > 0 ? String(waiting) : nil
		showMood(dockMood(now))
		changed?()
	}

	/** The Dock icon follows the mood: busy is the app's own icon, needs and quiet are its two variants in the bundle (mac/build.sh).
	 * A still picture, redrawn only when the mood changes; nil puts back the app's own icon. */
	private func showMood(_ next: String?) {
		guard next != mood else { return }
		mood = next
		guard let next, next != "busy", let url = Bundle.main.url(forResource: "icon-" + next, withExtension: "svg"), let image = NSImage(contentsOf: url) else {
			NSApp.applicationIconImage = nil
			return
		}
		NSApp.applicationIconImage = image
	}

	private func notify(_ arrived: Int, total: Int) {
		let content = UNMutableNotificationContent()
		content.title = arrived == 1 ? "An approval is waiting" : "\(arrived) approvals are waiting"
		content.body = total == 1 ? "A persona asks before it acts. Open it to see exactly what would happen." : "\(total) wait in all. Open them to see exactly what would happen."
		content.sound = .default
		content.userInfo = ["hash": "#/approvals"]
		UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
	}
}
