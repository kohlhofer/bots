// Surfaces and the relay: the owner's answer on a surface a persona showed him, and a request spoken to a voice model or passed on by an
// agent (plugins/voice, plugins/mcp-server), each one message from bots to the persona. Neither is the owner's words: an answer is
// written from bots, kind ui-action, and the run it wakes has the origin {from: "bots", via: "surface"} (src/surface.ts); a request is
// kind voice (src/voice-ask.ts). Neither raises a run's trust (docs/surfaces.md, docs/threat-model.md).
import { AGENT_NAME, PERSONA, TOKEN, ulid, type House, type Meta, type UiMeta, type VoiceMeta } from "./house.ts";
import { cleanAgentAsked, cleanAsked, RELAY_KIND, voiceBody } from "./voice-ask.ts";
import { actionBody, actionId, actionRecord, answered, checkValues, findMessage, isUiAction, openSurfaces, readSurface, shownBy, surfaceView, unfinishedAnswers, valuesFromUi, writeSurface, SURFACE_ID, type SurfaceFile, type Values } from "./surface.ts";
import { pluginMessage } from "./plugin.ts";
import type { PluginEnv, PluginPersonaState, ServiceEnv } from "./plugin-api.ts";
import type { BotsEvent } from "./events.ts";

/** A message id a plugin may bring (RelayOpts.id). */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export type SurfaceHostEnv = {
	house: House;
	log: (line: string) => void;
	now: () => number;
	emit: (type: string, persona: string | null, run: string | null, data: unknown) => void;
	/** Writes a message into an inbox, tells the pages and kicks (Runtime.deliver). */
	deliver: (meta: Meta, body: string) => void;
	closing: () => boolean;
	/** Cuts every connection's saved secrets from a text the owner or a voice model typed. */
	redact: (text: string) => string;
	/** Why a persona's persona.md does not load, or undefined. */
	loadError: (id: string) => string | undefined;
	personaIds: () => Iterable<string>;
	name: (id: string) => string;
	/** What a plugin's tools get of the house (src/plugin.ts pluginEnv). */
	pluginEnv: () => PluginEnv;
	port: number;
	subscribe: (fn: (e: BotsEvent) => void) => () => void;
	/** Every persona with its face as the page draws it. */
	faces: () => Promise<PluginPersonaState[]>;
};

export class SurfaceHost {
	private env: SurfaceHostEnv;

	constructor(env: SurfaceHostEnv) {
		this.env = env;
	}

	/** An answer written to the persona before a crash left its surface open: finish the file from the message, so the page and the cap agree with the persona. */
	repair(): void {
		for (const { file, ui, at } of unfinishedAnswers(this.env.house)) {
			this.finishAnswer(file, ui, valuesFromUi(file, ui), at);
			this.env.log(`SWEEP surface finished from its answer ${file.persona}/${file.id}`);
		}
	}

	/** One surface of a persona as the page gets it, or why not. The path is built from the persona id and the surface id, both checked first. */
	surfaceGet(persona: unknown, id: string): { status: number; body: Record<string, unknown> } {
		const bad = this.surfaceArgs(persona, id);
		if (bad) return bad;
		const file = this.surfaceFile(persona as string, id);
		return file ? { status: 200, body: { ...surfaceView(this.env.house, file, this.env.now()) } } : { status: 404, body: { error: `no surface ${id}` } };
	}

	/** Every surface still waiting for the owner, newest first: the home page's list, read from the files. */
	surfacesOpen(): Record<string, unknown>[] {
		return openSurfaces(this.env.house, this.env.personaIds(), this.env.now()).map((v) => ({ id: v.id, persona: v.persona, kind: v.kind, title: v.title, created: v.created, expires: v.expires, message: readSurface(this.env.house, v.persona, v.id)?.message, origin: v.origin }));
	}

	private surfaceArgs(persona: unknown, id: string): { status: number; body: Record<string, unknown> } | undefined {
		if (!SURFACE_ID.test(id)) return { status: 400, body: { error: "bad surface id" } };
		if (typeof persona !== "string" || !PERSONA.test(persona)) return { status: 400, body: { error: "bad persona id" } };
		return undefined;
	}

	/** The surface file of a persona, only when the message that shows it is the one the file names: nothing else is a surface of the owner's. */
	private surfaceFile(persona: string, id: string): SurfaceFile | undefined {
		const file = readSurface(this.env.house, persona, id);
		return file && shownBy(this.env.house, file) ? file : undefined;
	}

	/**
	 * The owner pressed or submitted a surface: one answer, once. Synchronous from the read to the second write, so two presses are told apart
	 * by the file and not by luck. The answer is a message from bots to the persona, kind ui-action; it is not his words and grants nothing,
	 * and the sweep wakes the persona at his priority (limits.ts ownerActed). `body` is {persona, rev, component, values}; nothing else is read.
	 */
	answerSurface(id: string, body: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const bad = this.surfaceArgs(body.persona, id);
		if (bad) return bad;
		const persona = body.persona as string;
		const file = this.surfaceFile(persona, id);
		if (!file) return { status: 404, body: { error: `no surface ${id}` } };
		const now = this.env.now();
		const view = () => ({ ...surfaceView(this.env.house, file, now) });
		const mid = actionId(id);
		// A crash between the message and the file update: the message is there and the file still open. Finish the file from the message, never from this request.
		const earlier = findMessage(this.env.house, persona, mid);
		if (file.state === "open" && earlier && isUiAction(earlier)) {
			this.finishAnswer(file, earlier.meta.ui!, valuesFromUi(file, earlier.meta.ui!), earlier.meta.created);
			return { status: 409, body: { error: "answered", surface: { ...surfaceView(this.env.house, readSurface(this.env.house, persona, id)!, now) } } };
		}
		const state = surfaceView(this.env.house, file, now).state;
		if (state === "answered") return { status: 409, body: { error: "answered", surface: view() } };
		if (state === "gone") return { status: 410, body: { error: "gone", surface: view() } };
		if (state === "expired") return { status: 410, body: { error: "expired", surface: view() } };
		if (state === "closed") return { status: 409, body: { error: "closed", surface: view() } };
		if (body.rev !== file.rev) return { status: 409, body: { error: "stale", surface: view() } };
		const checked = checkValues(file, body.component, body.values);
		if ("error" in checked) return { status: 400, body: checked };
		// A saved secret in a typed value is replaced before anything is written, and the label says so.
		const masked: string[] = [];
		const merged: Values = { ...checked.merged };
		for (const [key, v] of Object.entries(merged)) {
			if (typeof v !== "string" || !v) continue;
			let s = v;
			s = this.env.redact(s);
			if (s !== v) {
				merged[key] = s;
				masked.push(key);
			}
		}
		const at = new Date(now).toISOString();
		const ui = actionRecord(file, checked.component, merged, masked, at);
		const meta = { id: mid, from: "bots", to: persona, thread: file.thread, hop: 0, created: at, kind: "ui-action", ui };
		this.env.deliver(meta, `${actionBody(ui, this.env.house.owner)}\n`);
		this.finishAnswer(file, ui, merged, at);
		this.env.log(`EVENT surface-answered ${persona} ${id}`);
		return { status: 200, body: { ok: true, message: mid, surface: { ...surfaceView(this.env.house, readSurface(this.env.house, persona, id)!, now) } } };
	}

	/**
	 * A request the owner spoke, passed on by the voice model: one message from bots to the persona, kind voice (an agent's: relay). Like an answer on a surface it is
	 * never his words and grants nothing, and the sweep wakes the persona at his priority. `thread` continues an earlier request's thread; none starts a new one.
	 * `session` names the voice session, and `tainted` and `browsed` say that a reply the session spoke earlier came from a run that read outside text or browsed.
	 * A saved secret in the request is replaced before anything is written. `id` is one the plugin kept before it asked, so a request it sends again after a crash
	 * is written once.
	 */
	voiceAsk(persona: string, asked: string, opts: { session: string; thread?: string; tainted?: boolean; browsed?: boolean; agent?: string; channel?: boolean; id?: string }): { ok: true; id: string; thread: string } | { ok: false; error: string } {
		if (this.env.closing()) return { ok: false, error: "bots is shutting down" };
		if (!this.env.house.isPersona(persona)) return { ok: false, error: `${persona} is not a persona of this house` };
		const loadError = this.env.loadError(persona);
		if (loadError !== undefined) return { ok: false, error: `${persona} has an error in persona.md: ${loadError}` };
		if (!TOKEN.test(opts.session) || (opts.thread !== undefined && !TOKEN.test(opts.thread))) return { ok: false, error: "bad session or thread id" };
		if (opts.agent !== undefined && !AGENT_NAME.test(opts.agent)) return { ok: false, error: "bad agent name" };
		if (opts.channel && opts.agent === undefined) return { ok: false, error: "a channel needs a name (agent)" };
		if (opts.id !== undefined && !ULID.test(opts.id)) return { ok: false, error: "bad request id" };
		const before = opts.id === undefined ? undefined : findMessage(this.env.house, persona, opts.id);
		if (before) return { ok: true, id: before.meta.id, thread: before.meta.thread };
		let text = opts.agent ? cleanAgentAsked(asked) : cleanAsked(asked);
		text = this.env.redact(text);
		if (!text) return { ok: false, error: "the request is empty" };
		const id = opts.id ?? ulid(this.env.now());
		const at = new Date(this.env.now()).toISOString();
		const voice: VoiceMeta = { session: opts.session, asked: text, ...(opts.tainted || opts.browsed ? { tainted: true as const } : {}), ...(opts.browsed ? { browsed: true as const } : {}), ...(opts.agent ? { agent: opts.agent, ...(opts.channel ? { channel: true as const } : {}) } : {}) };
		const thread = opts.thread ?? id;
		this.env.deliver({ id, from: "bots", to: persona, thread, hop: 0, created: at, kind: opts.agent ? RELAY_KIND : "voice", voice }, voiceBody(text, this.env.house.owner, opts.agent, opts.channel === true));
		this.env.log(opts.channel ? `EVENT channel-asked ${persona} ${id} through ${opts.agent}` : opts.agent ? `EVENT agent-asked ${persona} ${id} by ${opts.agent}` : `EVENT voice-asked ${persona} ${id}`);
		return { ok: true, id, thread };
	}

	/** What a plugin's service gets of the house (src/plugin-api.ts ServiceEnv): its tools' env, its parsed config, events, reads and the one write, a relayed request. */
	serviceEnv(config: unknown): Omit<ServiceEnv, "holdsToken"> {
		return {
			...this.env.pluginEnv(),
			config,
			port: this.env.port,
			subscribe: (fn: Parameters<ServiceEnv["subscribe"]>[0]) => this.env.subscribe((e) => fn({ type: e.type, persona: e.persona, run: e.run, data: e.data })),
			message: (box: string, id: string) => {
				if (box !== this.env.house.owner.id && !this.env.house.isPersona(box)) return undefined;
				const m = findMessage(this.env.house, box, id);
				return m ? pluginMessage(m) : undefined;
			},
			messages: (box: string) => (box === this.env.house.owner.id || this.env.house.isPersona(box) ? this.env.house.scan(box).messages.map(pluginMessage) : []),
			name: (id: string) => this.env.name(id),
			personaProblem: (id: string) => (!this.env.house.isPersona(id) ? ("missing" as const) : this.env.loadError(id) !== undefined ? ("broken" as const) : undefined),
			personas: () => this.env.faces(),
			relay: (persona: string, request: string, o: Parameters<ServiceEnv["relay"]>[2]) => this.voiceAsk(persona, request, o),
		};
	}

	/** Writes the surface as answered and tells the pages. */
	finishAnswer(file: SurfaceFile, ui: UiMeta, values: Values, at: string): void {
		const done = answered(file, ui, values, at);
		writeSurface(this.env.house, done);
		this.env.emit("surface.changed", file.persona, null, { id: file.id, rev: done.rev, state: "answered" });
	}
}
