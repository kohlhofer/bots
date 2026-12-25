// The window onto the page bots serves on this Mac. It signs in once per launch with a one-time code (Client.signIn), keeps its storage
// as a browser would, and sends every link off 127.0.0.1, or one that asks for a new window, to the default browser: OpenAI's sign-in page,
// a GitHub link, a page a persona names. A download the page starts (a persona's Export, a file from work/, both blob: URLs) is saved
// in ~/Downloads under a name nothing there has yet, and shown in Finder.
import AppKit
import WebKit

@MainActor
final class PageWindow: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, NSWindowDelegate {
	private let client: Client
	private var window: NSWindow?
	private var web: WKWebView?
	private var signedIn = false
	private var signingIn = false
	/** The page asked for (#/approvals), kept until a signed-in page is put on it. */
	private var wanted: String?
	/** The explanation the window shows, so a retry that fails the same way does not reload it. */
	private var shown: Explained?
	private struct Explained: Equatable { let why: SignIn; let start: Bool }
	/** Whether bots is stopped and Start would start it (the menu's own rule), and what Start does; App sets both. */
	var stopped: () -> Bool = { false }
	var start: () -> Void = {}
	private var saving: [ObjectIdentifier: URL] = [:]

	init(client: Client) {
		self.client = client
	}

	/** Shows the window, on `hash` (#/approvals) when one is given. */
	func show(hash: String? = nil) {
		let w = window ?? make()
		NSApp.activate(ignoringOtherApps: true)
		w.makeKeyAndOrderFront(nil)
		if let hash { wanted = hash }
		// Signed in with a page that never loaded (bots restarted under it) is not signed in: start again.
		if signedIn, web?.url == nil { signedIn = false }
		if signedIn {
			go()
			return
		}
		Task { await signIn() }
	}

	private func make() -> NSWindow {
		let config = WKWebViewConfiguration()
		config.websiteDataStore = .default()
		let web = WKWebView(frame: .zero, configuration: config)
		web.navigationDelegate = self
		web.uiDelegate = self
		web.allowsBackForwardNavigationGestures = true
		let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 820), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
		w.title = "Bots"
		w.contentView = web
		w.setFrameAutosaveName("BotsPage")
		w.center()
		w.isReleasedWhenClosed = false
		w.delegate = self
		self.web = web
		window = w
		return w
	}

	private func signIn() async {
		guard let web, !signingIn else { return }
		signingIn = true
		defer { signingIn = false }
		let got = await client.signIn()
		if case .url(let url) = got {
			signedIn = true
			shown = nil
			web.load(URLRequest(url: url))
		} else {
			explain(got)
		}
	}

	private func explain(_ why: SignIn) {
		let now = Explained(why: why, start: why == .notAnswering && stopped())
		guard now != shown else { return }
		shown = now
		web?.loadHTMLString(Self.explanation(why, port: client.place.port, start: now.start), baseURL: nil)
	}

	/** The menu's poll found something out (bots was stopped or started): the explanation on show follows it. */
	func refresh() {
		if let shown, !signedIn { explain(shown.why) }
	}

	/** Puts a signed-in page on the hash asked for. Not while the window explains a failure: the target waits for the sign-in. */
	private func go() {
		guard signedIn, let web, let hash = wanted else { return }
		wanted = nil
		web.evaluateJavaScript("location.hash = \(Self.jsString(hash))")
	}

	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		// The sign-in page puts the window on #/ as it starts its exchange of the code; then the hash asked for, if any. The 0.6 s is a
		// guess, not a signal from the page (docs/known-issues.md, Updates).
		if signedIn, wanted != nil { DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.go() } }
		// For checking the app without screen recording: BOTS_APP_SNAPSHOT=<file.png> writes what the window shows, three seconds in.
		if let out = ProcessInfo.processInfo.environment["BOTS_APP_SNAPSHOT"] {
			DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
				webView.takeSnapshot(with: nil) { image, _ in
					guard let tiff = image?.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return }
					try? png.write(to: URL(fileURLWithPath: out))
				}
			}
		}
	}

	func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
		failed(error)
	}

	func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
		failed(error)
	}

	/** A load that bots did not answer (it was restarting, or stopped) leaves the page explaining that, not white, and signs in again on
	 *  the next Open bots or when bots answers again (retry). */
	private func failed(_ error: any Error) {
		guard !Self.interrupted(error) else { return }
		signedIn = false
		explain(.notAnswering)
	}

	/** Bots answers again (Watch): a visible window that is not signed in signs in, so it does not wait for Open bots. */
	func retry() {
		guard let window, window.isVisible, !signedIn, !signingIn else { return }
		Task { await signIn() }
	}

	/** A load that ended because another took its place (a click, a hash change, a link sent to the browser) is no failure. */
	static func interrupted(_ error: any Error) -> Bool {
		let e = error as NSError
		return (e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled) || (e.domain == "WebKitErrorDomain" && e.code == 102)
	}

	func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
		guard let url = action.request.url else { return decisionHandler(.cancel) }
		// The Start button of the app's own explanation, never of a page bots or anyone else serves.
		if url.scheme == "bots-app" {
			if shown?.start == true, !signedIn, webView.url == nil || webView.url?.scheme == "about" { start() }
			return decisionHandler(.cancel)
		}
		let ours = url.host == "127.0.0.1" && url.port == client.place.port
		// A link with a download attribute: the page's own blob: and data: URLs too, which the default browser cannot open.
		if action.shouldPerformDownload, ours || url.scheme == "blob" || url.scheme == "data" { return decisionHandler(.download) }
		if url.scheme == "about" || ours { return decisionHandler(.allow) }
		NSWorkspace.shared.open(url)
		decisionHandler(.cancel)
	}

	/** A response the window cannot show, or one bots sends as an attachment, is saved rather than shown. */
	func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
		let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
		let attachment = disposition.lowercased().hasPrefix("attachment")
		decisionHandler(response.isForMainFrame && (!response.canShowMIMEType || attachment) ? .download : .allow)
	}

	func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
		download.delegate = self
	}

	func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
		download.delegate = self
	}

	func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping @MainActor (URL?) -> Void) {
		let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? client.place.home.appendingPathComponent("Downloads")
		let to = Self.freeName(in: folder, suggested: suggestedFilename) { FileManager.default.fileExists(atPath: $0.path) }
		saving[ObjectIdentifier(download)] = to
		completionHandler(to)
	}

	func downloadDidFinish(_ download: WKDownload) {
		guard let to = saving.removeValue(forKey: ObjectIdentifier(download)) else { return }
		// The Downloads stack in the Dock bounces for this, as it does for Safari's downloads; Finder shows the file.
		DistributedNotificationCenter.default().post(name: .init("com.apple.DownloadFileFinished"), object: to.path)
		NSWorkspace.shared.activateFileViewerSelecting([to])
	}

	func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
		guard let to = saving.removeValue(forKey: ObjectIdentifier(download)) else { return }
		try? FileManager.default.removeItem(at: to)
		let alert = NSAlert()
		alert.messageText = "The download did not finish"
		alert.informativeText = "\(to.lastPathComponent): \(error.localizedDescription)"
		alert.runModal()
	}

	/** Where a download is saved in `folder`: the page's name, kept to one file name (no folders, no leading dot), and numbered as Finder
	 *  does ("ops 2.zip") when a file of that name is there already. */
	static func freeName(in folder: URL, suggested: String, exists: (URL) -> Bool) -> URL {
		var name = suggested.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-").trimmingCharacters(in: .whitespacesAndNewlines)
		while name.hasPrefix(".") { name.removeFirst() }
		if name.isEmpty { name = "download" }
		let ext = (name as NSString).pathExtension
		let stem = (name as NSString).deletingPathExtension
		var to = folder.appendingPathComponent(name)
		var n = 2
		while exists(to) {
			to = folder.appendingPathComponent(ext.isEmpty ? "\(stem) \(n)" : "\(stem) \(n).\(ext)")
			n += 1
		}
		return to
	}

	func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
		if let url = action.request.url { NSWorkspace.shared.open(url) }
		return nil
	}

	func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
		let panel = NSOpenPanel()
		panel.allowsMultipleSelection = parameters.allowsMultipleSelection
		panel.canChooseDirectories = parameters.allowsDirectories
		panel.begin { completionHandler($0 == .OK ? panel.urls : nil) }
	}

	/** A closed window signs in again when it opens next: the code is one-time, and the page may have forgotten the token meanwhile. */
	func windowWillClose(_ notification: Notification) {
		signedIn = false
	}

	static func jsString(_ s: String) -> String {
		let data = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
		let array = String(decoding: data, as: UTF8.self)
		return String(array.dropFirst().dropLast())
	}

	/** The page the window shows when it could not sign in: what went wrong, by kind. */
	static func explanation(_ why: SignIn, port: Int, start: Bool = false) -> String {
		let (title, body): (String, String)
		switch why {
		case .notAnswering where start:
			title = "bots is stopped"
			body = "<p>Your personas do nothing until it runs again: schedules wait, and messages are kept.</p><p><a class=\"go\" href=\"bots-app:start\">Start bots</a></p>"
		case .unproven:
			title = "This window did not sign in"
			body = "<p>Something answers on port \(port), but it could not show that it is your bots, so the app did not send it your token. If you just updated bots, Stop and then Start it in the menu.</p><p>Otherwise another program may have taken the port while bots was stopped: <code>lsof -nP -iTCP:\(port) -sTCP:LISTEN</code> in Terminal names it.</p>"
		case .url, .notAnswering:
			title = "bots is not answering"
			body = "<p>Nothing answers on this Mac at port \(port) yet. This window signs in by itself once bots answers; if you just installed it or bots is restarting, that takes a few seconds.</p><p>Otherwise, in Terminal, <code>bots service status</code> says whether it runs, and its log is <code>~/Library/Logs/bots.log</code>.</p>"
		case .starting:
			title = "bots is starting"
			body = "<p>bots answers on port \(port) but is not ready yet. This window signs in by itself once it is.</p><p>If it stays like this, its log says why: <code>~/Library/Logs/bots.log</code>.</p>"
		case .noToken:
			title = "This window cannot sign in"
			body = "<p>bots answers on port \(port), but the app cannot read its token, <code>~/.config/bots/token</code>: the file is missing or not readable. bots makes a new one when it starts, so Stop and then Start bots in the menu.</p>"
		case .refused:
			title = "This window cannot sign in"
			body = "<p>bots on port \(port) refused the token in <code>~/.config/bots/token</code>: the file changed after bots started, or this bots runs with another one. Stop and then Start bots in the menu, so it reads the file again.</p>"
		case .busy:
			title = "Too many sign-in links are waiting"
			body = "<p>bots keeps at most five unused sign-in links, each for two minutes. This window tries again by itself; it signs in once one of them is used or runs out.</p>"
		case .failed(let status):
			title = "This window cannot sign in"
			body = "<p>bots on port \(port) answered the sign-in with status \(status). This window tries again by itself; the log says more: <code>~/Library/Logs/bots.log</code>.</p>"
		}
		return """
		<!doctype html><meta charset="utf-8"><style>body{font:15px -apple-system,sans-serif;margin:15vh auto;max-width:34em;padding:0 2em;color:#333}@media(prefers-color-scheme:dark){body{background:#1c1b1a;color:#ddd}}code{background:#8882;padding:1px 4px;border-radius:4px}.go{display:inline-block;background:#0a66d8;color:#fff;text-decoration:none;padding:8px 18px;border-radius:9px;font-weight:600}</style>
		<h2>\(title)</h2>\(body)
		"""
	}
}
