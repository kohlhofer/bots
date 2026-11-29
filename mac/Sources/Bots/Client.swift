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

	/** A sign-in address for this computer's own window, or nil when bots does not answer or there is no token. */
	func signInURL() async -> URL? {
		guard let token = place.token else { return nil }
		var req = URLRequest(url: place.base.appendingPathComponent("api/signin/code"))
		req.httpMethod = "POST"
		req.timeoutInterval = 5
		req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		req.setValue("application/json", forHTTPHeaderField: "Content-Type")
		req.httpBody = Data("{}".utf8)
		guard let (data, res) = try? await URLSession.shared.data(for: req), (res as? HTTPURLResponse)?.statusCode == 200,
		      let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let code = body["code"] as? String else { return nil }
		return URL(string: "\(place.base.absoluteString)/#/signin/\(code)")
	}
}
