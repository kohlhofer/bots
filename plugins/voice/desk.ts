// The house's side of voice: requests the owner spoke and the answers that come back, with no realtime model in it. The desk asks the one persona the voice
// block names (Runtime.voiceAsk writes the message), watches the bus for what happens to each request, and keeps the answers that wait to be spoken. A page
// asks the desk to deliver one: it is turned into speech by the voice server and handed to the page, and it stays on the list until the page says it played.
// The list belongs to the house, not to a page's socket, so an answer that arrives while a phone is locked is there when the page comes back.
//
// What can happen to a request, and what is said for it: the persona writes back in the request's thread (its first paragraph, read aloud); its run ends
// having made a card (the owner's OK is waiting); its run ends having asked another persona (it stays open, one note says so, and the run that
// takes the other persona's answer is the request's run too); its run ends without writing back or fails (it is in the chat). Replies are found two ways: the sweep's
// message.created for the owner's inbox, and a scan of that inbox when the run finishes (the run ends before the sweep looks), so neither alone can be late.
// A hand-off is found by the run that sent it: bots_send stamps the message with the run's id and announces it at once with message.created, so what a run
// sent to another persona is known when it ends, and no file is read to find it.
import type { PluginEvent, PluginMessage } from "../../src/plugin-api.ts";
import { hasHidden } from "../../src/plugin-util.ts";

/** Requests that may wait for an answer at once, and in an hour, for the whole house (not for a page or a session). */
export const MAX_OPEN = 3;
export const MAX_PER_HOUR = 20;
/** A request nothing came back for in this long stops counting as open. */
export const OPEN_MS = 30 * 60_000;
/** A reply is read aloud up to about this many characters, cut at the end of a sentence. */
export const MAX_SPOKEN = 600;
/** Replies of one request that are spoken. */
const MAX_REPLIES = 3;
/** How long a page may take to say it played an answer. */
export const PLAY_MS = 60_000;

/** The first paragraph of a message, as one plain line to be read aloud: no markdown, no link (it says "a link"), no code, at most MAX_SPOKEN characters on a sentence's end. "" when nothing speakable is there. */
export function spokenText(body: string, max = MAX_SPOKEN): string {
	const paragraphs = body.replace(/\r\n?/g, "\n").replace(/```[\s\S]*?(```|$)/g, "\n\n").split(/\n\s*\n/);
	for (const raw of paragraphs) {
		let t = raw
			.split("\n")
			.map((l) => l.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, ""))
			.join(" ");
		t = t
			.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g, "$1")
			.replace(/<(?:https?:\/\/|mailto:)[^>]*>/gi, "a link")
			.replace(/\b(?:https?:\/\/|www\.)[^\s<>)\]]+/gi, "a link")
			.replace(/<[^>\n]*>/g, " ")
			.replace(/`+/g, "")
			.replace(/(\*\*|__|\*|~~)/g, "")
			.replace(/(^|\s)_([^_\s][^_]*)_(?=\s|[.,;:!?]|$)/g, "$1$2")
			.replace(/\s+/g, " ")
			.trim();
		t = [...t].map((c) => (hasHidden(c) ? " " : c)).join("").replace(/\s+/g, " ").trim();
		if (!/[\p{L}\p{N}]/u.test(t)) continue;
		return cut(t, max);
	}
	return "";
}

/** At most `max` characters, ending where a sentence ends; with no sentence end in reach, at a word, with a full stop. */
function cut(t: string, max: number): string {
	const cs = [...t];
	if (cs.length <= max) return t;
	const head = cs.slice(0, max).join("");
	const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
	if (end >= max / 3) return head.slice(0, end + 1);
	const word = head.lastIndexOf(" ");
	return `${(word > 0 ? head.slice(0, word) : head).replace(/[,;:\s]+$/, "")}.`;
}

export type SpokenKind = "reply" | "card" | "silent" | "failed" | "handoff";
/** An answer waiting to be spoken: what the page shows and what is read aloud. */
export type Spoken = {
	id: string;
	ask: string;
	persona: string;
	kind: SpokenKind;
	text: string;
	/** For a reply: the run that wrote it, and what that run read. Unknown until the run finishes, and unknown counts as read outside text. */
	run?: string;
	tainted?: boolean;
	browsed?: boolean;
};

type AskState = "open" | "card" | "answered" | "silent" | "failed" | "expired";
type Ask = {
	id: string;
	thread: string;
	persona: string;
	session: string;
	at: number;
	run?: string;
	/** Every run that answered for it: its own, the runs a card's outcome woke, and the runs a hand-off's answer woke. */
	runs: Set<string>;
	/** The runs of `runs` that a hand-off's answer woke: their first message to the owner answers the request in whatever thread. */
	linked: Set<string>;
	/** The threads of the messages its runs sent to other personas, and who each went to: only that persona's message in that thread takes the request on. */
	handoffs: Map<string, string>;
	/** Who each run sent to, by run. */
	handed: Map<string, Set<string>>;
	/** A hand-off is out and its answer is awaited, whatever state the request is in: the answer's run is linked while this is set, and the verdict of the run that takes it in clears it. */
	pending: boolean;
	/** The hand-off note was made: one per request, however many runs hand off. */
	noted: boolean;
	/** Runs whose end was seen, so one seen twice says nothing twice. */
	ended: Set<string>;
	cards: number;
	replies: number;
	/** The runs whose words were spoken as its answer: one of them that then fails has already answered, and is not voiced as a failure. */
	answeredBy?: Set<string>;
	state: AskState;
};

export type AskResult = { ok: true; id: string; persona: string; name: string; thread: string } | { ok: false; said: string };
export type DeliverResult = "played" | "not-played" | "speech-failed" | "gone" | "busy";

export type DeskDeps = {
	/** The owner's id: the box a persona's answer lands in. */
	owner: string;
	/** A message by box and id (ServiceEnv.message), and the messages waiting in a box. */
	message(box: string, id: string): PluginMessage | undefined;
	messages(box: string): PluginMessage[];
	/** The persona spoken requests go to (voice.persona). */
	persona: string;
	subscribe(fn: (e: PluginEvent) => void): () => void;
	/** Runtime.voiceAsk. */
	ask(persona: string, asked: string, opts: { session: string; thread?: string; tainted?: boolean; browsed?: boolean }): { ok: true; id: string; thread: string } | { ok: false; error: string };
	name(id: string): string;
	/** How long a page may take to say it played an answer; PLAY_MS when absent. */
	playMs?: number;
	/** The text as speech: PCM16 at 24 kHz. Throws when the voice server cannot. */
	speak(text: string): Promise<Uint8Array>;
	now(): number;
	log(line: string): void;
};

export class VoiceDesk {
	private deps: DeskDeps;
	private asks: Ask[] = [];
	private times: number[] = [];
	private queue: Spoken[] = [];
	private seen = new Set<string>();
	private threads = new Map<string, Map<string, string>>();
	/** The persona's run that is going now, from run.started to run.finished. */
	private running = new Map<string, string>();
	/** When each run started (wall clock), so the scan at its end looks only at what it wrote. */
	private runStart = new Map<string, number>();
	/** What a finished run read, by run id. A run not in it is still going, or its end was never seen: either counts as having read outside text. */
	private runFlags = new Map<string, { tainted: boolean; browsed: boolean }>();
	/** What a session read through check_tasks: a reply is quoted to the model whichever run wrote it. */
	private extra = new Map<string, { tainted?: boolean; browsed?: boolean }>();
	private listeners = new Set<() => void>();
	private noteListeners = new Set<(s: Spoken) => void>();
	/** The runs that were credited with a message to the owner: a run linked by a hand-off is credited with its first alone. */
	private credited = new Set<string>();
	private off?: () => void;
	private speaking = false;

	constructor(deps: DeskDeps) {
		this.deps = deps;
	}

	start(): void {
		this.off ??= this.deps.subscribe((e) => this.onEvent(e));
	}

	stop(): void {
		this.off?.();
		this.off = undefined;
		this.listeners.clear();
		this.noteListeners.clear();
	}

	/** Called when an answer joins the list. Returns the way to stop listening. */
	onWaiting(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** The answers that wait to be spoken, oldest first. A hand-off note is not one: it is a status line, made once and said only to a page that is there. */
	waiting(): Spoken[] {
		return this.queue.filter((s) => s.kind !== "handoff").map((s) => ({ ...s }));
	}

	/** The hand-off notes not yet dealt with: each leaves with `dismiss`, or when its request gets a verdict. */
	notes(): Spoken[] {
		return this.queue.filter((s) => s.kind === "handoff").map((s) => ({ ...s }));
	}

	/** Called when a hand-off note is made. Returns the way to stop listening. */
	onNote(fn: (s: Spoken) => void): () => void {
		this.noteListeners.add(fn);
		return () => this.noteListeners.delete(fn);
	}

	/** Requests that may still be answered, for the page. */
	openCount(): number {
		this.expire();
		return this.asks.filter((a) => a.state === "open" || a.state === "card").length;
	}

	/** What the session has taken in from a run that read outside text or browsed: every run that answered one of its requests (one still going counts), and every reply read back to the model. */
	flagsOf(session: string): { tainted?: boolean; browsed?: boolean } {
		const out: { tainted?: boolean; browsed?: boolean } = { ...this.extra.get(session) };
		for (const a of this.asks) {
			if (a.session !== session) continue;
			for (const run of a.runs) {
				const f = this.runFlags.get(run) ?? { tainted: true, browsed: false };
				// A run that took in another persona's answer has read what that persona read, which is not known here.
				if (f.tainted || f.browsed || a.linked.has(run)) out.tainted = true;
				if (f.browsed) out.browsed = true;
			}
		}
		return out;
	}

	/** A reply was quoted to this session's model (check_tasks): what its run read is now in that session's context. */
	read(session: string, s: Spoken): void {
		if (s.tainted === false && !s.browsed) return;
		this.extra.set(session, { ...this.extra.get(session), tainted: true, ...(s.browsed ? { browsed: true } : {}) });
	}

	forget(session: string): void {
		this.threads.delete(session);
		this.extra.delete(session);
	}

	private expire(): void {
		const now = this.deps.now();
		for (const a of this.asks) {
			if ((a.state === "open" || a.state === "card") && now - a.at > OPEN_MS) a.state = "expired";
			if (a.pending && now - a.at > OPEN_MS) this.settle(a);
		}
		this.asks = this.asks.filter((a) => now - a.at < 2 * 60 * 60_000);
		this.times = this.times.filter((t) => now - t < 60 * 60_000);
	}

	/** One spoken request to the persona (voice.persona, or the one a companion talks to). A follow-up in the same session goes in the same thread. `said` is a sentence the caller may speak or show when it was not made. */
	ask(session: string, text: string, to?: string): AskResult {
		const persona = to ?? this.deps.persona;
		const name = this.deps.name(persona);
		this.expire();
		if (this.openCount() >= MAX_OPEN) return { ok: false, said: `${MAX_OPEN} requests are still waiting for an answer. Wait for one before asking more.` };
		if (this.times.length >= MAX_PER_HOUR) return { ok: false, said: `That is ${MAX_PER_HOUR} requests in an hour, which is the most. Try again later.` };
		const thread = this.threads.get(session)?.get(persona);
		let r: ReturnType<DeskDeps["ask"]>;
		try {
			r = this.deps.ask(persona, text, { session, ...(thread ? { thread } : {}), ...this.flagsOf(session) });
		} catch (err) {
			this.deps.log(`ERROR voice: a request could not be written: ${(err as Error).message}`);
			return { ok: false, said: `I could not ask ${name}.` };
		}
		if (!r.ok) return { ok: false, said: `I could not ask ${name}: ${r.error}.` };
		this.asks.push({ id: r.id, thread: r.thread, persona, session, at: this.deps.now(), runs: new Set(), linked: new Set(), handoffs: new Map(), handed: new Map(), pending: false, noted: false, ended: new Set(), cards: 0, replies: 0, state: "open" });
		this.times.push(this.deps.now());
		const mine = this.threads.get(session) ?? new Map<string, string>();
		mine.set(persona, r.thread);
		this.threads.set(session, mine);
		return { ok: true, id: r.id, persona, name, thread: r.thread };
	}

	private push(s: Spoken): void {
		this.queue.push(s);
		if (s.kind === "handoff") for (const f of [...this.noteListeners]) f(s);
		else for (const f of [...this.listeners]) f();
	}

	private onEvent(e: PluginEvent): void {
		try {
			this.handle(e);
		} catch (err) {
			// Called inside the bus's emit, which a finalizer is in the middle of: nothing may be thrown into it.
			this.deps.log(`ERROR voice: an event could not be handled: ${(err as Error).message}`);
		}
	}

	private handle(e: PluginEvent): void {
		const d = (e.data ?? {}) as Record<string, unknown>;
		if (e.type === "run.started" && e.persona && e.run) {
			this.running.set(e.persona, e.run);
			this.runStart.set(e.run, Date.now());
			if (this.runStart.size > 400) this.runStart.delete(this.runStart.keys().next().value!);
			if (Array.isArray(d.consumed)) {
				const consumed = d.consumed as unknown[];
				for (const a of this.asks) if (a.persona === e.persona && !a.run && consumed.includes(a.id)) {
					a.run = e.run;
					a.runs.add(e.run);
				}
				// A run a card's outcome woke, where the card was made in a run a spoken request woke, answers that request too: nothing else does.
				for (const id of consumed) {
					if (typeof id !== "string") continue;
					const o = this.deps.message(e.persona, id);
					if (!o || o.kind !== "mcp-result" || o.from !== "bots" || o.origin?.via !== "voice" || !o.origin.thread) continue;
					for (const a of this.asks) if (a.persona === e.persona && a.thread === o.origin.thread) a.runs.add(e.run);
				}
				// A run that takes in the answer of a persona the request was handed to is the request's run too: while the answer is awaited, from that persona, in the hand-off's thread
				// (or the outcome of a card the first of such runs made, which says whom the run was woken by).
				for (const id of consumed) {
					const m = typeof id === "string" ? this.deps.message(e.persona, id) : undefined;
					if (!m || m.from === this.deps.owner) continue;
					for (const a of this.asks) {
						if (a.persona !== e.persona || a.state === "expired") continue;
						const who = a.pending ? m.from : a.state === "card" && m.kind === "mcp-result" && m.from === "bots" ? m.origin?.from : undefined;
						if (who !== undefined && a.handoffs.get(m.thread) === who) (a.runs.add(e.run), a.linked.add(e.run));
					}
				}
			}
		} else if (e.type === "approval.added" && e.run) {
			for (const a of this.asks) if ((a.state === "open" || a.pending) && a.runs.has(e.run)) a.cards++;
		} else if (e.type === "message.created" && e.persona === this.deps.owner && typeof d.id === "string" && typeof d.from === "string" && typeof d.thread === "string") {
			this.reply(d.id, d.from, d.thread, this.running.get(d.from));
		} else if (e.type === "message.created" && e.persona && e.persona !== this.deps.owner && typeof d.run === "string" && typeof d.id === "string" && typeof d.from === "string" && typeof d.to === "string" && typeof d.thread === "string") {
			this.handedOff(d.from, d.to, d.thread, d.run);
		} else if (e.type === "run.finished" && e.persona && e.run) {
			this.finished(e.persona, e.run, String(d.status ?? ""), { tainted: d.tainted !== false, browsed: d.browsed === true });
		}
	}

	/** A run of the persona sent a message to another persona: every request that run answers for is now waiting on that persona. */
	private handedOff(from: string, to: string, thread: string, run: string): void {
		if (to === from) return;
		for (const a of this.asks) {
			if (a.persona !== from || !a.runs.has(run) || a.state === "expired" || a.replies >= MAX_REPLIES) continue;
			a.handoffs.set(thread, to);
			a.pending = true;
			const who = a.handed.get(run) ?? new Set<string>();
			who.add(to);
			a.handed.set(run, who);
		}
	}

	/**
	 * The request a message of the persona in this thread answers: one that run answers (its own run, or the run a card's outcome woke), the oldest first. A reply from any other
	 * run (the owner's typed message, a schedule) in the thread is not an answer. A request's own thread (or its id) decides first; a run a hand-off's answer woke may write in
	 * a thread of its own, and then its first message to the owner is the answer, and no later one.
	 */
	private target(from: string, thread: string, run: string | undefined): Ask | undefined {
		if (!run) return undefined;
		const mine = this.asks.filter((a) => a.persona === from && a.state !== "expired" && a.replies < MAX_REPLIES && a.runs.has(run));
		// A follow-up shares its thread with the first request, and a model that reads "id: <this message>" above "thread: <the first>" may answer in the message's own id: that is the same request.
		return mine.find((a) => a.thread === thread || a.id === thread) ?? (this.credited.has(run) ? undefined : mine.find((a) => a.linked.has(run)));
	}

	/** A message to the owner from the persona, written by `run` in a request's thread: its first paragraph is the answer. */
	private reply(id: string, from: string, thread: string, run: string | undefined): void {
		if (this.seen.has(id)) return;
		const ask = this.target(from, thread, run);
		if (!ask || !run) return;
		const m = this.deps.message(this.deps.owner, id);
		if (!m || m.from !== from) return;
		this.seen.add(id);
		this.credited.add(run);
		ask.replies++;
		ask.state = "answered";
		(ask.answeredBy ??= new Set()).add(run);
		this.dropHandoff(ask);
		const name = this.deps.name(from);
		this.push({ id, ask: ask.id, persona: from, kind: "reply", text: spokenText(m.body) || `${name} wrote back. It's in the chat.`, run, tainted: !this.runFlags.has(run) || this.runFlags.get(run)!.tainted || ask.linked.has(run), browsed: this.runFlags.get(run)?.browsed === true });
	}

	private finished(persona: string, run: string, status: string, read: { tainted: boolean; browsed: boolean }): void {
		if (this.running.get(persona) === run) this.running.delete(persona);
		// A run that took in another persona's answer has read what that persona read, which is not known here.
		if (!read.tainted && this.asks.some((x) => x.linked.has(run))) read = { ...read, tainted: true };
		this.runFlags.set(run, read);
		if (this.runFlags.size > 400) this.runFlags.delete(this.runFlags.keys().next().value!);
		const name = this.deps.name(persona);
		const since = (this.runStart.get(run) ?? 0) - 1000;
		// The reply is written before the run ends, and the sweep may not have seen it yet: what this run wrote in the request's thread, never an older message there.
		for (const m of this.deps.messages(this.deps.owner)) if (m.from === persona && Date.parse(m.created) >= since) this.reply(m.id, persona, m.thread, run);
		for (const s of this.queue) if (s.run === run) Object.assign(s, read);
		for (const ask of this.asks.filter((a) => a.persona === persona && a.runs.has(run))) {
			// A request that is not waiting on anything has nothing to say about this run: it already has its answer, its verdict or its expiry.
			if (ask.state === "expired" || ask.ended.has(run) || (ask.state !== "open" && !ask.pending)) continue;
			ask.ended.add(run);
			const to = ask.handed.get(run);
			if (status !== "succeeded" && ask.answeredBy?.has(run)) {
				// The run wrote its answer, then failed: the answer was spoken, and a hand-off it made is still awaited.
				if (!to) this.settle(ask);
			} else if (status !== "succeeded") {
				ask.state = "failed";
				this.settle(ask);
				this.push({ id: `${ask.id}-end`, ask: ask.id, persona, kind: "failed", text: `${name} could not finish that. It's in the chat.` });
			} else if (ask.cards > 0 && ask.state !== "answered") {
				ask.state = "card";
				// The card's outcome may come from the persona it was handed to: the threads stay until a run takes it in. A run that also handed off still awaits that persona's reply.
				if (!to) ask.pending = false;
				this.dropHandoff(ask);
				this.push({ id: `${ask.id}-end`, ask: ask.id, persona, kind: "card", text: `${name} needs your OK on a card.` });
			} else if (to) {
				// It asked someone else and the answer will come back through it: not silent, still open, and said once for the request, and not at all when the request already has words of the persona's.
				if (ask.noted || ask.replies > 0) continue;
				ask.noted = true;
				const names = [...to].map((id) => this.deps.name(id));
				const who = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
				this.push({ id: `${ask.id}-handoff`, ask: ask.id, persona, kind: "handoff", text: `${name} asked ${who} and will answer here.` });
			} else if (ask.state === "open") {
				ask.state = "silent";
				this.settle(ask);
				this.push({ id: `${ask.id}-end`, ask: ask.id, persona, kind: "silent", text: `${name} finished without writing back. It's in the chat.` });
			} else {
				// Answered, and this run took the hand-off's answer in: nothing is awaited any more.
				this.settle(ask);
			}
		}
	}

	/** Nothing is awaited from another persona any more: a later message from it links no run. */
	private settle(ask: Ask): void {
		ask.pending = false;
		ask.handoffs.clear();
		this.dropHandoff(ask);
	}

	/** A hand-off note still waiting when the request gets its verdict is stale: the verdict is what is said. */
	private dropHandoff(ask: Ask): void {
		this.queue = this.queue.filter((s) => !(s.kind === "handoff" && s.ask === ask.id));
	}

	/**
	 * Speaks one waiting answer: the voice server turns it into speech and `play` hands it to the page, which says whether it played. It leaves the list only
	 * when the page said so. One at a time, and a page that never says is given up on after PLAY_MS.
	 */
	async deliver(id: string, play: (pcm: Uint8Array, s: Spoken) => Promise<boolean>): Promise<DeliverResult> {
		const s = this.queue.find((x) => x.id === id);
		if (!s) return "gone";
		if (this.speaking) return "busy";
		this.speaking = true;
		try {
			let pcm: Uint8Array;
			try {
				pcm = await this.deps.speak(s.text);
			} catch (err) {
				this.deps.log(`WARN voice speech failed for ${s.id}: ${(err as Error).message}`);
				return "speech-failed";
			}
			let timer: NodeJS.Timeout | undefined;
			const played = await Promise.race([play(pcm, s).catch(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.deps.playMs ?? PLAY_MS).unref()))]).finally(() => clearTimeout(timer));
			if (!played) return "not-played";
			this.queue = this.queue.filter((x) => x.id !== id);
			return "played";
		} finally {
			this.speaking = false;
		}
	}

	/** Drops an answer without speaking it (the owner dismissed it). */
	dismiss(id: string): void {
		this.queue = this.queue.filter((x) => x.id !== id);
	}
}
