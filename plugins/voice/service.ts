// Voice's service (docs/voice.md): GET /api/plugins/voice/status says whether voice can work and, if not, why, and the plugin's socket carries the page's
// microphone up and the replies down. The core checks the socket (Host, Origin, a single-use ticket: src/plugin-web.ts) before it is handed here; the
// page then says hello with its client id. The bridge and the desk (bridge.ts, desk.ts) live and die with this object.
import { keyOverPlainHttp, probeModel } from "../../src/plugin-util.ts";
import type { PluginReply, PluginService, PluginSocket, ServiceEnv } from "../../src/plugin-api.ts";
import { MAX_FRAME_BYTES, VoiceBridge, type BridgeDeps, type Client } from "./bridge.ts";
import { VoiceDesk } from "./desk.ts";
import { voiceKey, type VoiceSettings } from "./config.ts";
import { realtimeConnector } from "./upstream.ts";
import { speechPcm, type SpeechOpts } from "./speech.ts";

const HELLO_MS = 5_000;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

export type VoiceOpts = {
	env?: NodeJS.ProcessEnv;
	/** A test's own realtime session in place of the voice server's. */
	connect?: BridgeDeps["connect"];
	timing?: BridgeDeps["opts"];
	speech?: Pick<SpeechOpts, "fetch" | "timeoutMs">;
	/** Asks the voice server whether it lists the model; a test gives its own. */
	probe?: typeof probeModel;
	/** How long a socket may take to say hello. */
	helloMs?: number;
};

/** Why voice is not on, as the page is told: a code and one sentence. None names a host, a model id or a key. */
export type VoiceReason = "off" | "persona" | "key" | "plain-http" | "unreachable" | "refused" | "model";
export type VoiceStatus = { configured: false; reason: VoiceReason; said: string } | { configured: true; persona: { id: string; name: string }; busy: boolean; waiting: number };

const SAID: Record<VoiceReason, string> = {
	off: "Voice is off. Add a voice block to bots.yaml to turn it on; docs/voice.md says how.",
	persona: "The voice block names a persona this house does not have.",
	key: "The voice server's key file is missing or empty.",
	"plain-http": "The voice server's key would go over plain http to another computer.",
	unreachable: "The voice server does not answer. Is it running?",
	refused: "The voice server refused the key.",
	model: "The voice server does not list the voice model.",
};

/** The voice service that runs now, for the companion plugin (docs/companion.md): a companion device is one more client of the same bridge and desk,
 *  so there is one realtime session and one list of waiting answers whichever device the owner talks to. Undefined when voice is off. */
let running: VoiceService | undefined;
export function liveVoice(): VoiceService | undefined {
	return running;
}

/** What GET /api/plugins/voice/status answers in a house with no voice block. */
export const OFF: VoiceStatus = { configured: false, reason: "off", said: SAID.off };

/** A display name that is safe in the model's instructions: letters, digits, spaces and a few marks; else the id. */
export function speakableName(name: string, id: string): string {
	const t = name.replace(/\s+/g, " ").trim();
	return /^[\p{L}\p{N} .'’-]{1,40}$/u.test(t) ? t : id;
}

/** The service the voice plugin's start() returns: a house with no voice block gets OFF from its route and no sidebar entry. */
export function offService(): PluginService {
	return { nav: () => false, route: (req) => (req.path === "status" && req.method === "GET" ? { body: OFF } : { status: req.path === "status" ? 405 : 404, body: { error: "not found" } }) };
}

export class VoiceService implements PluginService {
	readonly desk: VoiceDesk;
	readonly bridge: VoiceBridge;
	readonly socket: NonNullable<PluginService["socket"]>;
	private voice: VoiceSettings;
	private env: NodeJS.ProcessEnv;
	private host: ServiceEnv;
	private opts: VoiceOpts;

	constructor(host: ServiceEnv, voice: VoiceSettings, opts: VoiceOpts = {}) {
		this.host = host;
		this.opts = opts;
		this.voice = voice;
		this.env = opts.env ?? process.env;
		// The voice key is this plugin's to guard; the bots token the core guards on every frame, and holdsToken covers what goes to the voice server.
		const secrets = () => [voiceKey(voice, this.env)].filter((s): s is string => !!s);
		this.desk = new VoiceDesk({
			owner: host.owner.id,
			message: (box, id) => host.message(box, id),
			messages: (box) => host.messages(box),
			persona: voice.persona,
			subscribe: (fn) => host.subscribe(fn),
			ask: (p, asked, o) => host.relay(p, asked, o),
			name: (id) => speakableName(host.name(id), id),
			speak: (text) => speechPcm(voice, text, { env: this.env, secrets: secrets(), holds: (t) => host.holdsToken(t), ...opts.speech }),
			now: () => host.now(),
			log: (l) => host.log(l),
		});
		this.desk.start();
		const self = this;
		this.bridge = new VoiceBridge({
			desk: this.desk,
			get name() {
				return speakableName(host.name(voice.persona), voice.persona);
			},
			nameOf: (id) => speakableName(host.name(id), id),
			connect: opts.connect ?? ((events) => realtimeConnector(voice, self.env)(events)),
			secrets,
			now: () => host.now(),
			log: (l) => host.log(l),
			...(opts.timing ? { opts: opts.timing } : {}),
		});
		this.socket = { maxPayload: MAX_FRAME_BYTES, accept: (s) => this.accept(s) };
		running = this;
	}

	nav(): boolean {
		return true;
	}

	async route(req: { method: string; path: string; query: Readonly<Record<string, string>> }): Promise<PluginReply> {
		if (req.path !== "status") return { status: 404, body: { error: "not found" } };
		if (req.method !== "GET") return { status: 405, body: { error: "GET only" } };
		return { body: await this.status(req.query.check === "1") };
	}

	/** Whether voice can work, and if not why: the persona exists, the key file is there, the key would not go over plain http and, with `check`, the server answers and lists the model. */
	async status(check: boolean): Promise<VoiceStatus> {
		const v = this.voice;
		const no = (reason: VoiceReason): VoiceStatus => ({ configured: false, reason, said: SAID[reason] });
		if (this.host.personaProblem(v.persona)) return no("persona");
		if (v.keyFile && !voiceKey(v, this.env)) return no("key");
		if (keyOverPlainHttp(v)) return no("plain-http");
		const found = check ? await (this.opts.probe ?? probeModel)(v, this.env) : undefined;
		if (found && !found.ok) return no(found.kind === "key" ? "key" : found.kind === "refused" ? "refused" : found.kind === "unlisted" ? "model" : "unreachable");
		const name = speakableName(this.host.name(v.persona), v.persona);
		return { configured: true, persona: { id: v.persona, name }, busy: this.bridge.busy(), waiting: this.desk.waiting().length };
	}

	/** A socket the core checked: the page says hello with its client id within HELLO_MS, then the bridge has it. */
	private accept(s: PluginSocket): void {
		let link: ReturnType<VoiceBridge["attach"]> | undefined;
		const client: Client = { json: (m) => s.json(m), binary: (b) => s.binary(b), close: (code, reason) => s.close(code, reason) };
		const hello = setTimeout(() => s.close(1008, "hello"), this.opts.helloMs ?? HELLO_MS);
		hello.unref?.();
		s.onBinary((b) => link?.binary(b));
		s.onJson((msg) => {
			if (link) return link.json(msg);
			const m = msg as { type?: unknown; client?: unknown };
			if (m?.type !== "hello" || typeof m.client !== "string" || !CLIENT_ID.test(m.client)) return;
			clearTimeout(hello);
			link = this.bridge.attach(client, m.client);
		});
		s.onClose(() => {
			clearTimeout(hello);
			link?.closed();
		});
	}

	/** The model's session and the desk; the core closes the sockets. */
	close(): void {
		if (running === this) running = undefined;
		this.bridge.shutdown();
		this.desk.stop();
	}
}
