// Telegram's Bot API as far as the plugin uses it: one fixed host over https, no redirects, a time limit and a size limit on every answer. The bot
// token is part of the address (Telegram's design), so no error, log line or answer of this file carries an address, and the token is cut out of
// any text Telegram sends back.

export const HOST = "https://api.telegram.org";
/** A bot token as BotFather gives it: the bot's id, a colon and the secret part. */
export const BOT_TOKEN = /^(\d{5,16}):[A-Za-z0-9_-]{30,64}$/;
/** The largest answer read: 20 text messages of 4096 characters with everything Telegram says about them are far below it. */
export const MAX_ANSWER = 4 * 1024 * 1024;
/** The longest wait a 429 may ask for. */
const MAX_RETRY_S = 60 * 60;

/** auth: the token is refused. conflict: another program reads this bot. rate: wait `retryMs`. refused: Telegram will not do this one call. network: try again later. */
export type TgKind = "auth" | "conflict" | "rate" | "refused" | "network";
export class TgError extends Error {
	readonly kind: TgKind;
	readonly retryMs?: number;
	constructor(kind: TgKind, message: string, retryMs?: number) {
		super(message);
		this.kind = kind;
		if (retryMs !== undefined) this.retryMs = retryMs;
	}
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The bot's own secret part, or the whole token, replaced wherever it stands in a text. */
export function withoutToken(text: string, token: string | undefined): string {
	if (!token) return text;
	return text.replaceAll(token, "[bot token]").replaceAll(token.slice(token.indexOf(":") + 1), "[bot token]");
}

async function readCapped(res: Response, max: number): Promise<string> {
	const reader = res.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			void reader.cancel().catch(() => {});
			throw new TgError("network", "Telegram's answer was too large to read");
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

export class TelegramApi {
	private readonly fetch: Fetch;
	private readonly token: string;

	constructor(fetch: Fetch, token: string) {
		if (!BOT_TOKEN.test(token)) throw new TgError("auth", "That is not a bot token");
		this.fetch = fetch;
		this.token = token;
	}

	/** One method of the API: its `result`, or a TgError whose message is a plain sentence without the token. */
	async call(method: string, params: Record<string, unknown>, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
		const limit = AbortSignal.timeout(o.timeoutMs ?? 20_000);
		let status = 0;
		let text = "";
		try {
			const res = await this.fetch(`${HOST}/bot${this.token}/${method}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(params),
				redirect: "error",
				signal: o.signal ? AbortSignal.any([o.signal, limit]) : limit,
			});
			status = res.status;
			text = await readCapped(res, MAX_ANSWER);
		} catch (err) {
			if (err instanceof TgError) throw err;
			// What fetch throws may name the address, and the address holds the token: only the kind of failure is told.
			throw new TgError("network", limit.aborted ? "Telegram did not answer in time" : "Telegram could not be reached");
		}
		let body: { ok?: unknown; result?: unknown; error_code?: unknown; description?: unknown; parameters?: { retry_after?: unknown } } | undefined;
		try {
			const raw = JSON.parse(text) as unknown;
			if (raw && typeof raw === "object" && !Array.isArray(raw)) body = raw as typeof body;
		} catch {}
		if (body?.ok === true) return body.result;
		const code = typeof body?.error_code === "number" ? body.error_code : status;
		if (code === 401 || code === 404) throw new TgError("auth", "Telegram does not know this bot token");
		if (code === 409) throw new TgError("conflict", "Another program is reading this Telegram bot's messages");
		if (code === 429) {
			const s = Number(body?.parameters?.retry_after);
			throw new TgError("rate", "Telegram asked to wait", Math.min(Number.isFinite(s) && s > 0 ? s : 5, MAX_RETRY_S) * 1000);
		}
		if (code >= 400 && code < 500) {
			const why = typeof body?.description === "string" ? withoutToken(body.description, this.token).replace(/[^\x20-\x7e]/g, " ").slice(0, 160) : `status ${code}`;
			throw new TgError("refused", `Telegram refused it: ${why}`);
		}
		throw new TgError("network", `Telegram answered with an error (${Number.isInteger(code) ? code : "no status"})`);
	}
}
