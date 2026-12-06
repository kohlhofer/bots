// Spend caps: what the house's model calls used, a day and a month, for the house and for each persona, and the caps that stop
// unattended work at a limit. Every call is counted where it is made: the Models given to the Harness (persona runs, workers,
// compaction), the browser's and the call checker's closures and the goal judge (charged to their persona with chargeTo), and a
// build's coding agent from its JSON log. The count is runs/spend.json, one file kept to the last 62 days.
// A cap is checked before new work starts (runtime.ts dispatch), never mid-run: a run that started under it finishes.
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type { AssistantMessage, AssistantMessageEventStream, Models } from "@earendil-works/pi-ai";
import type { House } from "./house.ts";
import { quarantine, writeAtomic } from "./fsx.ts";
import { localDate } from "./records.ts";

/** Tokens the model was sent fresh or wrote (input, output and cache writes; cache reads are left out) and the call's whole price in USD, 0 when the model has none. */
export type Use = { tokens: number; cost: number };
type Day = { house: Use; personas: Record<string, Use> };
/** `lost`: the local date a count that did not parse was moved aside; that day's and that month's caps count as reached. */
type SpendFile = { v: 1; days: Record<string, Day>; lost?: string };

/** Days kept in runs/spend.json: two months, so this month and the last are always whole. */
export const KEEP_DAYS = 62;
/** The share of a cap at which the page warns. */
export const WARN_AT = 0.8;

export const spendFile = (house: House) => path.join(house.runsDir(), "spend.json");

const zero = (): Use => ({ tokens: 0, cost: 0 });
const plus = (a: Use, b: Use): Use => ({ tokens: a.tokens + b.tokens, cost: a.cost + b.cost });

/** What one model call used, from pi-ai's `Usage` or pi's JSON event; undefined when there is nothing to count. */
export function useOf(u: unknown): Use | undefined {
	if (!u || typeof u !== "object") return undefined;
	const x = u as { totalTokens?: unknown; input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: { total?: unknown } };
	const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
	// Cache reads are cheap and repeat the whole prompt each turn, so they would make a cap mostly a count of context size: they are left out.
	// A provider that reports only a total gives that total less any cache reads.
	const parts = n(x.input) + n(x.output) + n(x.cacheWrite);
	const tokens = parts || Math.max(0, n(x.totalTokens) - n(x.cacheRead));
	const cost = n(x.cost?.total);
	return tokens || cost ? { tokens: Math.round(tokens), cost } : undefined;
}

/** The usage in one line of a build's pi log (`--mode json`): an assistant message's end. */
export function useOfPiEvent(ev: Record<string, unknown>): Use | undefined {
	if (ev.type !== "message_end") return undefined;
	const m = ev.message as { role?: string; usage?: unknown } | undefined;
	return m?.role === "assistant" ? useOf(m.usage) : undefined;
}

export type Caps = {
	/** bots.yaml `daily_tokens`: the house's tokens a day. */
	daily?: number;
	/** bots.yaml `monthly_tokens`: the house's tokens a calendar month. */
	monthly?: number;
	/** persona.md `bots.daily_tokens`: the persona's own tokens a day. */
	persona?: (id: string) => number | undefined;
};

/** A cap that is reached: whose, over which period, what was used and the cap. */
export type Reached = { scope: "house" | "persona"; persona?: string; period: "day" | "month"; used: number; cap: number; unknown?: true };

export type Level = "ok" | "near" | "reached";
export const levelOf = (used: number, cap: number | undefined): Level => (cap === undefined ? "ok" : used >= cap ? "reached" : used >= cap * WARN_AT ? "near" : "ok");

/** The counts, read at start and written after every call that used something. */
export class Spend {
	private data: SpendFile = { v: 1, days: {} };
	private file: string;
	private now: () => number;
	private log: (line: string) => void;
	/** Where a count that did not parse was moved this start, for the owner's notice. */
	readonly quarantined?: string;
	constructor(file: string, now: () => number, log: (line: string) => void = () => {}) {
		this.file = file;
		this.now = now;
		this.log = log;
		let text: string | undefined;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`WARN ${file} could not be read, counting from zero: ${(err as Error).message}`);
		}
		if (text === undefined) return;
		let v: Partial<SpendFile> | undefined;
		try {
			v = JSON.parse(text);
		} catch (err) {
			// Counting from zero would lift every cap mid-month. The file is kept aside, and what is unknown counts as reached until it turns.
			this.quarantined = quarantine(file, (err as Error).message, this.now(), false);
			this.data.lost = localDate(this.now());
			this.log(`WARN ${file} does not parse (${(err as Error).message}): moved aside to ${this.quarantined ? path.basename(this.quarantined) : "nowhere"}; the caps count as reached for the rest of the day and the month`);
			this.save();
			return;
		}
		if (v && typeof v === "object" && v.days && typeof v.days === "object") this.data = { v: 1, days: v.days, ...(typeof v.lost === "string" ? { lost: v.lost } : {}) };
	}

	private save(): void {
		try {
			writeAtomic(this.file, JSON.stringify(this.data), { fsync: true });
		} catch (err) {
			this.log(`WARN ${this.file} not written: ${(err as Error).message}`);
		}
	}

	/** Whether the count of today (or this month) was lost: its caps count as reached. */
	lostDay(): boolean {
		return this.data.lost === localDate(this.now());
	}
	lostMonth(): boolean {
		return this.data.lost?.slice(0, 7) === localDate(this.now()).slice(0, 7);
	}

	/** Adds one call's use to today, for the house and, when known, its persona. */
	add(persona: string | undefined, use: Use): void {
		const date = localDate(this.now());
		const day = (this.data.days[date] ??= { house: zero(), personas: {} });
		day.house = plus(day.house, use);
		if (persona) day.personas[persona] = plus(day.personas[persona] ?? zero(), use);
		const dates = Object.keys(this.data.days).sort();
		for (const d of dates.slice(0, Math.max(0, dates.length - KEEP_DAYS))) delete this.data.days[d];
		if (this.data.lost && !this.lostMonth()) delete this.data.lost;
		this.save();
	}

	today(): Use {
		return this.data.days[localDate(this.now())]?.house ?? zero();
	}
	month(): Use {
		const m = localDate(this.now()).slice(0, 7);
		return Object.entries(this.data.days)
			.filter(([d]) => d.startsWith(m))
			.reduce((a, [, d]) => plus(a, d.house), zero());
	}
	personaToday(id: string): Use {
		return this.data.days[localDate(this.now())]?.personas[id] ?? zero();
	}
	/** Every persona's use today, for the page. */
	personasToday(): Record<string, Use> {
		return { ...(this.data.days[localDate(this.now())]?.personas ?? {}) };
	}

	/** The first cap reached for work of this persona (the house's day, its month, then the persona's own day); undefined when none is. */
	reached(caps: Caps, persona?: string): Reached | undefined {
		const lostDay = this.lostDay();
		const unknown = (used: number, cap: number) => (used < cap ? { unknown: true as const } : {});
		const day = this.today().tokens;
		if (caps.daily !== undefined && (day >= caps.daily || lostDay)) return { scope: "house", period: "day", used: day, cap: caps.daily, ...unknown(day, caps.daily) };
		if (caps.monthly !== undefined) {
			const month = this.month().tokens;
			if (month >= caps.monthly || this.lostMonth()) return { scope: "house", period: "month", used: month, cap: caps.monthly, ...unknown(month, caps.monthly) };
		}
		const own = persona ? caps.persona?.(persona) : undefined;
		if (persona && own !== undefined) {
			const used = this.personaToday(persona).tokens;
			if (used >= own || lostDay) return { scope: "persona", persona, period: "day", used, cap: own, ...unknown(used, own) };
		}
		return undefined;
	}

	/** What the page shows: the house's day and month against its caps, and each persona's day against its own. */
	view(caps: Caps, personas: readonly string[]) {
		const today = this.today();
		const month = this.month();
		const each = this.personasToday();
		// A lost count is not known to be under its cap.
		const level = (used: number, cap: number | undefined, lost: boolean): Level => (lost && cap !== undefined ? "reached" : levelOf(used, cap));
		return {
			today: { ...today, cap: caps.daily ?? null, level: level(today.tokens, caps.daily, this.lostDay()) },
			month: { ...month, cap: caps.monthly ?? null, level: level(month.tokens, caps.monthly, this.lostMonth()) },
			personas: Object.fromEntries(
				personas.map((id) => {
					const u = each[id] ?? zero();
					const cap = caps.persona?.(id);
					return [id, { ...u, cap: cap ?? null, level: level(u.tokens, cap, this.lostDay()) }];
				}),
			),
		};
	}
}

/** The notice id of a reached cap: one a day (or a month) for each. */
export const reachedNoticeId = (r: Reached, now: number): string => (r.period === "month" ? `spend-house-month-${localDate(now).slice(0, 7)}` : r.scope === "house" ? `spend-house-day-${localDate(now)}` : `spend-${r.persona}-day-${localDate(now)}`);

/** Tokens in words: 1,234,567. */
export const tokenWords = (n: number): string => Math.round(n).toLocaleString("en-US");

/** The owner's one notice when a cap is reached. */
export function reachedNotice(r: Reached, name: (id: string) => string): string {
	if (r.unknown) return spendLostNotice(r.period === "month" ? "month" : "day");
	const until = r.period === "month" ? "the first of next month" : "midnight";
	const key = r.scope === "persona" ? "its daily tokens on its Setup page" : r.period === "month" ? "Monthly tokens in Settings, General" : "Daily tokens in Settings, General";
	const who = r.scope === "persona" ? name(r.persona!) : "The house";
	const its = r.scope === "persona" ? "its" : "the house's";
	return `${who} has used ${tokenWords(r.used)} tokens ${r.period === "month" ? "this month" : "today"}, ${its} cap of ${tokenWords(r.cap)}. Until ${until}, schedules, jobs, messages between personas, goals and requests from agents wait in the inbox; your own messages still run. Raise or remove ${key} to let them go on.`;
}

/** The owner's notice when runs/spend.json did not parse: what was used is unknown, and the caps hold until it turns. */
export function spendLostNotice(period: "day" | "month" = "month"): string {
	return `runs/spend.json, the count of tokens used, did not parse, so bots moved it aside (runs/spend.json.corrupt-...) and does not know what was used ${period === "month" ? "this month" : "today"}. Rather than start again from zero, every token cap that is set counts as reached until ${period === "month" ? "the first of next month (a daily cap until midnight)" : "midnight"}: schedules, jobs, messages between personas, goals and requests from agents wait; your own messages still run. Remove a cap in Settings, General or on a Setup page to let work go on.`;
}

// ---- the meter ----

const charging = new AsyncLocalStorage<string>();

/** Runs `fn` with every model call it makes charged to `persona`: the checkers and the goal judge, which call the model outside a run's conversation. */
export const chargeTo = <T>(persona: string, fn: () => T): T => charging.run(persona, fn);

/** Who a call was made for: the persona chargeTo named, or the provider session id the Harness passes (a conversation's), for the caller to resolve. */
/**
 * Provider session id → the persona it is charged to, learned from the conversations the Harness index lists (a Harness call names only its
 * session). Each conversation is read once; one gone from the index is forgotten with its session, so the map holds the live ones.
 */
export class SessionOwners<C = string> {
	private owners = new Map<string, string>();
	/** Conversations read, and the session each had (none: nothing to learn). */
	private learned = new Map<C, string | undefined>();

	/** The persona of `session`, after learning the conversations of `live` not read yet; `read` gives a conversation's session and persona. */
	async ownerOf(session: string, live: () => Promise<C[]>, read: (conv: C) => Promise<{ session?: string; persona?: string }>): Promise<string | undefined> {
		const known = this.owners.get(session);
		if (known !== undefined) return known;
		const now = await live();
		const keep = new Set(now);
		for (const [conv, sid] of this.learned) {
			if (keep.has(conv)) continue;
			this.learned.delete(conv);
			if (sid !== undefined) this.owners.delete(sid);
		}
		for (const conv of now) {
			if (this.learned.has(conv)) continue;
			const r = await read(conv);
			const sid = r.session && r.persona ? r.session : undefined;
			if (sid) this.owners.set(sid, r.persona!);
			this.learned.set(conv, sid);
		}
		return this.owners.get(session);
	}

	/** How many sessions and conversations it holds (tests). */
	get size(): { sessions: number; conversations: number } {
		return { sessions: this.owners.size, conversations: this.learned.size };
	}
}

export type Charge = (use: Use, who: { persona?: string; session?: string }) => void;

/**
 * `models` with every request counted: each of the stream and complete forms reports its final message's usage to `charge`. A complete form
 * calls the models' own stream form on the models themselves, not through this wrapper, so a call is counted once whichever form the
 * caller used. Everything else is the models' own.
 */
export function meterModels(models: Models, charge: Charge): Models {
	const count = (result: Promise<AssistantMessage>, options: unknown): void => {
		const persona = charging.getStore();
		const session = (options as { sessionId?: unknown } | undefined)?.sessionId;
		result.then(
			(m) => {
				const use = useOf(m?.usage);
				if (use) charge(use, { ...(persona ? { persona } : {}), ...(typeof session === "string" ? { session } : {}) });
			},
			() => {},
		);
	};
	const stream = (s: AssistantMessageEventStream, options: unknown): AssistantMessageEventStream => (count(s.result(), options), s);
	const done = (p: Promise<AssistantMessage>, options: unknown): Promise<AssistantMessage> => (count(p, options), p);
	const own: Partial<Models> = {
		stream: (model, context, options) => stream(models.stream(model, context, options), options),
		streamSimple: (model, context, options) => stream(models.streamSimple(model, context, options), options),
		streamDeferred: (model, handle, options) => stream(models.streamDeferred(model, handle, options), options),
		complete: (model, context, options) => done(models.complete(model, context, options), options),
		completeSimple: (model, context, options) => done(models.completeSimple(model, context, options), options),
		fetchDeferred: (model, handle, options) => done(models.fetchDeferred(model, handle, options), options),
	};
	return new Proxy(models, {
		get(target, prop) {
			if (typeof prop === "string" && Object.hasOwn(own, prop)) return own[prop as keyof Models];
			const v = Reflect.get(target, prop, target);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}
