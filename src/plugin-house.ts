// A plugin's place in the house's own loop (src/plugin-api.ts HouseEnv and HouseHooks): its env, made once when the house opens and before crash
// recovery, its mail (messages from bots of the kinds it declared) and its hooks, each called inside the core's order and never allowed to stop it.
// The runtime holds one Houses and asks it at the points tasks used to be wired in by hand: each sweep, before a message starts a run, when a run
// ends, for a run's retry, for a message's frame, for a page's badge and for a memory line's open work.
import fs from "node:fs";
import path from "node:path";
import { MAX_PLUGIN_DATA, PERSONA, TOKEN, type House, type Message, type Meta } from "./house.ts";
import type { HouseEnv, HouseHooks, PluginEnv, PluginOwnMessage, PluginPersona, PluginReport, PluginRunRecord, PluginWaiting } from "./plugin-api.ts";
import type { Active } from "./plugin.ts";
import type { FailureClass } from "./failure.ts";

type Hooked = { name: string; kinds: ReadonlySet<string>; hooks: HouseHooks };

/** What the house hands each plugin's house(): the runtime's own reads and its one write path for plugin messages. */
export type HouseSide = {
	house: House;
	hopLimit: number;
	now(): number;
	log(line: string): void;
	personas(): readonly PluginPersona[];
	runs(since: number): readonly PluginRunRecord[];
	/** What waits on the owner on the Approvals page now. */
	waiting(): readonly PluginWaiting[];
	/** Tells the page: `<plugin>.<type>`. */
	emit(type: string, data: unknown): void;
	/** A message was written: the page hears it as any other. */
	written(meta: Meta): void;
	/** A part of a loaded plugin did not start: its report says so (pluginProblem). */
	problem?(name: string, text: string): void;
};

/** A plugin's message as its hooks read it. */
export function ownMessage(m: Message): PluginOwnMessage {
	return {
		id: m.meta.id,
		from: m.meta.from,
		to: m.meta.to,
		thread: m.meta.thread,
		created: m.meta.created,
		hop: m.meta.hop,
		body: m.body,
		...(m.meta.kind ? { kind: m.meta.kind } : {}),
		...(m.meta.data ? { data: m.meta.data } : {}),
		...(m.meta.authors ? { authors: m.meta.authors } : {}),
	};
}

export class Houses {
	private readonly hooked: Hooked[] = [];
	private readonly side: HouseSide;

	constructor(active: readonly Active[], tools: (name: string) => PluginEnv, side: HouseSide) {
		this.side = side;
		const taken = new Map<string, string>();
		for (const a of active) {
			const kinds = new Set(a.plugin.kinds ?? []);
			const clash = [...kinds].find((k) => taken.has(k));
			if (clash) {
				side.log(`ERROR plugin ${a.name}: the message kind ${clash} is ${taken.get(clash)}'s; its house hooks are off`);
				side.problem?.(a.name, `its message kind ${clash} is ${taken.get(clash)}'s, so its house hooks are off`);
				continue;
			}
			for (const k of kinds) taken.set(k, a.name);
			if (!a.plugin.house) continue;
			try {
				const hooks = a.plugin.house(this.envFor(a, kinds, tools(a.name)));
				if (hooks) this.hooked.push({ name: a.name, kinds, hooks });
			} catch (err) {
				side.log(`ERROR plugin ${a.name}: house() failed, its hooks are off: ${(err as Error).message}`);
				side.problem?.(a.name, `its house hooks did not start, so they are off: ${String((err as Error)?.message ?? err).split("\n")[0].slice(0, 200)}`);
			}
		}
	}

	private envFor(a: Active, kinds: ReadonlySet<string>, base: PluginEnv): HouseEnv {
		const side = this.side;
		const house = side.house;
		const dataDir = path.join(house.runsDir(), a.name);
		fs.mkdirSync(dataDir, { recursive: true });
		const owner = house.owner.id;
		return Object.freeze({
			...base,
			config: a.config,
			hopLimit: side.hopLimit,
			dataDir,
			personas: () => side.personas(),
			runs: (since: number) => side.runs(since),
			waiting: () => side.waiting(),
			reports: (since: number) => this.reports(since, a.name),
			emit: (type: string, data?: unknown) => side.emit(`${a.name}.${type}`, data ?? null),
			mail: Object.freeze({
				send: (m: Parameters<HouseEnv["mail"]["send"]>[0]) => {
					if (!TOKEN.test(m.id)) throw new Error(`${a.name}: bad message id ${JSON.stringify(m.id).slice(0, 80)}`);
					if (!(kinds.has(m.kind) || (m.kind === "notice" && m.to === owner))) throw new Error(`${a.name}: kind ${m.kind} is not one it declared (a notice goes to the owner only)`);
					if (m.to !== owner && !(PERSONA.test(m.to) && house.isPersona(m.to))) throw new Error(`${a.name}: ${m.to} is not a persona of this house`);
					if (!Number.isInteger(m.hop) || m.hop < 0) throw new Error(`${a.name}: hop must be a whole number`);
					if (!TOKEN.test(m.thread)) throw new Error(`${a.name}: bad thread`);
					if (m.data !== undefined && JSON.stringify(m.data).length > MAX_PLUGIN_DATA) throw new Error(`${a.name}: data is over ${MAX_PLUGIN_DATA} bytes`);
					if (m.authors?.some((x) => !TOKEN.test(x))) throw new Error(`${a.name}: an author is not an id`);
					if (house.exists(m.to, m.id)) return;
					const meta: Meta = {
						id: m.id,
						from: "bots",
						to: m.to,
						thread: m.thread,
						hop: Math.min(m.hop, side.hopLimit),
						created: new Date(side.now()).toISOString(),
						kind: m.kind,
						plugin: a.name,
						...(m.data ? { data: { ...m.data } } : {}),
						...(m.authors?.length ? { authors: [...m.authors] } : {}),
						...(m.owner === true ? { owned: true as const } : {}),
					};
					house.write(meta, m.body);
					side.written(meta);
				},
				exists: (box: string, id: string) => TOKEN.test(id) && house.exists(box, id),
				waiting: (box: string, id: string) => TOKEN.test(id) && fs.existsSync(path.join(house.inbox(box), `${id}.md`)),
			}),
		});
	}

	/** Runs one hook of each plugin; a throw is logged and the rest go on. */
	private each<T>(what: string, fn: (h: Hooked) => T): T[] {
		const out: T[] = [];
		for (const h of this.hooked)
			try {
				out.push(fn(h));
			} catch (err) {
				this.side.log(`ERROR plugin ${h.name}: ${what}: ${(err as Error).message}`);
			}
		return out;
	}

	/** What every plugin's `report` hook but `except`'s says of the time from `since` on; a hook that throws, or a line not of the shape, is left out. */
	reports(since: number, except?: string): PluginReport[] {
		const out: PluginReport[] = [];
		for (const lines of this.each("report", (h) => (h.name === except || !h.hooks.report ? [] : h.hooks.report(since))))
			for (const l of Array.isArray(lines) ? lines : [])
				if (l && typeof l.persona === "string" && typeof l.text === "string" && l.text.trim())
					out.push({ persona: l.persona, text: l.text, ...(typeof l.href === "string" && l.href.startsWith("#/") ? { href: l.href } : {}), ...(l.needs === true ? { needs: true } : {}) });
		return out;
	}

	/** The first plugin's ranking for recall, wrapped so a throw is logged once per call and costs only its half of a search. */
	ranker(): import("./recall.ts").Ranker | undefined {
		const h = this.hooked.find((x) => x.hooks.recall);
		if (!h) return undefined;
		const r = h.hooks.recall!;
		const side = this.side;
		return {
			sync: (added, removed) => {
				try {
					r.sync(added, removed);
				} catch (err) {
					side.log(`ERROR plugin ${h.name}: recall sync: ${(err as Error).message}`);
					throw err;
				}
			},
			search: async (query, limit, allow) => {
				try {
					return (await r.search(query, limit, allow)).filter((x) => allow(x.key)).slice(0, limit);
				} catch (err) {
					side.log(`WARN plugin ${h.name}: recall search: ${(err as Error).message}`);
					throw err;
				}
			},
		};
	}

	sweep(isRunning: (persona: string) => boolean): void {
		this.each("sweep", (h) => h.hooks.sweep?.({ isRunning }));
	}

	/** Whether a message may start a run: false for a plugin's message its plugin has moved on from. Any other message: true. */
	current(m: Message): boolean {
		if (m.meta.from !== "bots" || !m.meta.plugin) return true;
		const h = this.hooked.find((x) => x.name === m.meta.plugin && m.meta.kind !== undefined && x.kinds.has(m.meta.kind));
		if (!h?.hooks.current) return true;
		try {
			return h.hooks.current(ownMessage(m)) !== false;
		} catch (err) {
			this.side.log(`ERROR plugin ${h.name}: current: ${(err as Error).message}`);
			return true;
		}
	}

	runEnded(persona: string, messages: readonly string[], status: string, failure?: FailureClass): void {
		this.each("runEnded", (h) => h.hooks.runEnded?.({ persona, messages: [...messages], status, ...(failure ? { failure } : {}) }));
	}

	/** Why a plugin retries this run itself, or undefined. */
	retries(messages: readonly string[]): string | undefined {
		return this.each("retries", (h) => h.hooks.retries?.(messages)).find((x): x is string => typeof x === "string");
	}

	frame(m: Message): string | undefined {
		if (m.meta.from !== "bots" || !m.meta.plugin) return undefined;
		const h = this.hooked.find((x) => x.name === m.meta.plugin && m.meta.kind !== undefined && x.kinds.has(m.meta.kind));
		if (!h?.hooks.frame) return undefined;
		try {
			const f = h.hooks.frame(ownMessage(m));
			return typeof f === "string" && f.trim() ? f : undefined;
		} catch (err) {
			this.side.log(`ERROR plugin ${h.name}: frame: ${(err as Error).message}`);
			return undefined;
		}
	}

	badge(plugin: string, page: string): number {
		const h = this.hooked.find((x) => x.name === plugin);
		try {
			const n = h?.hooks.badge?.(page);
			return Number.isInteger(n) && (n as number) > 0 ? (n as number) : 0;
		} catch {
			return 0;
		}
	}

	/** Why a persona may not lose a plugin's opt-in now, or undefined. */
	release(plugin: string, optIn: string, persona: string): string | undefined {
		const h = this.hooked.find((x) => x.name === plugin);
		try {
			const why = h?.hooks.release?.(optIn, persona);
			return typeof why === "string" ? why : undefined;
		} catch (err) {
			return `its check failed: ${(err as Error).message}`;
		}
	}

	holds(id: string): boolean {
		return this.each("holds", (h) => h.hooks.holds?.(id) === true).some(Boolean);
	}
}
