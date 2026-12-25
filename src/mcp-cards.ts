// The MCP card's executor: the owner's answer to a card that holds one gated MCP or connection call, the call itself (run once,
// in the background, after the answer is on disk), and the sweep that finishes what a crash or a restart left. Files are the truth
// (src/approval.ts); what this process holds in memory is only which calls it is carrying out now and the outcomes it has not
// filed yet.
import fs from "node:fs";
import { cardJson, cardNotice, finishCard, readCard, readDetails, readPendingCards, writeCard, type McpCard } from "./approval.ts";
import { approvedBefore } from "./approved-before.ts";
import type { Broker } from "./broker.ts";
import type { CardKind } from "./cards.ts";
import { recordDecision } from "./decisions.ts";
import { viaOutcome } from "./gate.ts";
import { addGrant, grantProblem, learnNames, type Grant } from "./grants.ts";
import { TOKEN, type House, type Meta } from "./house.ts";
import { entriesGive, type Mcp } from "./mcp.ts";
import { cap } from "./owner.ts";
import type { Persona } from "./persona.ts";
import type { Declared } from "./plugin.ts";
import { localIso } from "./records.ts";
import { escapeControls, isObj, truncateBytes } from "./text.ts";
import { defHash } from "./tools/connections.ts";

export type McpCardsEnv = {
	house: House;
	now(): number;
	log(line: string): void;
	mcp: Mcp;
	broker: Broker;
	persona(id: string): Persona | undefined;
	name(id: string): string;
	notice(text: string, id?: string, about?: string): void;
	emit(type: string, persona: string | null, run: string | null, data: unknown): void;
	kick(): void;
	/** Writes a message from bots into an inbox, tells the pages and kicks (Runtime.deliver). */
	deliver(meta: Meta, body: string): void;
	/** The runtime is closing: a call that ends now is left started, for the next process to report. */
	closing(): boolean;
	/** Why no call is carried out for now (a restart under way), or undefined. */
	held(): string | undefined;
	/** What a loaded plugin declares for a tool name (src/plugin.ts), for a plugin card; absent: no plugin card can run. */
	pluginTool?(name: string): Declared | undefined;
};

export class McpCards {
	/** Approved cards being checked or run. An approved call has no other guard against a second run in this process. */
	readonly inFlight = new Set<string>();
	/** Cards whose call has run in this process but whose answer is not filed and told yet (settle): the true outcome, until it is. */
	private outcomes = new Map<string, { card: McpCard; outcome: "done" | "failed" | "interrupted"; text: string; filed: boolean; told: boolean }>();
	private runs = new Set<Promise<void>>();
	/** Aborted at close: a call still running stops, and is left started. */
	readonly abort = new AbortController();
	/** The first reconcile after start is done: from then on a card with started_at is one this process is running. */
	private reconciled = false;

	private env: McpCardsEnv;

	constructor(env: McpCardsEnv) {
		this.env = env;
	}

	/** The kind as the Approvals list and the runtime's answer see it. */
	kind(): CardKind<McpCard> {
		const env = this.env;
		return {
			kind: "mcp",
			id: /^mcp_[0-9A-Z]{26}$/,
			logs: "all",
			pending: () => readPendingCards(env.house),
			json: (c) => {
				const before = approvedBefore(env.house, c);
				return { ...cardJson(c, env.name, env.house.owner.id), ...(before ? { approved_before: before } : {}) };
			},
			who: (c) => ({ persona: c.persona, run: c.run }),
			notice: (c) => ({ text: cardNotice(c, env.name, env.house.owner.id), id: `card-${c.id}` }),
			answer: (id, decision, body) => this.answer(id, decision, body),
		};
	}

	/** A call is being checked, run or filed: a restart now would cut it off. */
	busy(): boolean {
		return this.runs.size > 0 || this.inFlight.size > 0;
	}

	/** Stops the calls still running and waits for them: each is left started, so the next process reports it. */
	async close(): Promise<void> {
		this.abort.abort();
		await Promise.all(this.runs);
	}

	/**
	 * Why a card can no longer run, or undefined: the persona lost the tool (a bots.mcp or bots.connections change), or for a
	 * connection card the operation is gone or was edited since the card was made (its hash covers the definition and base URL).
	 */
	stale(c: McpCard): string | undefined {
		if (c.via === "plugin") {
			const d = this.env.pluginTool?.(c.tool);
			if (!d || d.plugin !== c.server || !d.ask) return `${c.server}/${c.tool} is not loaded now`;
			const held = this.env.persona(c.persona)?.tools ?? [];
			return held.includes(c.tool) || (d.member !== undefined && held.includes(d.member)) ? undefined : `${c.persona} no longer has ${c.tool}`;
		}
		if (c.via === "connection") {
			if (!this.env.persona(c.persona)?.connections[c.server]?.includes(c.tool)) return `${c.persona} no longer has ${c.server}/${c.tool}`;
			const def = this.env.broker.config.connections.get(c.server);
			const op = def?.type === "api" ? def.operations[c.tool] : undefined;
			if (def?.type !== "api" || !op) return `${c.server}/${c.tool} is not defined now`;
			return defHash(def, op) === c.def_hash ? undefined : `the definition of ${c.server}/${c.tool} changed since this card was made`;
		}
		return entriesGive(this.env.persona(c.persona)?.mcp ?? [], c.server, c.tool) ? undefined : `${c.persona} no longer has ${c.server}/${c.tool}`;
	}

	/** Tells the persona how its card ended: a `mcp-result` from bots, in the thread of whoever asked. */
	private tell(c: McpCard, outcome: "done" | "failed" | "refused" | "stale" | "interrupted", text: string): void {
		const id = `mcp-result-${c.id}`;
		if (!fs.existsSync(this.env.house.personaDir(c.persona)) || this.env.house.exists(c.persona, id)) return;
		const thread = c.origin.thread && TOKEN.test(c.origin.thread) ? c.origin.thread : id;
		const args = truncateBytes(JSON.stringify(c.args), 4096);
		const origin = { from: c.origin.from, thread: c.origin.thread, quote: c.origin.quote, card: c.id, tool: `${c.server}/${c.tool}`, outcome , ...viaOutcome(c.origin) };
		this.env.deliver({ id, from: "bots", to: c.persona, thread, hop: c.origin.hop, created: new Date(this.env.now()).toISOString(), kind: "mcp-result", origin }, truncateBytes(`${c.server}/${c.tool} with ${args}:\n\n${text}`, 16 * 1024));
	}

	/** The owner hears when a call he approved did not plainly succeed; a success stays quiet. */
	private failed(c: McpCard, outcome: "failed" | "interrupted" | "stale", why: string): void {
		const what = outcome === "failed" ? "failed" : outcome === "interrupted" ? "may or may not have run" : "did not run";
		this.env.notice(`${this.env.name(c.persona)}'s approved call to ${c.server}/${c.tool} ${what}: ${truncateBytes(escapeControls(why), 500)}`, `card-end-${c.id}`, c.persona);
	}

	/** The card went stale before it ran: the persona hears why, nothing runs. */
	private staleCard(c: McpCard, why: string): { status: number; body: unknown } {
		recordDecision(this.env.house, { ...this.line(c), kind: "answered", outcome: "stale", by: "bots", reason: why }, this.env.now());
		finishCard(this.env.house, c, "stale", why, this.env.now());
		this.tell(c, "stale", why);
		this.failed(c, "stale", why);
		this.env.emit("approval.removed", c.persona, c.run, { id: c.id });
		return { status: 409, body: { error: `this card is out of date: ${why}` } };
	}

	/** The fields of a decision line about an MCP card. */
	private line(c: McpCard) {
		return { source: "card" as const, persona: c.persona, run: c.run, op: `${c.server}/${c.tool}`, card: c.id, args: c.args };
	}

	/** The owner's answer to an MCP card: `once` (with the hash it was shown) runs exactly that call in the background. */
	async answer(id: string, decision: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
		const found = readCard(this.env.house, id);
		if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
		const c = found.card;
		if (this.inFlight.has(id) || c.approved_at) return { status: 409, body: { error: "this call is already approved" } };
		if (decision === "reject") {
			const message = typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()) : undefined;
			recordDecision(this.env.house, { ...this.line(c), kind: "answered", outcome: "rejected", by: this.env.house.owner.id, reason: message ?? "" }, this.env.now());
			finishCard(this.env.house, c, "rejected", message, this.env.now());
			this.tell(c, "refused", message ? `${cap(this.env.house.owner.name)}'s reason: ${message}` : "No reason was given.");
			this.env.emit("approval.removed", c.persona, c.run, { id });
			return { status: 200, body: { ok: true } };
		}
		if (this.env.held()) return { status: 409, body: { error: this.env.held() } };
		if (typeof body.hash !== "string") return { status: 400, body: { error: "approving a card needs its hash" } };
		if (body.hash !== c.hash) return { status: 409, body: { error: "this is not the card you saw; reload the page and look again" } };
		if (c.unknown && body.unknown !== true) return { status: 400, body: { error: `what this call runs could not be read (${c.unknown}); approve it only as an explicit unknown` } };
		// "Always allow": the arguments to pin are checked before anything is approved, so a bad list approves nothing.
		const always = isObj(body.always) ? body.always : undefined;
		if (body.always !== undefined && !always) return { status: 400, body: { error: "always must be an object with keys" } };
		if (always && c.unknown) return { status: 400, body: { error: "a call whose workflow could not be read cannot be allowed always" } };
		if (always && c.via === "plugin") return { status: 400, body: { error: "a plugin's call is approved one at a time; it cannot be allowed always" } };
		const grantRefused = always ? grantProblem(this.env.house, c, always.keys, always.deny) : undefined;
		if (grantRefused) return { status: 400, body: { error: grantRefused } };
		// Held from here: the re-check below waits on the server, and a second answer or the sweep must not get past it.
		this.inFlight.add(id);
		let written = false;
		try {
			const gone = this.stale(c);
			if (gone) return this.staleCard(c, gone);
			const target = c.via === "plugin" ? this.env.pluginTool?.(c.tool)?.ask?.target : undefined;
			if (target) {
				const now = await Promise.resolve(target(c.args)).catch(() => "");
				if (!now || now !== c.target) return this.staleCard(c, c.target ? `what ${c.server}/${c.tool} would act on is not what it was when this card was made` : `what ${c.server}/${c.tool} would act on was not known when this card was made`);
			}
			if (c.details) {
				await this.env.mcp.ensure([c.server]);
				const { details } = await readDetails(this.env.mcp, c.server, c.tool, c.args);
				if (!details) return { status: 409, body: { error: "the workflow cannot be read now, so it cannot be shown to be unchanged; try again" } };
				if (details.updatedAt !== c.details.updatedAt || details.version !== c.details.version) return this.staleCard(c, `the workflow changed since this card was made (${c.details.version} at ${c.details.updatedAt} to ${details.version} at ${details.updatedAt})`);
			}
			// The restart began while the re-check waited: the call is not carried out, the card stays as it was.
			if (this.env.held()) return { status: 409, body: { error: this.env.held() } };
			// The decision line goes first: the approval is what lets the call run, and the broker's audit line comes only after its answer.
			recordDecision(this.env.house, { ...this.line(c), kind: "answered", outcome: "approved", by: this.env.house.owner.id, reason: always ? "and allowed from now on" : "" }, this.env.now());
			c.approved_at = localIso(this.env.now());
			writeCard(this.env.house, c);
			written = true;
		} finally {
			// Only a written answer keeps the id: a write that threw leaves the card as it is on disk, to answer again.
			if (!written) this.inFlight.delete(id);
		}
		// The grant is written once the approval is: a failure to write it leaves this one approved call, and says so.
		let grant: Grant | undefined;
		if (always)
			try {
				grant = addGrant(this.env.house, c, always.keys as string[], this.env.now(), always.deny as Record<string, unknown[]> | undefined);
				recordDecision(this.env.house, { ...this.line(c), kind: "grant-added", source: "grant", grant: grant.id, by: this.env.house.owner.id, reason: Object.keys(grant.pinned).length ? `with ${Object.keys(grant.pinned).join(", ")} pinned` : "with nothing pinned" }, this.env.now());
				this.env.log(`EVENT grant-added ${grant.id} ${c.persona} ${c.server}/${c.tool} pinned ${Object.keys(grant.pinned).join(",") || "-"}`);
				this.env.emit("grant.changed", c.persona, null, { id: grant.id });
			} catch (err) {
				this.env.log(`ERROR writing the grant for card ${c.id}: ${(err as Error).message}`);
			}
		else
			try {
				learnNames(this.env.house, c);
			} catch (err) {
				this.env.log(`ERROR writing the argument names of a grant from card ${c.id}: ${(err as Error).message}`);
			}
		this.run(c);
		return { status: 202, body: { ok: true, running: true, ...(always ? { grant: grant?.id ?? null } : {}) } };
	}

	/**
	 * Makes an approved card's call, once: `started_at` is written first, so a crash after it reports the outcome unknown
	 * instead of running it again. The caller holds the card in cardsInFlight.
	 */
	private run(c: McpCard): void {
		const run = (async () => {
			try {
				c.started_at = localIso(this.env.now());
				writeCard(this.env.house, c);
				// A connection card goes through the broker, as a card: the same audit line with the card's id.
				const r =
					c.via === "connection"
						? await this.env.broker.callApi(c.server, c.tool, c.args, { persona: c.persona, run: c.run, via: "card", card: c.id, signal: this.abort.signal })
						: c.via === "plugin"
							? await this.runPlugin(c)
							: (await this.env.mcp.ensure([c.server]), await this.env.mcp.callDirect(c.server, c.tool, c.args, this.abort.signal, { persona: c.persona, run: c.run, card: c.id, via: "card" }));
				// Stopping: left started, so the next process says the outcome is unknown.
				if (this.env.closing()) return;
				// A call that never reported back may have run: the persona is told to check first.
				const outcome = r.unknown ? "interrupted" : r.isError ? "failed" : "done";
				// Held in memory first: if the answer cannot be filed or told, the sweep retries it with the true outcome.
				this.outcomes.set(c.id, { card: c, outcome, text: r.text, filed: false, told: false });
				this.settle(c.id);
			} catch (err) {
				this.env.log(`ERROR running card ${c.id}: ${(err as Error).message}`);
			} finally {
				this.inFlight.delete(c.id);
			}
		})();
		this.runs.add(run);
		void run.finally(() => this.runs.delete(run));
	}

	/** A plugin card's call, through the tool's own ask (stale() saw it loaded a moment ago). Logged as every plugin call is. */
	private async runPlugin(c: McpCard): Promise<{ text: string; isError?: boolean; unknown?: boolean }> {
		const ask = this.env.pluginTool?.(c.tool)?.ask;
		if (!ask) return { text: `${c.server}/${c.tool} is not loaded now`, isError: true };
		this.env.log(`EVENT plugin ${c.server}/${c.tool} ${c.persona} ${c.run || "-"} write card ${c.id}`);
		return ask.run(c.args, this.abort.signal);
	}

	/**
	 * Files and tells the outcome this process holds for a card whose call has run, each step once: a step that throws
	 * stays undone and the sweep calls this again. The call itself is never made again.
	 */
	private settle(id: string): void {
		const o = this.outcomes.get(id);
		if (!o) return;
		const c = o.card;
		try {
			if (!o.filed) {
				finishCard(this.env.house, c, o.outcome === "interrupted" ? "interrupted" : "approved", o.outcome === "interrupted" ? "the call did not report back" : o.outcome === "failed" ? "the call failed" : undefined, this.env.now());
				o.filed = true;
			}
			if (!o.told) {
				this.tell(c, o.outcome, o.text);
				if (o.outcome !== "done") this.failed(c, o.outcome, o.text);
				o.told = true;
			}
			this.env.emit("approval.removed", c.persona, c.run, { id: c.id });
			this.env.log(`EVENT mcp-card-done ${c.id} ${o.outcome === "done" ? "ok" : o.outcome}`);
			this.outcomes.delete(id);
		} catch (err) {
			this.env.log(`ERROR finishing card ${c.id}: ${(err as Error).message}; trying again on the next sweep`);
		}
	}

	/**
	 * The persona was deleted: its cards still waiting on the owner end as stale, so one made again under its id is not handed a call the
	 * owner was asked about for another. An approved card already running is left to finish; its result is told to nobody.
	 */
	forget(persona: string, why: string): number {
		let n = 0;
		for (const c of readPendingCards(this.env.house)) {
			if (c.persona !== persona || c.approved_at || this.inFlight.has(c.id) || this.outcomes.has(c.id)) continue;
			recordDecision(this.env.house, { ...this.line(c), kind: "answered", outcome: "stale", by: "bots", reason: why }, this.env.now());
			finishCard(this.env.house, c, "stale", why, this.env.now());
			this.env.emit("approval.removed", c.persona, c.run, { id: c.id });
			n++;
		}
		return n;
	}

	/** Cards with an answer that this process is not working on: an approved one left unstarted runs, one left mid-call is reported. */
	reconcile(): void {
		if (!this.env.closing()) for (const id of [...this.outcomes.keys()]) this.settle(id);
		for (const c of readPendingCards(this.env.house)) {
			if (!c.approved_at || this.inFlight.has(c.id) || this.outcomes.has(c.id)) continue;
			if (c.started_at) {
				// Only the first pass can see a call the last process left: later ones hold every running call in flight.
				if (this.reconciled) continue;
				finishCard(this.env.house, c, "interrupted", "the runtime stopped during the call", this.env.now());
				this.tell(c, "interrupted", "The runtime stopped during this call; it is unknown whether it ran.");
				this.failed(c, "interrupted", "The runtime stopped during this call; it is unknown whether it ran.");
				this.env.emit("approval.removed", c.persona, c.run, { id: c.id });
			} else if (this.stale(c)) this.staleCard(c, this.stale(c)!);
			else if (this.env.held()) continue;
			else {
				this.inFlight.add(c.id);
				this.run(c);
			}
		}
		this.reconciled = true;
	}
}
