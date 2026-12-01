// The window onto the page bots serves on this Mac. It signs in once per launch with a one-time code (Client.signInURL), keeps its storage
// as a browser would, and sends every link off 127.0.0.1, or one that asks for a new window, to the default browser: OpenAI's sign-in page,
// a GitHub link, a page a persona names.
import AppKit
import WebKit

@MainActor
final class PageWindow: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
	private let client: Client
	private var window: NSWindow?
	private var web: WKWebView?
	private var signedIn = false
	private var signingIn = false
	private var wanted: String?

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
		if let url = await client.signInURL() {
			signedIn = true
			web.load(URLRequest(url: url))
		} else {
			web.loadHTMLString(Self.notAnswering(port: client.place.port), baseURL: nil)
		}
	}

	private func go() {
		guard let web, let hash = wanted else { return }
		wanted = nil
		web.evaluateJavaScript("location.hash = \(Self.jsString(hash))")
	}

	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		// The sign-in page puts the window on #/ once it has the token; then the hash asked for, if any.
		if wanted != nil { DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.go() } }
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
		web?.loadHTMLString(Self.notAnswering(port: client.place.port), baseURL: nil)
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
		if url.scheme == "about" || url.host == "127.0.0.1" && url.port == client.place.port { return decisionHandler(.allow) }
		NSWorkspace.shared.open(url)
		decisionHandler(.cancel)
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

	static func notAnswering(port: Int) -> String {
		"""
		<!doctype html><meta charset="utf-8"><style>body{font:15px -apple-system,sans-serif;margin:15vh auto;max-width:34em;padding:0 2em;color:#333}@media(prefers-color-scheme:dark){body{background:#1c1b1a;color:#ddd}}code{background:#8882;padding:1px 4px;border-radius:4px}</style>
		<h2>bots is not answering</h2><p>Nothing answers on this Mac at port \(port) yet. This window signs in by itself once bots answers; if you just installed it or bots is restarting, that takes a few seconds.</p>
		<p>Otherwise, in Terminal, <code>bots service status</code> says whether it runs, and its log is <code>~/Library/Logs/bots.log</code>.</p>
		"""
	}
}
