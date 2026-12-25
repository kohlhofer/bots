// The requests the app makes to bots: GET /api/status, which needs no token and says whether bots answers, the model's state and how
// many approvals wait; and POST /api/signin/code, which trades the token for a one-time code so the window signs in without the token ever
// reaching the page (src/web.ts, docs/running.md, Signing in). Any program can listen on the port while bots is stopped, so before the token
// is sent the listener has to show that it holds it already: GET /api/prove (src/prove.ts).
import CryptoKit
import Foundation

/** What the listener on bots' port said when it was asked to prove that it holds the token. */
enum Proof: Equatable, Sendable {
	case good
	/** The bots on this Mac is from before the question existed, so its answer says nothing. */
	case older
	/** It gave no proof, or a wrong one: it gets nothing. */
	case wrong
	/** Nothing answered. */
	case silent

	/** Pure, so a test covers it. `status` nil: nothing answered. */
	static func of(status: Int?, proof: String?, expected: String, proves: Bool) -> Proof {
		guard let status else { return .silent }
		if status == 200, let proof { return proof == expected ? .good : .wrong }
		return proves ? .wrong : .older
	}

	/** The answer only a holder of the token can give, as src/prove.ts makes it. */
	static func expected(token: String, port: Int, nonce: String) -> String {
		HMAC<SHA256>.authenticationCode(for: Data("bots-prove-v1:\(port):\(nonce)".utf8), using: SymmetricKey(data: Data(token.utf8))).map { String(format: "%02x", $0) }.joined()
	}
}

struct Status: Decodable, Sendable, Equatable {
	let model: String
	let model_error: String?
	let approvals: Int?
	/** Cards, questions and tasks that wait on the owner, as Home counts them; an older bots does not say it. */
	let needs_you: Int?
	let running: [AnyDecodable]?
	let pending: [AnyDecodable]?
}

/** A value whose shape the app does not need, only that it is there. */
struct AnyDecodable: Decodable, Sendable, Equatable {
	init(from decoder: Decoder) throws {}
}

struct Client: Sendable {
	let place: Place

	func status() async -> Status? {
		var req = URLRequest(url: place.base.appendingPathComponent("api/status"))
		req.timeoutInterval = 4
		guard let (data, res) = try? await URLSession.shared.data(for: req), (res as? HTTPURLResponse)?.statusCode == 200 else { return nil }
		return try? JSONDecoder().decode(Status.self, from: data)
	}

	/** Asks the listener to prove that it holds `token`, with a question it has never seen. */
	func proof(_ token: String) async -> Proof {
		let nonce = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
		var parts = URLComponents(url: place.base.appendingPathComponent("api/prove"), resolvingAgainstBaseURL: false)!
		parts.queryItems = [URLQueryItem(name: "nonce", value: nonce)]
		var req = URLRequest(url: parts.url!)
		req.timeoutInterval = 5
		req.cachePolicy = .reloadIgnoringLocalCacheData
		let got = try? await URLSession.shared.data(for: req)
		let said = got.flatMap { try? JSONSerialization.jsonObject(with: $0.0) as? [String: Any] }?["proof"] as? String
		return Proof.of(status: (got?.1 as? HTTPURLResponse)?.statusCode, proof: said, expected: Proof.expected(token: token, port: place.port, nonce: nonce), proves: Place.proves(place.codeVersion))
	}

	/** A sign-in address for this computer's own window, or why there is none (SignIn). */
	func signIn() async -> SignIn {
		guard let token = place.token, !token.isEmpty else { return .noToken }
		switch await proof(token) {
		case .good, .older: break
		case .wrong: return .unproven
		case .silent: return .notAnswering
		}
		var req = URLRequest(url: place.base.appendingPathComponent("api/signin/code"))
		req.httpMethod = "POST"
		req.timeoutInterval = 5
		req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		req.setValue("application/json", forHTTPHeaderField: "Content-Type")
		req.httpBody = Data("{}".utf8)
		guard let (data, res) = try? await URLSession.shared.data(for: req), let http = res as? HTTPURLResponse else { return .notAnswering }
		let code = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["code"] as? String
		return SignIn.of(status: http.statusCode, code: code, base: place.base)
	}
}

/** How a sign-in went: an address to load, or which of the ways it fails, each of which the window explains differently. */
enum SignIn: Equatable, Sendable {
	case url(URL)
	/** Nothing answered on the port, or not in time. */
	case notAnswering
	/** bots answers, but is still starting (503). */
	case starting
	/** No ~/.config/bots/token, or the app cannot read it. */
	case noToken
	/** bots refused the token (401): the file changed since bots started, or bots runs with another one. */
	case refused
	/** What listens on the port did not prove that it is this Mac's bots, so the token was not sent. */
	case unproven
	/** Too many sign-in codes wait unused (429). */
	case busy
	/** Any other answer. */
	case failed(Int)

	/** What POST /api/signin/code's answer means. Pure, so a test covers it. */
	static func of(status: Int, code: String?, base: URL) -> SignIn {
		switch status {
		case 200: return code.flatMap { URL(string: "\(base.absoluteString)/#/signin/\($0)") }.map { .url($0) } ?? .failed(200)
		case 401: return .refused
		case 429: return .busy
		case 503: return .starting
		default: return .failed(status)
		}
	}
}
