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
	if (s.approvals ?? 0) > 0 { return "needs" }
	if !(s.running ?? []).isEmpty { return "busy" }
	return "quiet"
}

@MainActor
final class Watch {
	private let client: Client
	private var timer: Timer?
	private(set) var last: Status?
	private(set) var answered = false
	private var mood: String?
	var changed: (() -> Void)?

	init(client: Client) {
		self.client = client
	}

	func start() {
		UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
		Task { await tick() }
		timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
			Task { @MainActor in await self?.tick() }
		}
	}

	func tick() async {
		let now = await client.status()
		let arrived = newApprovals(before: last, now: now)
		answered = now != nil
		// A bots that stopped answering forgets the count, so its return is not taken for new approvals.
		last = now
		if arrived > 0 { notify(arrived, total: now?.approvals ?? arrived) }
		let waiting = now?.approvals ?? 0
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
