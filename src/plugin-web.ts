// The web side of plugins (docs/plugins.md, Pages and Services): each loaded plugin's service started once the runtime is attached, its JSON
// routes at /api/plugins/<plugin>/<path> behind the bearer token, its files at /ui/plugins/<plugin>/<file>, and its socket. The socket never carries
// the bearer token (a browser's WebSocket sends no header, and a URL is logged): the page trades the token for a single-use ticket that lives 30
// seconds and sends it as a subprotocol. The upgrade is checked like a state-changing request, because a WebSocket is not bound by the same-origin
// rule: the Host is one the house allows, the Origin is this page's own (loopback, or https at an allowed host), the path is exactly the plugin's
// socket, and anything else is destroyed. A plugin gets a socket that is already checked; it writes no check of its own.
import { randomBytes } from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { Asset } from "./ui-files.ts";
import { checkActionArgs, checkPluginView, isBad, MAX_REPLY } from "./block.ts";
import type { Active } from "./plugin.ts";
import type { PluginAccess, PluginPage, PluginReply, PluginService, PluginSocket, ServiceEnv } from "./plugin-api.ts";
import { escapeControls, sha256 } from "./text.ts";

export const TICKET_MS = 30_000;
const MAX_TICKETS = 8;
const PING_MS = 25_000;
/** The largest frame a plugin may ask for. */
export const MAX_PAYLOAD = 1024 * 1024;
const DEFAULT_PAYLOAD = 64 * 1024;
const PROTOCOL = "bots-plugin";

export type PluginWebOpts = { ticketMs?: number; pingMs?: number };

/** What the sidebar is told about each page: shown at #/p/<plugin>/<id>, loaded from /ui/plugins/<plugin>/<module>. */
export type PageView = { plugin: string; id: string; label: string; /** A declarative page's view (API 9); a page has this or a module. */ query?: string; module?: string; styles: string[]; /** Where the page shows: the sidebar, a Settings tab (with the plugin's apps, or its own), or a section of Home or the chat. */ place: "sidebar" | "apps" | "home" | "chat" | "settings" | "navigation"; /** Its short address, #/<alias>. */ alias?: string; /** The sidebar's icon. */ icon?: string; /** What waits for the owner there (HouseHooks.badge). */ badge?: number };

/** Someone a plugin let in, as Settings, Devices lists them. */
export type AccessView = { plugin: string; id: string; name: string; kind: string; added: string; last_used: string | null; by?: string | null; stays: boolean };

const RULE = /^(GET|POST) [A-Za-z0-9*._-]+(\/[A-Za-z0-9*._-]+)*$/;

/** Why a service's `ownerDevice` cannot be read, or undefined. */
export function ownerRuleProblem(rules: unknown): string | undefined {
	if (rules === undefined || rules === true) return undefined;
	if (!Array.isArray(rules)) return "ownerDevice must be true or a list";
	const bad = rules.find((x) => typeof x !== "string" || !RULE.test(x));
	return bad === undefined ? undefined : `ownerDevice: ${JSON.stringify(bad)?.slice(0, 80)} is not such as "POST clients"`;
}

/**
 * Whether a request is one the service keeps for the owner's own device (PluginService.ownerDevice). The path is read as a plugin might read it, with
 * its escapes decoded and empty parts left out, so another spelling of a route is the same route; one that cannot be decoded is kept.
 */
export function ownerOnly(service: Pick<PluginService, "ownerDevice"> | undefined, method: string, path: string): boolean {
	const rules = service?.ownerDevice;
	if (!rules) return false;
	if (rules === true) return method === "POST";
	let parts: string[];
	try {
		parts = decodeURIComponent(path).split("/").filter(Boolean);
	} catch {
		return true;
	}
	return rules.some((r) => {
		const [m, p] = r.split(" ");
		const want = p.split("/");
		return m === method && want.length === parts.length && want.every((w, i) => w === "*" || w === parts[i]);
	});
}

type Running = { active: Active; service?: PluginService; tickets: Map<string, number>; wss?: WebSocketServer };

export class PluginWeb {
	private running = new Map<string, Running>();
	private files = new Map<string, Asset>();
	private sockets = new Set<WebSocket>();
	private beats = new Map<WebSocket, () => void>();
	private timer?: NodeJS.Timeout;
	private opts: PluginWebOpts;
	private now: () => number;
	private log: (line: string) => void;
	private port: number;
	private hostAllowed: (host: string | undefined) => boolean;
	private holdsToken: (text: string) => boolean;

	private problem: (name: string, text: string) => void;

	constructor(o: { port: number; hostAllowed: (host: string | undefined) => boolean; holdsToken: (text: string) => boolean; now: () => number; log: (line: string) => void; /** A service that did not start: its plugin's report says so. */ problem?: (name: string, text: string) => void; opts?: PluginWebOpts }) {
		this.problem = o.problem ?? (() => {});
		this.port = o.port;
		this.hostAllowed = o.hostAllowed;
		this.holdsToken = o.holdsToken;
		this.now = o.now;
		this.log = o.log;
		this.opts = o.opts ?? {};
	}

	/** Starts each plugin's service, in order, and lists its files. A start that throws is logged and leaves that plugin with files and no service. */
	start(active: readonly Active[], envOf: (config: unknown, a: Active) => ServiceEnv): void {
		for (const a of active) {
			for (const [url, f] of a.files) this.files.set(url, f);
			const run: Running = { active: a, tickets: new Map() };
			this.running.set(a.name, run);
			if (!a.plugin.start) continue;
			try {
				const service = a.plugin.start(envOf(a.config, a)) ?? undefined;
				// A guard that cannot be read guards nothing, so the service does not run.
				const bad = ownerRuleProblem(service?.ownerDevice);
				if (bad) {
					service?.close?.();
					throw new Error(bad);
				}
				run.service = service;
			} catch (err) {
				this.log(`ERROR plugin ${a.name}: start failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
				this.problem(a.name, `its service did not start: ${String((err as Error)?.message ?? err).split("\n")[0].slice(0, 200)}`);
				continue;
			}
			const sock = run.service?.socket;
			if (sock) {
				const max = Math.min(MAX_PAYLOAD, Math.max(1, Math.floor(sock.maxPayload ?? DEFAULT_PAYLOAD)));
				run.wss = new WebSocketServer({ noServer: true, maxPayload: max, perMessageDeflate: false, handleProtocols: (set) => (set.has(PROTOCOL) ? PROTOCOL : false) });
			}
		}
		if ([...this.running.values()].some((r) => r.wss)) {
			this.timer = setInterval(() => this.ping(), this.opts.pingMs ?? PING_MS);
			this.timer.unref();
		}
	}

	/** A plugin's file by its exact URL; never a path built from the request. */
	/** Every file the plugins' pages are served from, for the page's build (`uiBuild`). */
	assets(): Asset[] {
		return [...this.files.values()];
	}

	asset(route: string): Asset | undefined {
		return this.files.get(route);
	}

	/** The pages the sidebar shows now: each plugin's, when its service's nav() is not false. */
	pages(badge: (plugin: string, page: string) => number = () => 0): PageView[] {
		const out: PageView[] = [];
		for (const { active, service } of this.running.values()) {
			let shown = true;
			try {
				shown = service?.nav ? service.nav() !== false : true;
			} catch {
				shown = false;
			}
			if (shown)
				for (const p of active.pages as PluginPage[]) {
					const n = badge(active.name, p.id);
					out.push({ plugin: active.name, id: p.id, label: p.label, ...(p.query ? { query: p.query } : { module: p.module }), styles: [...(p.styles ?? [])], place: p.place ?? "sidebar", ...(p.alias ? { alias: p.alias } : {}), ...(p.icon ? { icon: p.icon } : {}), ...(n > 0 ? { badge: n } : {}) });
				}
		}
		return out;
	}

	/**
	 * /plugins/<plugin>/<path>, which no bearer token guards (PluginService.open): the caller has checked the Host and the Origin and read the body.
	 * False when the URL is not one or the plugin has no such route, so the caller answers 404.
	 */
	async open(req: http.IncomingMessage, res: http.ServerResponse, route: string, body: unknown): Promise<boolean> {
		const m = /^\/plugins\/([a-z][a-z0-9-]{0,31})\/(.*)$/.exec(route);
		const service = m ? this.running.get(m[1])?.service : undefined;
		if (!m || !service?.open) return false;
		try {
			await service.open(req, res, { path: m[2], ...(body !== undefined ? { body } : {}) });
		} catch (err) {
			this.log(`ERROR plugin ${m[1]}: open route ${m[2]} failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
				res.end(JSON.stringify({ error: `${m[1]} could not answer` }));
			} else if (!res.writableEnded) res.end();
		}
		return true;
	}

	/**
	 * /api/plugins/<plugin>/... after the bearer token: the socket's ticket, or the plugin's own route. Undefined when the URL is not a plugin's,
	 * so the caller answers 404. `readBody` is called by the caller only for a POST.
	 */
	async route(method: string, route: string, query: URLSearchParams, readBody: () => Promise<unknown>, local = false, host = "", device?: string): Promise<{ status: number; body: unknown } | undefined> {
		const m = /^\/api\/plugins\/([a-z][a-z0-9-]{0,31})\/(.+)$/.exec(route);
		if (!m) return undefined;
		const run = this.running.get(m[1]);
		if (!run) return { status: 404, body: { error: `no plugin ${m[1]}` } };
		if (!local && ownerOnly(run.service, method, m[2]))
			return { status: 403, body: { error: `This is done from the computer bots runs on, or from your own devices through Tailscale Serve. Open http://127.0.0.1:${this.port}/#/settings there.` } };
		if (m[2] === "socket/ticket") {
			if (method !== "POST") return { status: 405, body: { error: "POST only" } };
			if (!run.wss) return { status: 404, body: { error: `${m[1]} has no socket` } };
			const t = this.ticket(run);
			return t ? { status: 200, body: t } : { status: 429, body: { error: "too many tickets waiting; try again in a moment" } };
		}
		if (method !== "GET" && method !== "POST") return { status: 405, body: { error: "GET or POST" } };
		const service = run.service;
		const q: Record<string, string> = {};
		for (const [k, v] of query) q[k] ??= v;
		// A declarative page's view and its buttons' actions (API 9): the core's routes, ahead of the plugin's own.
		const va = /^(views|actions)\/([a-z][a-z0-9_-]{0,39})$/.exec(m[2]);
		if (va && (va[1] === "views" ? service?.views : service?.actions)) return this.viewOrAction(m[1], service!, va[1] as "views" | "actions", va[2], method, q, readBody, local, host);
		if (!service?.route) return { status: 404, body: { error: "not found" } };
		let reply: PluginReply;
		try {
			reply = await service.route({ method, path: m[2], query: q, local, host, ...(device ? { device } : {}), ...(method === "POST" ? { body: await readBody() } : {}) });
		} catch (err) {
			if ((err as { status?: number }).status) throw err;
			this.log(`ERROR plugin ${m[1]}: route ${m[2]} failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
			return { status: 500, body: { error: `${m[1]} could not answer` } };
		}
		const status = Number.isInteger(reply?.status) && reply.status! >= 200 && reply.status! < 600 ? reply.status! : 200;
		return this.out(m[1], m[2], status, reply?.body ?? null);
	}

	/** A reply that is JSON and holds no piece of the bearer token, or a 500 that says it was held back. */
	private out(name: string, what: string, status: number, body: unknown): { status: number; body: unknown } {
		let text: string;
		try {
			text = JSON.stringify(body) ?? "null";
		} catch {
			return { status: 500, body: { error: `${name} answered with something that is not JSON` } };
		}
		if (this.holdsToken(text)) {
			this.log(`WARN plugin ${name}: a reply to ${what} held the bots token and was not sent`);
			return { status: 500, body: { error: `${name}'s reply was held back` } };
		}
		return { status, body };
	}

	/**
	 * GET views/<name>?persona=&path= answers {view}: the plugin's view, checked against the plugin catalog (a refused one is a 500 that names
	 * where and why, for the page to show). POST actions/<name> with {args, text, persona, path} answers the action's {ok, notice} or {ok: false, error}.
	 */
	private async viewOrAction(name: string, service: PluginService, kind: "views" | "actions", key: string, method: string, q: Record<string, string>, readBody: () => Promise<unknown>, local: boolean, host: string): Promise<{ status: number; body: unknown }> {
		const fn = (kind === "views" ? service.views : service.actions)?.[key];
		if (typeof fn !== "function" || !Object.hasOwn(kind === "views" ? service.views! : service.actions!, key)) return { status: 404, body: { error: `${name} has no ${kind === "views" ? "view" : "action"} ${key}` } };
		if (kind === "views" && method !== "GET") return { status: 405, body: { error: "GET only" } };
		if (kind === "actions" && method !== "POST") return { status: 405, body: { error: "POST only" } };
		const body = kind === "actions" ? ((await readBody()) as Record<string, unknown> | undefined) ?? {} : {};
		const where = (src: Record<string, unknown>) => {
			const persona = typeof src.persona === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(src.persona) ? src.persona : null;
			const raw = Array.isArray(src.path) ? src.path : typeof src.path === "string" && src.path ? src.path.split("/") : [];
			const path = Object.freeze(raw.slice(0, 16).map((x) => String(x).slice(0, 200)));
			return { persona, path, local, host };
		};
		try {
			if (kind === "views") {
				const view = checkPluginView(await (fn as NonNullable<PluginService["views"]>[string])(Object.freeze(where(q))));
				if (isBad(view)) {
					this.log(`WARN plugin ${name}: view ${key} was refused: ${view.path}: ${view.message}`);
					return { status: 500, body: { error: `${name}'s view ${key} could not be shown: ${view.path}: ${view.message}` } };
				}
				return this.out(name, `view ${key}`, 200, { view });
			}
			const given = checkActionArgs(body.args);
			if (isBad(given)) return { status: 400, body: { error: `the action's arguments: ${given.path}: ${given.message}` } };
			// What the owner typed into a Reply (API 19): text, handed over as it is.
			const typed = body.text;
			if (typed !== undefined && (typeof typed !== "string" || [...typed].length > MAX_REPLY)) return { status: 400, body: { error: `the text must be a string of at most ${MAX_REPLY} characters` } };
			const reply = await (fn as NonNullable<PluginService["actions"]>[string])(Object.freeze({ ...where(body), args: Object.freeze({ ...given }), ...(typed === undefined ? {} : { text: typed }) }));
			const ok = reply && typeof reply === "object" && reply.ok === true;
			const text = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 300) : "");
			const shown = ok ? { ok: true, ...(text((reply as { notice?: unknown }).notice) ? { notice: text((reply as { notice?: unknown }).notice) } : {}) } : { ok: false, error: text((reply as { error?: unknown })?.error) || `${name} could not do that` };
			return this.out(name, `action ${key}`, 200, shown);
		} catch (err) {
			this.log(`ERROR plugin ${name}: ${kind === "views" ? "view" : "action"} ${key} failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
			return { status: 500, body: { error: `${name} could not answer` } };
		}
	}

	/** Who the plugins let in (PluginService.access), oldest first. A row a plugin gives in another shape is left out and logged. */
	access(): AccessView[] {
		const out: AccessView[] = [];
		for (const [plugin, { service }] of this.running) {
			if (!service?.access) continue;
			try {
				for (const a of service.access.list() as readonly PluginAccess[]) {
					if (typeof a?.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(a.id) || typeof a.name !== "string" || typeof a.added !== "string") {
						this.log(`WARN plugin ${plugin}: someone it let in could not be listed`);
						continue;
					}
					out.push({ plugin, id: a.id, name: escapeControls(a.name).slice(0, 80), kind: escapeControls(String(a.kind ?? "")).slice(0, 30), added: a.added, last_used: typeof a.last_used === "string" ? a.last_used : null, ...(a.by === null || typeof a.by === "string" ? { by: a.by } : {}), stays: a.stays === true });
				}
			} catch (err) {
				this.log(`ERROR plugin ${plugin}: who it let in could not be read: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
			}
		}
		return out.sort((a, b) => a.added.localeCompare(b.added));
	}

	/** Shuts out one a plugin let in. False when there is none of that id, or the plugin could not. */
	revokeAccess(plugin: string, id: string): boolean {
		try {
			return this.running.get(plugin)?.service?.access?.revoke(id) === true;
		} catch (err) {
			this.log(`ERROR plugin ${plugin}: ${id} could not be shut out: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
			return false;
		}
	}

	private shut(which: (a: AccessView) => boolean): { revoked: number; left: string[] } {
		const left: string[] = [];
		let revoked = 0;
		for (const a of this.access().filter(which)) if (this.revokeAccess(a.plugin, a.id)) revoked++;
		else left.push(a.name);
		return { revoked, left };
	}

	/** A device was removed: those it let in go too. `"all"` (Sign out everywhere): everyone but those that stay. `left` names those a plugin could not shut out. */
	deviceGone(device: string | "all"): { revoked: number; left: string[] } {
		return this.shut((a) => (device === "all" ? !a.stays : a.by === device));
	}

	/** At a start: what a plugin that was off then missed. Those let in by a device that is gone, or before the last Sign out everywhere, are shut out. */
	reconcile(now: { ids: ReadonlySet<string>; out?: string } | undefined): void {
		if (!now) return;
		const out = now.out ? Date.parse(now.out) : Number.NaN;
		const { revoked } = this.shut((a) => (typeof a.by === "string" && !now.ids.has(a.by)) || (!a.stays && Date.parse(a.added) < out));
		if (revoked) this.log(`INFO devices: ${revoked} let in by a removed device, or before everything was signed out, shut out`);
	}

	private ticket(run: Running): { ticket: string; expires_in: number } | undefined {
		const now = this.now();
		for (const [k, at] of run.tickets) if (at <= now) run.tickets.delete(k);
		if (run.tickets.size >= MAX_TICKETS) return undefined;
		const ticket = randomBytes(24).toString("base64url");
		const ms = this.opts.ticketMs ?? TICKET_MS;
		run.tickets.set(sha256(ticket), now + ms);
		return { ticket, expires_in: ms / 1000 };
	}

	private spend(run: Running, ticket: string): boolean {
		const key = sha256(ticket);
		const until = run.tickets.get(key);
		run.tickets.delete(key);
		return until !== undefined && until > this.now();
	}

	/** Whether the Origin of an upgrade is this page's own: the loopback origins when the Host is a loopback one, and https at the Host when the Host is an allowed one. */
	private originOk(req: http.IncomingMessage): boolean {
		const origin = req.headers.origin;
		const host = req.headers.host;
		if (!origin || !host) return false;
		const loopback = host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
		if (loopback) return origin === `http://${host}`;
		return this.hostAllowed(host) && origin === `https://${host}`;
	}

	/** The server's upgrade event. Anything but a good request for a plugin's socket is destroyed. */
	upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
		const refuse = (status: string) => {
			try {
				socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
			} catch {}
			socket.destroy();
		};
		let p = "";
		try {
			p = new URL(req.url ?? "/", "http://x").pathname;
		} catch {}
		const m = /^\/api\/plugins\/([a-z][a-z0-9-]{0,31})\/socket$/.exec(p);
		const run = m ? this.running.get(m[1]) : undefined;
		if (!run?.wss || req.method !== "GET") return void socket.destroy();
		if (!this.hostAllowed(req.headers.host)) return refuse("403 Forbidden");
		if (!this.originOk(req)) return refuse("403 Forbidden");
		const offered = String(req.headers["sec-websocket-protocol"] ?? "")
			.split(",")
			.map((x) => x.trim());
		const ticket = offered.find((x) => x.startsWith("ticket."))?.slice(7) ?? "";
		if (!offered.includes(PROTOCOL) || !ticket || !this.spend(run, ticket)) return refuse("401 Unauthorized");
		run.wss.handleUpgrade(req, socket, head, (ws) => this.accept(run, ws));
	}

	private accept(run: Running, ws: WebSocket): void {
		this.sockets.add(ws);
		let alive = true;
		const on = { json: [] as ((m: unknown) => void)[], binary: [] as ((b: Uint8Array) => void)[], close: [] as (() => void)[] };
		const s: PluginSocket = {
			json: (m) => {
				if (ws.readyState !== ws.OPEN) return;
				const text = JSON.stringify(m);
				if (this.holdsToken(text)) return this.log(`WARN plugin ${run.active.name}: a frame to the page held the bots token and was not sent`);
				ws.send(text);
			},
			binary: (b) => void (ws.readyState === ws.OPEN && ws.send(b, { binary: true })),
			close: (code, reason) => {
				try {
					ws.close(code, reason);
				} catch {}
			},
			onJson: (fn) => void on.json.push(fn),
			onBinary: (fn) => void on.binary.push(fn),
			onClose: (fn) => void on.close.push(fn),
		};
		const each = <T>(fns: ((x: T) => void)[], x: T) => {
			for (const fn of fns) {
				try {
					fn(x);
				} catch (err) {
					this.log(`ERROR plugin ${run.active.name}: socket handler failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
				}
			}
		};
		ws.on("pong", () => (alive = true));
		this.beats.set(ws, () => {
			if (!alive) return ws.terminate();
			alive = false;
			try {
				ws.ping();
			} catch {}
		});
		ws.on("message", (data, isBinary) => {
			const raw = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
			if (isBinary) return each(on.binary, new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
			let msg: unknown;
			try {
				msg = JSON.parse(raw.toString("utf8"));
			} catch {
				return;
			}
			each(on.json, msg);
		});
		ws.on("close", () => {
			this.sockets.delete(ws);
			this.beats.delete(ws);
			each(on.close, undefined);
		});
		ws.on("error", () => ws.terminate());
		try {
			run.service!.socket!.accept(s);
		} catch (err) {
			this.log(`ERROR plugin ${run.active.name}: socket accept failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
			ws.terminate();
		}
	}

	private ping(): void {
		for (const beat of this.beats.values()) beat();
	}

	/** The service of a running plugin, for a test. */
	service(name: string): PluginService | undefined {
		return this.running.get(name)?.service;
	}

	/** Closes every socket (a server's closeAllConnections does not reach upgraded ones) and each service. */
	close(): void {
		clearInterval(this.timer);
		for (const { active, service, wss } of this.running.values()) {
			try {
				service?.close?.();
			} catch (err) {
				this.log(`ERROR plugin ${active.name}: close failed: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
			}
			wss?.close();
		}
		for (const ws of this.sockets) ws.terminate();
		this.sockets.clear();
		this.running.clear();
	}
}

/** Whether any piece of 16 characters of the secret is in the text: the secret split or cut short still counts. */
export function holdsPiece(text: string, secret: string): boolean {
	if (secret.length < 16) return secret.length >= 8 && text.includes(secret);
	for (let i = 0; i + 16 <= secret.length; i++) if (text.includes(secret.slice(i, i + 16))) return true;
	return false;
}

