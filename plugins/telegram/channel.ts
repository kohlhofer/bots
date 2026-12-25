// The channel between one Telegram account and the house (docs/telegram.md). It reads the bot's messages by long polling, passes the paired
// account's on to a persona as a request that came in through Telegram (ServiceEnv.relay with `channel`: from bots, untrusted, never the owner's
// words), and sends back what that persona writes the owner in the request's thread. Everyone else is met with silence: a stranger, a group, an old
// code. Nothing here answers a card, and what it says of one is only that it waits and whose it is.
import { randomInt } from "node:crypto";
import type { HouseEnv, PluginAccess, PluginEvent, PluginMessage, PluginReply, PluginRequest, ServiceEnv } from "../../src/plugin-api.ts";
import { escapeControls, isObj } from "../../src/plugin-util.ts";
import { BOT_TOKEN, TelegramApi, TgError, withoutToken, type Fetch } from "./api.ts";
import { fresh, SaveError, Store, type Out, type Thread } from "./state.ts";
import { addressed, botCalled, split, type Bot } from "./text.ts";

/** How long a pairing code works. */
export const CODE_MS = 10 * 60_000;
/** Wrong codes one account may try while a code is open. */
export const CODE_TRIES = 5;
/** Requests taken from Telegram in an hour. */
export const MAX_PER_HOUR = 60;
/** A message that names no thread goes on in the bot's last one from Telegram while it is this fresh. */
export const THREAD_MS = 12 * 60 * 60_000;
/** What a run behind an answer read counts toward the next request this long. */
const TAINT_MS = 2 * 60 * 60_000;
const CARD_QUIET_MS = 10 * 60_000;
const MAX_OUT = 200;
const POLL_S = 50;
const MAX_WAIT_MS = 5 * 60_000;
/** No letter or digit that reads as another. */
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** What the channel reaches outside the house with; a test gives its own. */
export type Outside = { fetch: Fetch; wait?: (ms: number, signal: AbortSignal) => Promise<void> };

const realWait = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		timer.unref?.();
		signal.addEventListener("abort", done, { once: true });
	});

const HELP = "Write to a bot here and its answer comes back here.\n\n/bots lists your bots\n/to <name> chooses who gets your messages\n<name>: at the start of a message sends that one to another bot\n\nReply to a bot's message to answer that bot. Steps that need your OK are answered in bots, never here.";
/** The one paired account's id in Settings, Devices: its Telegram id stays out of the page. */
const ACCOUNT = "account";
const CODE = "code";
const DEVICE = "Set Telegram up from the computer bots runs on, or from one of your own devices on its tailnet.";

/** At most n characters, whole ones, of a text that is not ours. */
const short = (s: string, n: number): string => ([...s].length > n ? `${[...s].slice(0, n).join("")}…` : s);

type TgMessage = { from?: { id?: unknown; is_bot?: unknown; first_name?: unknown; username?: unknown }; chat?: { id?: unknown; type?: unknown }; text?: unknown; reply_to_message?: unknown; forward_origin?: unknown; via_bot?: unknown };
type Data = Record<string, unknown>;

export class Channel {
	private readonly env: ServiceEnv;
	private readonly house: HouseEnv;
	private readonly fetch: Fetch;
	private readonly wait: NonNullable<Outside["wait"]>;
	private readonly store: Store;
	private token: string | undefined;
	private api: TelegramApi | undefined;
	private problem: string | undefined;
	/** Telegram refused the token: nothing is asked until it is replaced. */
	private refused = false;
	/** The store has no token. */
	private gone = false;
	private code: { value: string; expires: number; tries: Map<number, number>; by: string | null } | undefined;
	private busy = false;
	private closed = false;
	/** Aborted and replaced whenever the token, the pairing or the code changes, and at the end: a poll, a wait or a send under the old one stops. */
	private turn = new AbortController();
	private off: (() => void) | undefined;
	private sending = false;
	private times: number[] = [];
	/** Whether a persona's newest run was started by nothing of the owner's: what it writes him then is sent on its own. */
	private readonly own = new Map<string, boolean>();
	private readonly carded = new Map<string, number>();
	/** Settles when the polling loop has ended. */
	done: Promise<void> = Promise.resolve();

	constructor(env: ServiceEnv, house: HouseEnv, outside: Outside) {
		this.env = env;
		this.house = house;
		this.fetch = outside.fetch;
		this.wait = outside.wait ?? realWait;
		this.store = new Store(house.dataDir, env.now);
	}

	private get s() {
		return this.store.state;
	}

	start(): void {
		this.off = this.env.subscribe((e) => {
			try {
				this.event(e);
			} catch (err) {
				// Called inside the bus's emit: nothing may be thrown into it.
				this.log(`WARN telegram: an event could not be handled: ${(err as Error).message}`);
			}
		});
		this.done = this.poll();
	}

	close(): void {
		this.closed = true;
		this.off?.();
		this.turn.abort();
	}

	private log(line: string): void {
		this.env.log(escapeControls(withoutToken(line, this.token)));
	}

	private changed(): void {
		this.turn.abort();
		this.turn = new AbortController();
		this.house.emit("changed");
	}

	private setProblem(p: string | undefined): void {
		if (this.problem === p) return;
		this.problem = p;
		if (p) this.log(`WARN telegram: ${p}`);
		this.house.emit("changed");
	}

	private bots(): Bot[] {
		return this.house.personas().filter((p) => !p.broken).map((p) => ({ id: p.id, name: p.name }));
	}

	private openCode(): NonNullable<Channel["code"]> | undefined {
		if (this.code && this.env.now() >= this.code.expires) this.code = undefined;
		return this.code;
	}

	// ---- reading Telegram ----

	private async loadToken(): Promise<void> {
		const token = await this.env.secret!.get();
		if (this.token) return;
		if (token === undefined) {
			this.gone = true;
			if (this.s.bot) this.setProblem("The bot token is no longer where bots keeps its secrets. Paste it again.");
			return;
		}
		this.token = token;
		this.api = new TelegramApi(this.fetch, token);
	}

	private async poll(): Promise<void> {
		let fails = 0;
		let loaded = false;
		while (!this.closed) {
			const { signal } = this.turn;
			try {
				if (!loaded) {
					await this.loadToken();
					loaded = true;
					if (this.closed) break;
					this.catchUp();
					void this.send();
				}
				if (!this.api || this.refused || !(this.s.paired || this.openCode())) {
					// Nobody to read for: until something changes on the page.
					await this.wait(2 ** 31 - 1, signal);
					continue;
				}
				const got = await this.api.call("getUpdates", { offset: this.s.offset, timeout: POLL_S, limit: 20, allowed_updates: ["message"] }, { timeoutMs: (POLL_S + 15) * 1000, signal });
				if (signal.aborted) continue;
				fails = 0;
				this.setProblem(undefined);
				for (const u of Array.isArray(got) ? got : []) {
					// An unpair or a close in the middle of a batch: what is left is not ours to read under the old pairing.
					if (this.closed) break;
					this.update(u);
				}
			} catch (err) {
				if (this.closed || signal.aborted) continue;
				await this.failed(err, fails++, signal);
			}
		}
	}

	/** Says what went wrong and waits as long as it takes: what Telegram asks for, or longer each time. */
	private async failed(err: unknown, fails: number, signal: AbortSignal): Promise<void> {
		if (err instanceof TgError && err.kind === "auth") {
			this.refused = true;
			this.setProblem("Telegram no longer knows this bot token. Paste a new one.");
			return;
		}
		const wait = err instanceof TgError && err.kind === "rate" ? err.retryMs! : Math.min(1000 * 2 ** Math.min(fails, 10), MAX_WAIT_MS);
		if (err instanceof SaveError) this.setProblem("What Telegram sent could not be written down, so it waits: is the disk full?");
		else if (!(err instanceof TgError)) this.setProblem(`Something went wrong: ${withoutToken((err as Error).message, this.token)}`);
		else if (err.kind !== "rate") this.setProblem(`${err.message}. Trying again.`);
		await this.wait(wait, signal);
	}

	/** One update: what it asks for is done, then it is behind us, written down before the next one is read. */
	private update(u: unknown): void {
		if (!isObj(u) || !Number.isSafeInteger(u.update_id) || (u.update_id as number) < this.s.offset) return;
		const id = u.update_id as number;
		try {
			if (isObj(u.message)) this.message(u.message as TgMessage, id);
		} catch (err) {
			if (err instanceof SaveError) throw err;
			this.log(`WARN telegram: a message could not be handled: ${(err as Error).message}`);
		}
		this.s.offset = id + 1;
		delete this.s.pending;
		this.store.save();
	}

	private message(m: TgMessage, update: number): void {
		const from = m.from?.id;
		// A private chat with a person, and nothing else: no group, no channel, no other bot.
		if (!Number.isSafeInteger(from) || m.chat?.type !== "private" || m.chat.id !== from || m.from!.is_bot !== false) return;
		const { paired } = this.s;
		if (!paired) return this.tryCode(from as number, m);
		if (from !== paired.id) return;
		if (typeof m.text !== "string" || !m.text.trim()) return this.say("I can only read text for now, so I left that out. Write it as a message.");
		const text = m.text.trim();
		const command = /^\/([A-Za-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
		if (command) return this.command(command[1].toLowerCase(), (command[2] ?? "").trim());
		this.request(m, text, update);
	}

	private tryCode(from: number, m: TgMessage): void {
		const code = this.openCode();
		if (!code || typeof m.text !== "string") return;
		const tries = code.tries.get(from) ?? 0;
		if (tries >= CODE_TRIES) return;
		const given = m.text.trim().replace(/^\/start\s+/, "").replace(/[\s-]/g, "").toUpperCase();
		if (given !== code.value) {
			if (code.tries.size < 1000) code.tries.set(from, tries + 1);
			return;
		}
		this.code = undefined;
		const first = typeof m.from?.first_name === "string" ? m.from.first_name : "";
		const user = typeof m.from?.username === "string" ? ` (@${m.from.username})` : "";
		const name = short(escapeControls(`${first}${user}`).replace(/\s+/g, " ").trim(), 60) || `account ${from}`;
		this.s.paired = { id: from, name, at: new Date(this.env.now()).toISOString(), by: code.by };
		const to = this.target();
		this.log("EVENT telegram: an account is paired");
		this.say(`This account is paired with your bots.\n\n${HELP}\n\n${to ? `Your messages go to ${this.env.name(to)}.` : "Write /to and a bot's name to choose who gets your messages."}`);
		this.house.emit("changed");
	}

	private command(name: string, arg: string): void {
		const bots = this.bots();
		if (name === "start" || name === "help") return this.say(HELP);
		if (name === "bots") {
			const paused = new Set(this.house.personas().filter((p) => p.paused).map((p) => p.id));
			const to = this.target();
			return this.say(bots.length ? `Your bots:\n${bots.map((b) => `${b.name}${b.name.toLowerCase() === b.id ? "" : ` (${b.id})`}${paused.has(b.id) ? ", paused" : ""}${b.id === to ? ", gets your messages" : ""}`).join("\n")}` : "There is no bot yet.");
		}
		if (name === "to") {
			if (!arg) {
				const to = this.target();
				return this.say(to ? `Your messages go to ${this.env.name(to)}. /to <name> changes that.` : "Write /to and a bot's name. /bots lists them.");
			}
			const bot = botCalled(bots, arg.replace(/^@/, ""));
			if (!bot) return this.say(`No bot is called ${short(escapeControls(arg), 40)}. /bots lists them.`);
			this.s.to = bot.id;
			this.house.emit("changed");
			return this.say(`Your messages go to ${bot.name} now.`);
		}
		this.say("I know /bots, /to and /help.");
	}

	/** Who gets a message that names nobody: the bot chosen, or the only one there is. */
	private target(): string | undefined {
		const bots = this.bots();
		return bots.find((b) => b.id === this.s.to)?.id ?? (bots.length === 1 ? bots[0].id : undefined);
	}

	private request(m: TgMessage, raw: string, update: number): void {
		const a = addressed(this.bots(), raw);
		if (a.unknown !== undefined) return this.say(`No bot is called ${short(escapeControls(a.unknown), 40)}. /bots lists them.`);
		const replied = isObj(m.reply_to_message) ? this.s.replies.find(([id]) => id === (m.reply_to_message as Data).message_id) : undefined;
		const before = this.s.pending?.update === update ? this.s.pending : undefined;
		const persona = before?.persona ?? a.bot?.id ?? replied?.[1] ?? this.target();
		if (!persona) return this.say("Whom is this for? Write /to and a bot's name first. /bots lists them.");
		const name = this.env.name(persona);
		if (!a.text) return this.say(`What should ${name} do? Write it after the name.`);
		const now = this.env.now();
		this.times = this.times.filter((t) => now - t < 60 * 60_000);
		if (this.times.length >= MAX_PER_HOUR) return this.say(`That is ${MAX_PER_HOUR} messages in an hour, the most I pass on from here. Write in bots, or try again later.`);
		// The request's id is on disk before the request is, so a crash between the two asks once.
		const id = before?.id ?? this.env.ulid();
		if (!before) {
			this.s.pending = { update, id, persona };
			this.store.save();
		}
		const last = Object.entries(this.s.threads).filter(([, t]) => t.persona === persona && now - t.at < THREAD_MS).sort(([, x], [, y]) => y.at - x.at)[0]?.[0];
		const thread = replied?.[1] === persona ? replied[2] : last;
		// Words of someone else's that he passes on: the persona is told they may come from outside.
		const foreign = m.forward_origin !== undefined || m.via_bot !== undefined;
		const r = this.env.relay(persona, a.text, { session: `telegram-${this.s.bot?.id ?? "0"}`, agent: "Telegram", channel: true, id, ...(thread ? { thread } : {}), ...this.flags(foreign) });
		if (!r.ok) {
			this.log(`WARN telegram: a message for ${persona} was not taken: ${r.error}`);
			return this.say(`${name} cannot take messages now. Open bots to see why.`);
		}
		this.times.push(now);
		const t = this.s.threads[r.thread];
		this.s.threads[r.thread] = { persona, at: now, since: t && !t.page ? t.since : r.id };
		const p = this.house.personas().find((x) => x.id === persona);
		if (p?.paused || p?.muted || p?.capped) this.say(`${name} ${p.paused ? "is paused" : p.muted ? "is held back after failed runs" : "has reached its spend cap"}, so your message waits. You can change that in bots.`);
	}

	/** What the runs behind the answers sent there have read: one still going counts as having read outside text. */
	private flags(foreign: boolean): { tainted?: true; browsed?: true } {
		const now = this.env.now();
		const { tainted, browsed } = this.s.read;
		const recent = (t?: number) => t !== undefined && now - t < TAINT_MS;
		return { ...(foreign || recent(tainted) || Object.keys(this.s.open).length ? { tainted: true as const } : {}), ...(recent(browsed) ? { browsed: true as const } : {}) };
	}

	// ---- the house's side ----

	private event(e: PluginEvent): void {
		if (!this.s.paired) return;
		const d = (isObj(e.data) ? e.data : {}) as Data;
		const owner = this.env.owner.id;
		if (e.type === "run.started" && e.persona && e.run) this.started(e.persona, e.run, d);
		else if (e.type === "run.finished" && e.persona && e.run) this.finished(e.run, d);
		else if (e.type === "approval.added" && e.persona) this.card(e.persona, e.run);
		else if (e.type === "message.created" && typeof d.id === "string") {
			if (e.persona === owner) {
				const m = this.env.message(owner, d.id);
				if (m) this.answer(m, true);
			} else if (typeof d.thread === "string") {
				const t = this.s.threads[d.thread];
				// He took the thread up on the page: its answers stay there until he writes from Telegram again.
				if (t && !t.page && (d.from === owner || d.kind === "ui-action")) {
					t.page = true;
					this.store.save();
				}
				const run = typeof d.run === "string" ? this.s.open[d.run] : undefined;
				if (run) {
					run.handed = true;
					this.store.save();
				}
			}
		}
	}

	/** The thread of Telegram's a message woke its reader for, unless it was the owner's own words on the page. */
	private threadOf(m: PluginMessage): string | undefined {
		const id = m.origin?.thread ?? m.thread;
		const t: Thread | undefined = this.s.threads[id];
		return t && !t.page && m.from !== this.env.owner.id ? id : undefined;
	}

	private started(persona: string, run: string, d: Data): void {
		if (this.env.personaProblem(persona) === "missing") return;
		const ids = Array.isArray(d.consumed) ? d.consumed.filter((x): x is string => typeof x === "string") : [];
		const messages = ids.map((id) => this.env.message(persona, id));
		const triggers = Array.isArray(d.triggers) ? d.triggers : [];
		const owner = this.env.owner.id;
		// Anything of the owner's behind it, or anything not known, and what it writes is an answer, not news.
		this.own.set(persona, !triggers.some((t) => t === "manual" || t === "continue") && messages.every((m) => m !== undefined && m.from !== owner && !["relay", "voice", "ui-action"].includes(m.kind ?? "") && m.origin?.from !== owner && !m.origin?.via));
		const thread = messages.flatMap((m) => (m ? [this.threadOf(m)] : [])).find((t) => t !== undefined);
		if (!thread) return;
		this.s.open[run] = { persona, thread, at: this.env.now() };
		this.store.save();
		// "typing" for a few seconds: he sees that it was taken up. Nothing depends on it.
		void this.api?.call("sendChatAction", { chat_id: this.s.paired!.id, action: "typing" }, { signal: this.turn.signal }).catch(() => {});
	}

	private finished(run: string, d: Data): void {
		const o = this.s.open[run];
		if (!o) return;
		// The answer is written before the run ends, and may not have been announced yet.
		this.catchUp();
		delete this.s.open[run];
		const now = this.env.now();
		if (d.tainted !== false || d.browsed === true) this.s.read.tainted = now;
		if (d.browsed === true) this.s.read.browsed = now;
		const name = this.env.name(o.persona);
		if (!o.replied && this.s.threads[o.thread]?.page !== true) {
			if (d.status !== "succeeded") this.say(`${name} ${d.status === "stopped" ? "was stopped before it answered" : "could not finish that"}. Open bots to see more.`);
			else if (!o.carded && !o.handed) this.say(`${name} finished without writing an answer. Open bots to see what it did.`);
		}
		this.store.save();
	}

	/** Something waits for the owner's OK: that, and whose it is. Never what it says. */
	private card(persona: string, run: string | null): void {
		const o = run ? this.s.open[run] : undefined;
		const now = this.env.now();
		if (o ? o.carded : !this.s.forward || now - (this.carded.get(persona) ?? -CARD_QUIET_MS) < CARD_QUIET_MS) return;
		if (this.env.personaProblem(persona) === "missing") return;
		this.carded.set(persona, now);
		if (o) o.carded = true;
		this.say(`${this.env.name(persona)} waits for your answer on something. Open Approvals in bots: it cannot be answered here.`);
		this.store.save();
	}

	/** The answers in Telegram's threads that are in his box and were not sent, such as those written as bots went down. */
	private catchUp(): void {
		if (!this.s.paired) return;
		for (const m of this.env.messages(this.env.owner.id)) this.answer(m, false);
	}

	/** A message to the owner: sent on when it answers something from Telegram, or when a bot wrote it on its own and he wants those. */
	private answer(m: PluginMessage, news: boolean): void {
		if (m.from === "bots" || m.from === this.env.owner.id || this.s.sent.includes(m.id) || this.env.personaProblem(m.from) === "missing") return;
		const t = this.s.threads[m.thread];
		if (t) {
			if (t.page || m.id <= t.since) return;
			t.at = this.env.now();
			for (const o of Object.values(this.s.open)) if (o.thread === m.thread && o.persona === m.from) o.replied = true;
		} else if (!news || !this.s.forward || this.own.get(m.from) !== true || this.env.message(m.from, m.thread)?.from === this.env.owner.id) return;
		this.s.sent.push(m.id);
		this.push({ message: m.id, persona: m.from, thread: m.thread, part: 0 });
		this.store.save();
	}

	// ---- writing to Telegram ----

	private say(text: string): void {
		this.push({ text, part: 0 });
	}

	private push(o: Out): void {
		this.s.out.push(o);
		if (this.s.out.length > MAX_OUT) this.s.out.splice(0, this.s.out.length - MAX_OUT);
		// After the caller has written the state down.
		setImmediate(() => void this.send());
	}

	private parts(o: Out): string[] {
		if (o.text !== undefined) return [o.text];
		const m = this.env.message(this.env.owner.id, o.message!);
		if (!m) return [];
		const body = withoutToken(m.body, this.token);
		return split(this.env.name(m.from), this.env.holdsToken(body) ? "(Held back: it holds the key to your bots page. Read it in bots.)" : body);
	}

	/** Sends what waits, in order, each message once: how far it got is written down after each. One at a time runs. */
	private async send(): Promise<void> {
		if (this.sending) return;
		this.sending = true;
		let fails = 0;
		try {
			while (!this.closed && !this.refused && this.api && this.s.paired && this.s.out.length) {
				const { signal } = this.turn;
				const o = this.s.out[0];
				const next = (): void => {
					if (this.s.out[0] === o) this.s.out.shift();
				};
				const parts = this.parts(o);
				if (o.part >= parts.length) {
					next();
					this.store.save();
					continue;
				}
				try {
					// No previews: Telegram would open every address a bot writes.
					const sent = await this.api.call("sendMessage", { chat_id: this.s.paired.id, text: parts[o.part], link_preview_options: { is_disabled: true } }, { signal });
					fails = 0;
					// Unpaired while it was on its way: there is nothing to note.
					if (this.s.out[0] !== o) continue;
					o.part++;
					if (isObj(sent) && Number.isSafeInteger(sent.message_id) && o.persona && o.thread) this.s.replies.push([sent.message_id as number, o.persona, o.thread]);
					if (o.part >= parts.length) next();
					this.store.save();
				} catch (err) {
					if (this.closed || signal.aborted) continue;
					if (err instanceof TgError && err.kind === "refused") {
						// Telegram will never take this one (the chat was blocked, say): it stays in bots.
						this.setProblem(`A message was not delivered. ${err.message}`);
						next();
						this.store.save();
					} else await this.failed(err, fails++, signal);
				}
			}
		} catch (err) {
			this.log(`WARN telegram: sending stopped: ${(err as Error).message}`);
		} finally {
			this.sending = false;
		}
	}

	// ---- the Settings tab ----

	private status(local: boolean): unknown {
		const code = this.openCode();
		const username = this.s.bot?.username ?? null;
		return {
			token: this.s.bot !== undefined && !this.gone,
			bot: username,
			paired: this.s.paired ? { name: this.s.paired.name, at: this.s.paired.at } : null,
			// The code is for whoever may set this up.
			code: code && local ? { value: `${code.value.slice(0, 4)}-${code.value.slice(4)}`, expires: new Date(code.expires).toISOString(), link: `https://t.me/${username}?start=${code.value}` } : null,
			to: this.target() ?? null,
			forward: this.s.forward,
			problem: this.problem ?? null,
			bots: this.bots(),
			local,
		};
	}

	/** For Settings, Devices: the paired account, or the code that would pair one, with the device that asked for it. Removing that device, or Sign out everywhere, ends it. */
	readonly access = {
		list: (): readonly PluginAccess[] => {
			const p = this.s.paired;
			if (p) return [{ id: ACCOUNT, name: p.name, kind: "Telegram", added: p.at, ...(p.by !== undefined ? { by: p.by } : {}) }];
			const c = this.openCode();
			return c ? [{ id: CODE, name: "a pairing code", kind: "Telegram", added: new Date(c.expires - CODE_MS).toISOString(), by: c.by }] : [];
		},
		revoke: (id: string): boolean => {
			if (id === CODE && this.openCode()) {
				this.code = undefined;
				this.changed();
				return true;
			}
			if (id !== ACCOUNT || !this.s.paired) return false;
			this.unpair();
			return true;
		},
	};

	async route(req: PluginRequest): Promise<PluginReply> {
		const path = req.path.replace(/^\/+|\/+$/g, "");
		if (req.method === "GET") return path === "status" ? { body: this.status(req.local) } : { status: 404, body: { error: "no such route" } };
		const body = (isObj(req.body) ? req.body : {}) as Data;
		const no = (status: number, error: string): PluginReply => ({ status, body: { error } });
		const ok = (): PluginReply => ({ body: this.status(req.local) });
		// Turning things off works from anywhere the page is open; opening the house to Telegram, or sending more there, only from the owner's device.
		if (path === "unpair") {
			this.unpair();
			return ok();
		}
		if (path === "forward" && body.on === false) {
			this.s.forward = false;
			this.store.save();
			return ok();
		}
		if (path === "token/remove") return this.once(async () => {
			await this.env.secret!.delete();
			this.forget();
			this.log("EVENT telegram: the bot token is removed");
			return ok();
		});
		if (path === "pair/cancel") {
			this.code = undefined;
			this.changed();
			return ok();
		}
		if (!["token", "pair", "to", "forward"].includes(path)) return no(404, "no such route");
		if (!req.local) return no(403, DEVICE);
		if (path === "token") return this.once(() => this.setToken(body.token, ok, no));
		if (path === "pair") {
			if (!this.api || !this.s.bot) return no(409, "Paste a bot token first.");
			if (this.refused) return no(409, "Telegram no longer knows this bot token. Paste a new one first.");
			if (this.s.paired) return no(409, "An account is paired already. Unpair it first.");
			this.code = { value: Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join(""), expires: this.env.now() + CODE_MS, tries: new Map(), by: req.device ?? null };
			this.changed();
			return ok();
		}
		if (path === "to") {
			const bot = this.bots().find((b) => b.id === body.bot);
			if (!bot) return no(400, "That bot is not in this house.");
			this.s.to = bot.id;
			this.store.save();
			return ok();
		}
		if (body.on !== true) return no(400, "on must be true or false.");
		if (!this.s.paired) return no(409, "Pair your Telegram account first.");
		this.s.forward = true;
		this.store.save();
		return ok();
	}

	/** One change of the token at a time. */
	private async once(run: () => Promise<PluginReply>): Promise<PluginReply> {
		if (this.busy) return { status: 409, body: { error: "The token is being changed already. Try again in a moment." } };
		this.busy = true;
		try {
			return await run();
		} finally {
			this.busy = false;
		}
	}

	private async setToken(raw: unknown, ok: () => PluginReply, no: (status: number, error: string) => PluginReply): Promise<PluginReply> {
		const token = typeof raw === "string" ? raw.trim() : "";
		if (!BOT_TOKEN.test(token)) return no(400, "That is not a bot token. BotFather's looks like 123456789:AbC… with about 35 characters after the colon.");
		const api = new TelegramApi(this.fetch, token);
		let me: unknown;
		let hook: unknown;
		try {
			me = await api.call("getMe", {});
			hook = await api.call("getWebhookInfo", {});
		} catch (err) {
			return no(err instanceof TgError && err.kind === "auth" ? 400 : 502, `${err instanceof TgError ? err.message : "Telegram could not be reached"}. Nothing was changed.`);
		}
		if (!isObj(me) || me.is_bot !== true || !Number.isSafeInteger(me.id) || typeof me.username !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(me.username)) return no(502, "Telegram's answer was not a bot's. Nothing was changed.");
		if (isObj(hook) && typeof hook.url === "string" && hook.url) return no(409, "Another program already gets this Telegram bot's messages. Make a new one with BotFather for bots.");
		if (this.closed) return no(503, "bots is shutting down.");
		try {
			await this.env.secret!.set(token);
		} catch (err) {
			return no(500, withoutToken((err as Error).message, token));
		}
		// A new token of the same bot keeps the pairing; another bot starts from nothing.
		if (this.s.bot?.id !== String(me.id)) this.forget();
		this.s.bot = { id: String(me.id), username: me.username };
		this.token = token;
		this.api = api;
		this.refused = false;
		this.gone = false;
		this.problem = undefined;
		this.store.save();
		this.log("EVENT telegram: a bot token is set");
		this.changed();
		void this.send();
		return ok();
	}

	/** Nobody is paired: nothing more is read or sent, and what waited to be sent stays in bots. */
	private unpair(): void {
		const { bot, offset, to, paired } = this.s;
		this.store.state = { ...fresh(), ...(bot ? { bot } : {}), offset, ...(to ? { to } : {}) };
		this.code = undefined;
		this.changed();
		this.store.save();
		if (paired) this.log("EVENT telegram: the account is unpaired");
	}

	private forget(): void {
		this.unpair();
		this.store.state = fresh();
		this.token = undefined;
		this.api = undefined;
		this.refused = false;
		this.problem = undefined;
		this.store.save();
		this.changed();
	}
}

