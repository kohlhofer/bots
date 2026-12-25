// A stand-in for Telegram's Bot API, given to the plugin as its fetch: nothing here opens a connection. It long-polls as the real one does
// (an update stays until a later offset takes it), records every message sent, and can be told to fail the next calls.
import type { Fetch } from "../plugins/telegram/api.ts";

export const BOT_TOKEN = `123456789:${"AAHsecret_part-of-the-Token-0123456"}`;
export const OWNER_TG = 4242;

type Update = { update_id: number; message: Record<string, unknown> };
export type FakeTelegram = {
	fetch: Fetch;
	sent: { chat: number; text: string; id: number }[];
	calls: { method: string; params: Record<string, unknown>; url: string; init: RequestInit }[];
	/** Writes to the bot, as `from` in a private chat unless `over` says otherwise. */
	write(text: string | undefined, from?: number, over?: Record<string, unknown>): number;
	/** Answers the next call of a method with this instead: a response, or a throw. */
	next(method: string, answer: (() => Response) | Error): void;
	webhook: string;
	bot: { id: number; username: string };
	updates: Update[];
};

export const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function fakeTelegram(token: () => string = () => BOT_TOKEN): FakeTelegram {
	const updates: Update[] = [];
	const wakers = new Set<() => void>();
	const scripted = new Map<string, ((() => Response) | Error)[]>();
	let updateId = 100;
	let messageId = 1;
	const t: FakeTelegram = {
		sent: [],
		calls: [],
		webhook: "",
		bot: { id: 123456789, username: "my_house_bot" },
		updates,
		write(text, from = OWNER_TG, over = {}) {
			const id = ++updateId;
			updates.push({ update_id: id, message: { message_id: ++messageId, date: 1, from: { id: from, is_bot: false, first_name: "Al", username: "al_x" }, chat: { id: from, type: "private" }, ...(text === undefined ? {} : { text }), ...over } });
			for (const w of [...wakers]) w();
			return id;
		},
		next(method, answer) {
			scripted.set(method, [...(scripted.get(method) ?? []), answer]);
		},
		fetch: async (url, init) => {
			const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
			if (!m) throw new Error(`not Telegram: ${url}`);
			const params = JSON.parse(String(init.body)) as Record<string, unknown>;
			const method = m[2];
			t.calls.push({ method, params, url, init });
			const signal = init.signal as AbortSignal;
			signal.throwIfAborted();
			const planned = scripted.get(method)?.shift();
			if (planned instanceof Error) throw planned;
			if (planned) return planned();
			if (m[1] !== token()) return json(401, { ok: false, error_code: 401, description: "Unauthorized" });
			if (method === "getMe") return json(200, { ok: true, result: { ...t.bot, is_bot: true } });
			if (method === "getWebhookInfo") return json(200, { ok: true, result: { url: t.webhook } });
			if (method === "sendChatAction") return json(200, { ok: true, result: true });
			if (method === "sendMessage") {
				const id = ++messageId;
				t.sent.push({ chat: params.chat_id as number, text: params.text as string, id });
				return json(200, { ok: true, result: { message_id: id } });
			}
			const offset = params.offset as number;
			for (let i = updates.length - 1; i >= 0; i--) if (updates[i].update_id < offset) updates.splice(i, 1);
			if (!updates.length)
				await new Promise<void>((resolve, reject) => {
					const wake = () => (wakers.delete(wake), resolve());
					wakers.add(wake);
					signal.addEventListener("abort", () => (wakers.delete(wake), reject(signal.reason)), { once: true });
				});
			return json(200, { ok: true, result: updates.slice(0, params.limit as number) });
		},
	};
	return t;
}
