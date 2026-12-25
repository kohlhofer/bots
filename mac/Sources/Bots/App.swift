// The app: a menu-bar item and a window onto the bots that runs on this Mac. bots itself stays the login agent (`bots service install`), so
// quitting the app never stops it, and a phone or another computer on the tailnet reaches it as before. Start and Stop in the menu load and
// unload that agent (Service.swift). On a Mac without bots the app opens Setup instead. The menu says whether bots answers, the model's
// state and how many approvals wait, and holds Keep this Mac awake and Open at login.
import AppKit
import ServiceManagement
import UserNotifications

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate, NSMenuDelegate {
	let place = Place()
	lazy var client = Client(place: place)
	lazy var page = PageWindow(client: client)
	lazy var watch = Watch(client: client)
	let awake = Awake()
	let setup = Setup()
	private var item: NSStatusItem?
	private var busy = false
	private var busyTitle = ""
	private let menu = NSMenu()

	func applicationDidFinishLaunching(_ notification: Notification) {
		NSApp.mainMenu = mainMenu()
		UNUserNotificationCenter.current().delegate = self
		let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
		item.button?.image = NSImage(systemSymbolName: "circle.hexagongrid", accessibilityDescription: "Bots")
		item.menu = menu
		menu.delegate = self
		self.item = item
		watch.changed = { [weak self] in
			guard let self else { return }
			self.refresh()
			if self.watch.answered { self.page.retry() } else { self.page.refresh() }
		}
		page.stopped = { [weak self] in
			guard let self else { return false }
			return !self.busy && Service.control(agentInstalled: self.place.agentInstalled, loaded: self.watch.loaded, answering: self.watch.last != nil) == .start
		}
		page.start = { [weak self] in self?.startBots() }
		setup.done = { [weak self] in
			guard let self else { return }
			self.watch.start()
			// The login agent was just loaded: give bots a moment to listen before the window signs in.
			DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.page.show() }
		}
		if place.install != .none { watch.start() }
		openMain()
		refresh()
	}

	/** The window for the state bots is in: its page, or Setup when it is not installed or not completely. */
	private func openMain() {
		switch place.install {
		case .whole: page.show()
		case .none: setup.show()
		// Whatever is missing, a bots that answers is worth more than a window about repairs; the menu keeps offering Repair….
		case .broken(let why): watch.answered ? page.show() : setup.show(repair: why)
		}
	}

	func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
		if !flag { openMain() }
		return true
	}

	/** Closing the window leaves the app in the menu bar; bots runs on either way. */
	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

	func menuWillOpen(_ menu: NSMenu) {
		Task { await watch.tick() }
	}

	private func refresh() {
		menu.removeAllItems()
		let s = watch.last
		let agentInstalled = place.agentInstalled
		let install = place.install
		let state = Service.stateLine(install: install, agentInstalled: agentInstalled, loaded: watch.loaded, status: s)
		menu.addItem(NSMenuItem(title: state, action: nil, keyEquivalent: ""))
		if let n = s?.approvals, n > 0 {
			let a = NSMenuItem(title: n == 1 ? "1 approval waiting…" : "\(n) approvals waiting…", action: #selector(openApprovals), keyEquivalent: "")
			a.target = self
			menu.addItem(a)
		}
		menu.addItem(.separator())
		add(install == .none ? "Set up bots…" : "Open bots", #selector(openPage), "o")
		if install == .whole { add("Settings", #selector(openSettings), ",") }
		if Service.offersRepair(install: install, agentInstalled: agentInstalled, answering: s != nil) {
			let r = add("Repair…", #selector(repair), "")
			r.toolTip = "Runs the installer again. It keeps your personas and settings, fetches what is missing and starts bots."
		}
		if install == .whole && agentInstalled {
			menu.addItem(.separator())
			if busy { menu.addItem(NSMenuItem(title: busyTitle, action: nil, keyEquivalent: "")) }
			else {
				switch Service.control(agentInstalled: agentInstalled, loaded: watch.loaded, answering: s != nil) {
				case .start: add("Start bots", #selector(startBots), "")
				case .stop: add("Stop bots…", #selector(stopBots), "")
				case .outside:
					// Stop could not stop it, and Start would find the port taken: say where it is stopped instead.
					let i = NSMenuItem(title: "Started outside the app: stop it where it runs", action: nil, keyEquivalent: "")
					i.toolTip = "The login agent is not loaded, so this bots was started some other way, most likely in Terminal (Ctrl-C there stops it). Start works once it is stopped."
					menu.addItem(i)
				case .none: break
				}
			}
		}
		menu.addItem(.separator())
		let keep = add("Keep this Mac awake", #selector(toggleAwake), "")
		keep.state = awake.on ? .on : awake.refused ? .mixed : .off
		keep.toolTip = awake.refused
			? "Asked for, but macOS refused to keep this Mac awake, so it may sleep when idle. Choose this to turn it off; choosing it again tries once more."
			: "While the app runs, the Mac does not sleep when idle, so schedules run on time. The display still sleeps."
		let login = add("Open at login", #selector(toggleLogin), "")
		login.state = SMAppService.mainApp.status == .enabled ? .on : .off
		menu.addItem(.separator())
		add("Show the log", #selector(openLog), "")
		let copy = add("Copy diagnostics", #selector(copyDiagnostics), "")
		copy.toolTip = "Versions and what runs, to paste into a bug report. No log, no keys, nothing your personas wrote."
		add("Quit (bots keeps running)", #selector(quit), "q")
		item?.button?.appearsDisabled = s == nil
	}

	@discardableResult
	private func add(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
		let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
		i.target = self
		menu.addItem(i)
		return i
	}

	@objc private func openPage() { openMain() }
	@objc private func repair() {
		if case .broken(let why) = place.install { setup.show(repair: why) } else { setup.show(repair: "nothing keeps bots running on this Mac") }
	}

	@objc private func copyDiagnostics() {
		Task {
			let text = await Diagnostics.gather(place, watch: watch).text
			NSPasteboard.general.clearContents()
			NSPasteboard.general.setString(text, forType: .string)
		}
	}

	@objc private func openApprovals() { page.show(hash: "#/approvals") }
	@objc private func openSettings() { page.show(hash: "#/settings") }
	@objc private func openLog() { NSWorkspace.shared.open(place.home.appendingPathComponent("Library/Logs/bots.log")) }
	@objc private func quit() { NSApp.terminate(nil) }

	@objc private func startBots() { service("start", "Starting bots…") }

	@objc private func stopBots() {
		let s = watch.last
		if let warning = Service.stopWarning(running: s?.running?.count ?? 0, pending: s?.pending?.count ?? 0) {
			let alert = NSAlert()
			alert.messageText = "Stop bots now?"
			alert.informativeText = warning
			alert.addButton(withTitle: "Stop bots")
			alert.addButton(withTitle: "Cancel")
			NSApp.activate(ignoringOtherApps: true)
			if alert.runModal() != .alertFirstButtonReturn { return }
		}
		service("stop", "Stopping bots…")
	}

	private func service(_ sub: String, _ title: String) {
		busy = true
		busyTitle = title
		refresh()
		Task {
			let (ok, said) = await Service.run(place, sub)
			busy = false
			await watch.tick()
			refresh()
			if !ok {
				let alert = NSAlert()
				alert.messageText = sub == "start" ? "bots did not start" : "bots did not stop"
				alert.informativeText = said.isEmpty ? "bots service \(sub) failed. Show the log says more." : said
				alert.addButton(withTitle: "OK")
				if sub == "start" { alert.addButton(withTitle: "Repair…") }
				NSApp.activate(ignoringOtherApps: true)
				if alert.runModal() == .alertSecondButtonReturn { setup.show(repair: "bots did not start") }
			}
		}
	}

	@objc private func toggleAwake() {
		// Asked for but refused shows as mixed: choosing it turns the wish off, as it would a held one.
		awake.set(!awake.wanted)
		refresh()
	}

	@objc private func toggleLogin() {
		do {
			if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
		} catch {
			let alert = NSAlert()
			alert.messageText = "Open at login could not be changed"
			alert.informativeText = error.localizedDescription
			alert.runModal()
		}
		refresh()
	}

	/** A notification opens what it is about: the Approvals page. */
	nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
		let hash = response.notification.request.content.userInfo["hash"] as? String ?? "#/approvals"
		Task { @MainActor in self.page.show(hash: hash) }
		done()
	}

	nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
		done([.banner, .sound])
	}

	private func mainMenu() -> NSMenu {
		let main = NSMenu()
		let appItem = NSMenuItem()
		main.addItem(appItem)
		let app = NSMenu()
		app.addItem(withTitle: "About Bots", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
		app.addItem(.separator())
		app.addItem(withTitle: "Hide Bots", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
		app.addItem(withTitle: "Quit Bots", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
		appItem.submenu = app
		let editItem = NSMenuItem()
		main.addItem(editItem)
		let edit = NSMenu(title: "Edit")
		edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
		edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
		edit.addItem(.separator())
		edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
		edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
		edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
		edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
		editItem.submenu = edit
		let windowItem = NSMenuItem()
		main.addItem(windowItem)
		let window = NSMenu(title: "Window")
		window.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
		window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
		windowItem.submenu = window
		NSApp.windowsMenu = window
		return main
	}
}
