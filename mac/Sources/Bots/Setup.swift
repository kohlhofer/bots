// First launch on a Mac without bots: one window that asks for the owner's name and runs the installer that ships inside the app
// (install/install.sh, the same one `curl ... | bash` runs), showing its output as it goes. The installer downloads the latest release and
// its Node, makes the house, and installs the login agent; nothing here needs Terminal or an admin password. Running it again repairs.
import AppKit

@MainActor
final class Setup: NSObject, NSWindowDelegate {
	private var window: NSWindow?
	private let output = NSTextView()
	private let name = NSTextField()
	private let button = NSButton(title: "Install bots", target: nil, action: nil)
	private let said = NSTextField(labelWithString: "")
	private var process: Process?
	private let title = NSTextField(labelWithString: "")
	private let line = NSTextField(wrappingLabelWithString: "")
	private let ask = NSTextField(labelWithString: "What should the personas call you?")
	/** Repairing: bots was installed before, so the button says Repair and the name is not asked for. */
	private var repairing = false
	var done: (() -> Void)?

	/** The installer inside the app bundle. */
	static var script: URL? { Bundle.main.url(forResource: "install", withExtension: "sh") }

	/** Opens the window for a first install, or to repair one: `missing` says what is not there. */
	func show(repair missing: String? = nil) {
		if process == nil { words(missing) }
		if let window {
			window.makeKeyAndOrderFront(nil)
			return
		}
		let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 620, height: 520), styleMask: [.titled, .closable], backing: .buffered, defer: false)
		w.title = "Set up bots"
		w.isReleasedWhenClosed = false
		w.delegate = self
		title.font = .systemFont(ofSize: 20, weight: .semibold)
		name.stringValue = NSFullUserName().split(separator: " ").first.map(String.init) ?? ""
		name.placeholderString = "Your first name"
		button.target = self
		button.action = #selector(install)
		button.keyEquivalent = "\r"
		button.bezelColor = .controlAccentColor
		output.isEditable = false
		output.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
		let scroll = NSScrollView()
		scroll.documentView = output
		scroll.hasVerticalScroller = true
		output.autoresizingMask = [.width]
		said.textColor = .secondaryLabelColor
		let stack = NSStackView(views: [title, line, ask, name, button, said, scroll])
		stack.orientation = .vertical
		stack.alignment = .leading
		stack.spacing = 12
		stack.edgeInsets = NSEdgeInsets(top: 24, left: 24, bottom: 24, right: 24)
		stack.translatesAutoresizingMaskIntoConstraints = false
		let content = NSView()
		content.addSubview(stack)
		NSLayoutConstraint.activate([
			stack.leadingAnchor.constraint(equalTo: content.leadingAnchor), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
			stack.topAnchor.constraint(equalTo: content.topAnchor), stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
			name.widthAnchor.constraint(equalToConstant: 260), line.widthAnchor.constraint(equalToConstant: 572),
			scroll.widthAnchor.constraint(equalToConstant: 572), scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 180),
		])
		w.contentView = content
		w.center()
		window = w
		NSApp.activate(ignoringOtherApps: true)
		w.makeKeyAndOrderFront(nil)
	}

	private func words(_ missing: String?) {
		repairing = missing != nil
		if let missing {
			title.stringValue = "Repair bots"
			line.stringValue = "\(missing.prefix(1).uppercased() + missing.dropFirst()). Repair runs the installer again: it keeps what is good, fetches the rest and starts bots. Your personas, their memory and your settings stay as they are."
		} else {
			title.stringValue = "bots runs your personas on this Mac"
			line.stringValue = "It installs into your own folders, needs no admin password, and keeps running in the background after you close this window. Your personas and everything they keep live in a folder called Bots in your home folder."
		}
		ask.isHidden = repairing
		name.isHidden = repairing
		button.title = repairing ? "Repair" : "Install bots"
		said.stringValue = ""
	}

	@objc private func install() {
		guard process == nil, let script = Self.script else {
			if Self.script == nil { said.stringValue = "This copy of the app has no installer inside it. Download the app again." }
			return
		}
		let who = name.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
		button.isEnabled = false
		name.isEnabled = false
		said.stringValue = "\(repairing ? "Repairing" : "Installing"). This takes a minute or two: it downloads bots and the Node it runs on."
		output.string = ""
		let p = Process()
		p.executableURL = URL(fileURLWithPath: "/bin/bash")
		p.arguments = [script.path, "--no-open"] + (who.isEmpty || who.hasPrefix("-") ? [] : ["--name", who])
		let pipe = Pipe()
		p.standardOutput = pipe
		p.standardError = pipe
		pipe.fileHandleForReading.readabilityHandler = { [weak self] h in
			let text = String(decoding: h.availableData, as: UTF8.self)
			guard !text.isEmpty else { return }
			Task { @MainActor in self?.append(text) }
		}
		p.terminationHandler = { [weak self] p in
			let code = p.terminationStatus
			Task { @MainActor in self?.finished(code) }
		}
		do {
			try p.run()
			process = p
		} catch {
			said.stringValue = "The installer did not start: \(error.localizedDescription)"
			button.isEnabled = true
			name.isEnabled = true
		}
	}

	private func append(_ text: String) {
		// The installer prints its steps in bold with terminal codes; the window shows the words.
		let plain = text.replacingOccurrences(of: "\u{1B}\\[[0-9;]*m", with: "", options: .regularExpression)
		output.textStorage?.append(NSAttributedString(string: plain, attributes: [.font: output.font!, .foregroundColor: NSColor.labelColor]))
		output.scrollToEndOfDocument(nil)
	}

	private func finished(_ code: Int32) {
		process = nil
		if code == 0 {
			said.stringValue = "bots is installed and running."
			window?.close()
			done?()
		} else {
			said.stringValue = "The install stopped (status \(code)). The lines below say why; Try again goes on and keeps what is done."
			button.title = "Try again"
			button.isEnabled = true
			name.isEnabled = true
		}
	}
}
