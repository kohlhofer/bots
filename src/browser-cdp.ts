// A small Chrome DevTools Protocol client over the one unix connection the guest opens for it (src/browser.ts). The
// peer is the container, which a page can exploit: every message is untrusted. Messages are NUL-terminated JSON,
// each capped, parsed as JSON and nothing else; a message over the cap, not JSON or not an object is a violation, which
// ends the connection and tells the owner so it can kill the browser. Results are returned as `unknown`: whoever reads
// one checks its shape.
import type { Duplex } from "node:stream";

/** The largest message taken from the guest: a screenshot of a large page is the biggest thing it sends. */
export const MAX_CDP_MESSAGE = 32 * 1024 * 1024;

/**
 * What the guest may send on DevTools, each a token bucket [burst, per second]. A guest over one is slowed (the host stops reading
 * the stream until it has refilled, the flow control of the mux holds the guest back), never ended. Flow control bounds what is
 * in flight, not how fast it is used: measured on the host's event loop, one guest flooding this stream with 16 KB frames of
 * one long message cost 0.97 of it (656 MB a second), with packed `{}` messages 1.0 (6.7 million messages a second) and with
 * packed unsolicited events 1.0 (3.5 million a second). `bytes` is 8 MiB a second with a burst of the largest message, so a
 * screenshot of that size arrives at once and a second one four seconds later; `messages` is 20,000 a second, ten times the 2,000 small
 * replies a second measured as a legitimate peak.
 */
export const CDP_RATES = { bytes: [MAX_CDP_MESSAGE, 8 * 1024 * 1024], messages: [20_000, 20_000] } as const satisfies Record<string, readonly [number, number]>;
export type CdpRates = { bytes: readonly [number, number]; messages: readonly [number, number] };

export type CdpEvent = { method: string; params: unknown; sessionId?: string };

export class Cdp {
	private parts: Buffer[] = [];
	private size = 0;
	private next = 0;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; page: boolean }>();
	private listeners = new Set<(e: CdpEvent) => void>();
	private ended = false;
	/** Commands to a page's session that were answered without an error: a round trip to the page itself, which a browser-level answer is not. */
	pageAnswers = 0;

	private socket: Duplex;
	private onViolation: (why: string) => void;
	private maxMessage: number;

	private rates: CdpRates;
	private tokens: [number, number];
	private at = performance.now();
	private resumer?: NodeJS.Timeout;
	/** Total ms this has stopped reading for a rate (for tests). */
	waited = 0;

	constructor(socket: Duplex, onViolation: (why: string) => void, maxMessage = MAX_CDP_MESSAGE, rates: CdpRates = CDP_RATES) {
		this.rates = rates;
		this.tokens = [rates.bytes[0], rates.messages[0]];
		this.socket = socket;
		this.onViolation = onViolation;
		this.maxMessage = maxMessage;
		socket.on("data", (chunk: Buffer) => this.take(chunk));
		socket.on("error", () => {});
		socket.once("close", () => this.end(new Error("the browser's connection closed")));
		socket.resume();
	}

	/** One command; rejects on a protocol error, on the time limit and when the connection ends. */
	send(method: string, params: object = {}, sessionId?: string, ms = 30_000): Promise<unknown> {
		if (this.ended) return Promise.reject(new Error("the browser's connection closed"));
		const id = ++this.next;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out`));
			}, ms);
			this.pending.set(id, { resolve, reject, timer, page: sessionId !== undefined });
			this.socket.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
		});
	}

	/** Calls `fn` for every event until the returned function is called. */
	on(fn: (e: CdpEvent) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Resolves with the first event `match` accepts; rejects after `ms` or when the connection ends. Never left without a handler. */
	waitFor(match: (e: CdpEvent) => boolean, ms: number): Promise<CdpEvent> {
		const p = new Promise<CdpEvent>((resolve, reject) => {
			const timer = setTimeout(() => (off(), reject(new Error("timed out"))), ms);
			const off = this.on((e) => {
				if (!match(e)) return;
				clearTimeout(timer);
				off();
				resolve(e);
			});
			this.waiting.add(() => (clearTimeout(timer), off(), reject(new Error("the browser's connection closed"))));
		});
		p.catch(() => {});
		return p;
	}
	private waiting = new Set<() => void>();

	close(): void {
		this.end(new Error("closed"));
		clearTimeout(this.resumer);
		this.socket.destroy();
	}

	private end(why: Error): void {
		if (this.ended) return;
		this.ended = true;
		clearTimeout(this.resumer);
		for (const [, p] of this.pending) (clearTimeout(p.timer), p.reject(why));
		this.pending.clear();
		for (const w of this.waiting) w();
		this.waiting.clear();
		this.listeners.clear();
	}

	private violation(why: string): void {
		if (this.ended) return;
		this.end(new Error(why));
		this.socket.destroy();
		this.onViolation(why);
	}

	/** Takes what a chunk cost from the buckets; a balance below nothing (at most one chunk's worth) stops the reading until it is paid back. */
	private charge(bytes: number, messages: number): void {
		const now = performance.now();
		const ms = now - this.at;
		this.at = now;
		const cost = [bytes, messages];
		let wait = 0;
		for (let i = 0; i < 2; i++) {
			const [burst, perSecond] = i ? this.rates.messages : this.rates.bytes;
			this.tokens[i] = Math.min(burst, this.tokens[i] + (ms * perSecond) / 1000) - cost[i];
			if (this.tokens[i] < 0) wait = Math.max(wait, Math.ceil((-this.tokens[i] * 1000) / perSecond));
		}
		if (!wait || this.ended) return;
		this.socket.pause();
		this.waited += wait;
		this.resumer = setTimeout(() => this.socket.resume(), wait);
	}

	private take(chunk: Buffer): void {
		let start = 0;
		let messages = 0;
		while (!this.ended) {
			const i = chunk.indexOf(0, start);
			const end = i < 0 ? chunk.length : i;
			this.size += end - start;
			if (this.size > this.maxMessage) return this.violation(`a message over ${this.maxMessage} bytes`);
			this.parts.push(chunk.subarray(start, end));
			if (i < 0) return this.charge(chunk.length, messages);
			messages++;
			const raw = Buffer.concat(this.parts).toString("utf8");
			this.parts = [];
			this.size = 0;
			start = i + 1;
			this.message(raw);
		}
	}

	private message(raw: string): void {
		let m: unknown;
		try {
			m = JSON.parse(raw);
		} catch {
			return this.violation("a message that is not JSON");
		}
		if (typeof m !== "object" || m === null || Array.isArray(m)) return this.violation("a message that is not an object");
		const o = m as { id?: unknown; result?: unknown; error?: unknown; method?: unknown; params?: unknown; sessionId?: unknown };
		if (typeof o.id === "number") {
			const p = this.pending.get(o.id);
			if (!p) return;
			this.pending.delete(o.id);
			clearTimeout(p.timer);
			if (o.error !== undefined) p.reject(new Error(String((o.error as { message?: unknown } | null)?.message ?? "protocol error").slice(0, 200)));
			else (p.page && this.pageAnswers++, p.resolve(o.result));
		} else if (typeof o.method === "string")
			for (const fn of [...this.listeners]) fn({ method: o.method, params: o.params, ...(typeof o.sessionId === "string" ? { sessionId: o.sessionId } : {}) });
	}
}
