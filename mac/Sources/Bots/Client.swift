// The two requests the app makes to bots: GET /api/status, which needs no token and says whether bots answers, the model's state and how
// many approvals wait; and POST /api/signin/code, which trades the token for a one-time code so the window signs in without the token ever
// reaching the page (src/web.ts, docs/running.md, Signing in).
import Foundation

struct Status: Decodable, Sendable, Equatable {
	let model: String
	let model_error: String?
	let approvals: Int?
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

	/** A sign-in address for this computer's own window, or why there is none (SignIn). */
	func signIn() async -> SignIn {
		guard let token = place.token, !token.isEmpty else { return .noToken }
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
