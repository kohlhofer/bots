// Composio (composio.dev) as a source of apps: the owner sets the project's API key once, picks an app from Composio's catalogue, signs in on
// Composio's page, and the plugin adds an MCP app to connections.json named `composio-<toolkit>` whose server is a Composio MCP server for
// that one toolkit, its tools that Composio tags read-only listed as reads. From there it is an app like any other: the Apps page gives it to
// bots, the gate asks first for every tool that is not a read, and taking it from every bot comes before removing it. docs/composio.md.
//
// The plugin has no tools of its own. It keeps its key with the house's app secrets (ServiceEnv.secret), what it made at Composio in
// ~/.config/bots/composio.json, and a copy of the key in each app's `secret` slot, which the broker sends as `x-api-key`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin, PluginReply, PluginRequest, ServiceEnv } from "../../src/plugin-api.ts";
import { client, ComposioError, DEFAULT_BASE, type Composio } from "./client.ts";

/** What bots.yaml's `composio:` block may say; every field is optional, and `composio: {}` turns the plugin on. */
export type ComposioConfig = { baseUrl: string; user?: string };

/**
 * What the plugin made at Composio for one connected account, and the app it added, keyed by app name. `bound`: the app's address names the
 * account (apps made before 2026-11-24 named the user, which is ambiguous once a second account of the app is connected).
 */
type Made = { slug: string; name: string; app: string; account: string; authConfig: string; server?: string; label?: string; bound?: boolean; at: string };
type Pending = { slug: string; name: string; authConfig: string; app: string; label?: string; at: string };
type State = { user: string; apps: Record<string, Made>; pending: Record<string, Pending> };

const PREFIX = "composio-";
const PENDING_MS = 30 * 60_000;
const LOGO_MAX = 96 * 1024;
const LOGO_TYPES = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

export function parseConfig(raw: unknown, ctx: { file: string }): ComposioConfig {
	const bad = (field: string, why: string) => new Error(`parsing ${ctx.file}: composio.${field} ${why}`);
	if (raw === true) return { baseUrl: DEFAULT_BASE };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`parsing ${ctx.file}: composio must be a block, such as composio: {}`);
	const r = raw as Record<string, unknown>;
	for (const k of Object.keys(r)) if (k !== "base_url" && k !== "user_id") throw bad(k, "is not a field (base_url, user_id)");
	let baseUrl = DEFAULT_BASE;
	if (r.base_url !== undefined) {
		if (typeof r.base_url !== "string") throw bad("base_url", "must be an address");
		let u: URL;
		try {
			u = new URL(r.base_url);
		} catch {
			throw bad("base_url", "is not an address");
		}
		const loop = u.hostname === "127.0.0.1" || u.hostname === "localhost";
		if (u.protocol !== "https:" && !(u.protocol === "http:" && loop)) throw bad("base_url", "must be https (or http on this computer, for a test)");
		if (u.username || u.password || u.search || u.hash) throw bad("base_url", "has no credentials, query or fragment");
		baseUrl = u.toString().replace(/\/+$/, "");
	}
	if (r.user_id !== undefined && (typeof r.user_id !== "string" || !/^[A-Za-z0-9_.@-]{1,64}$/.test(r.user_id))) throw bad("user_id", "is letters, digits and _ . @ -, at most 64");
	return { baseUrl, ...(typeof r.user_id === "string" ? { user: r.user_id } : {}) };
}

/**
 * Where Composio sends the browser after the sign-in: the Apps tab at the address the page was opened on (a Tailscale name, say), when the
 * page's own origin names the host the core checked; else this computer's loopback address.
 */
export function backTo(origin: unknown, host: string, port: number): string {
	try {
		const u = new URL(String(origin));
		if ((u.protocol === "https:" || u.protocol === "http:") && host && u.host === host && !u.username && !u.password) return `${u.origin}/#/settings/plugin/composio/catalogue`;
	} catch {}
	return `http://127.0.0.1:${port}/#/settings/plugin/composio/catalogue`;
}

/** The app name for a toolkit, or undefined when Composio's slug cannot make one (a connection name is at most 32 characters). */
export function appName(slug: string): string | undefined {
	const s = slug.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
	const name = PREFIX + s;
	return /^[a-z0-9][a-z0-9_-]*$/.test(s) && name.length <= 32 ? name : undefined;
}

/** The app's definition: an MCP server at Composio, the key sent as `x-api-key`, and the tools Composio tags read-only as reads. */
export function definition(name: string, url: string, reads: string[]): Record<string, unknown> {
	return { type: "mcp", url, description: `${name.replace(/[^\x20-\x7e]/g, "").slice(0, 60)} through Composio`, auth: { kind: "header", name: "x-api-key" }, reads };
}

export function start(env: ServiceEnv, opts: { stateFile?: string; fetcher?: typeof fetch } = {}) {
	// No block: added from Settings, Plugins, which writes none. Both fields are optional, so it runs on the defaults.
	const cfg = (env.config as ComposioConfig | undefined) ?? { baseUrl: DEFAULT_BASE };
	if (!env.apps || !env.secret) throw new Error("composio needs the apps seam (apps: true)");
	const apps = env.apps;
	const secret = env.secret;
	const file = opts.stateFile ?? path.join(os.homedir(), ".config", "bots", "composio.json");
	const fetcher = opts.fetcher ?? fetch;
	const api: Composio = client(() => secret.get(), cfg.baseUrl, fetcher);
	const logos = new Map<string, { type: string; data: string } | null>();
	const busy = new Set<string>();

	const read = (): State => {
		try {
			const s = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<State>;
			// The first release keyed apps by toolkit; they are keyed by app name now.
			const apps = Object.fromEntries(Object.values(s.apps && typeof s.apps === "object" ? s.apps : {}).filter((m) => m && typeof m.app === "string").map((m) => [m.app, m]));
			const pending = Object.fromEntries(Object.entries(s.pending && typeof s.pending === "object" ? s.pending : {}).map(([k, p]) => [k, { ...p, app: p.app ?? appName(p.slug) ?? "" }]));
			return { user: typeof s.user === "string" ? s.user : "", apps, pending };
		} catch {
			return { user: "", apps: {}, pending: {} };
		}
	};
	const write = (s: State) => {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, file);
	};
	/**
	 * Every change to the file is read, changed and written with no await between, so two tabs polling at once cannot write back a state read
	 * before the other's change (Node runs one of them at a time).
	 */
	const update = (change: (s: State) => void): State => {
		const s = read();
		change(s);
		write(s);
		return s;
	};
	/** Composio's user every account of this house is made under: bots.yaml's, else one made once and kept. */
	const userOf = (): string => {
		if (cfg.user) return cfg.user;
		const s = read();
		return s.user || update((n) => (n.user ||= `bots-${env.owner.id}-${env.ulid().slice(-8).toLowerCase()}`)).user;
	};

	const refuse = (status: number, error: string): PluginReply => ({ status, body: { error } });
	const failed = (err: unknown): PluginReply => {
		if (err instanceof ComposioError) return refuse(err.status === 401 || err.status === 403 ? 409 : 502, err.message);
		env.log(`WARN plugin composio: ${(err as Error).name}`);
		return refuse(500, "Something went wrong. Try again.");
	};

	/** Once the account is active: the toolkit's tools, a Composio MCP server for them, and the app. Undone at Composio when the app is refused. */
	async function finish(s: State, account: string): Promise<PluginReply> {
		const p = s.pending[account];
		if (!p) return refuse(404, "That sign-in is not one this page started, or it has finished.");
		const name = p.app;
		if (busy.has(name)) return { body: { state: "finishing" } };
		busy.add(name);
		let server: string | undefined;
		// Another account of the same app already has a server serving the toolkit's tools: this account gets its own address on it.
		const shared = Object.values(s.apps).find((m) => m.slug === p.slug && m.server && m.authConfig === p.authConfig)?.server;
		try {
			const tools = await api.tools(p.slug);
			if (!tools.length) return refuse(502, `Composio lists no tools for ${p.name}.`);
			server = shared ?? (await api.mcpServer(`bots-${p.slug}-${env.ulid().slice(-6).toLowerCase()}`, p.slug, p.authConfig, tools.map((t) => t.slug)));
			const url = await api.mcpUrl(server, account, userOf());
			const key = await secret.get();
			if (!key) return refuse(409, "The Composio API key is gone. Set it again, then connect.");
			const title = p.label ? `${p.name} (${p.label})` : p.name;
			const out = await apps.define(name, definition(title, url, tools.filter((t) => t.readOnly).map((t) => t.slug)), key);
			if (!out.ok && !apps.list().some((a) => a.name === name)) {
				if (!shared) await api.deleteMcpServer(server).catch(() => {});
				return refuse(out.status, out.error);
			}
			update((now) => {
				delete now.pending[account];
				now.apps[name] = { slug: p.slug, name: p.name, app: name, account, authConfig: p.authConfig, server, ...(p.label ? { label: p.label } : {}), bound: true, at: new Date(env.now()).toISOString() };
			});
			env.log(`INFO plugin composio: added ${name} (${tools.length} tools, ${tools.filter((t) => t.readOnly).length} read-only)`);
			return { body: { state: "ready", app: name, tools: tools.length, reads: tools.filter((t) => t.readOnly).length, ...(out.ok ? {} : { warning: out.error }) } };
		} catch (err) {
			if (server && !shared) await api.deleteMcpServer(server).catch(() => {});
			return failed(err);
		} finally {
			busy.delete(name);
		}
	}

	async function route(req: PluginRequest): Promise<PluginReply> {
		const s = read();
		const body = (req.body ?? {}) as Record<string, unknown>;
		try {
			if (req.method === "GET" && req.path === "status") {
				const have = new Set(apps.list().map((a) => a.name));
				const now = env.now();
				for (const [id, p] of Object.entries(s.pending)) if (now - Date.parse(p.at) > PENDING_MS) delete s.pending[id];
				return {
					body: {
						key: (await secret.get()) !== undefined,
						local: req.local,
						port: env.port,
						apps: Object.values(s.apps).map((m) => ({ slug: m.slug, name: m.name, app: m.app, ...(m.label ? { label: m.label } : {}), here: have.has(m.app) })),
						pending: Object.entries(s.pending).map(([account, p]) => ({ account, slug: p.slug, name: p.name, app: p.app })),
					},
				};
			}
			if (req.method === "POST" && req.path === "key") {
				const value = typeof body.value === "string" ? body.value : "";
				if (!value || value !== value.trim() || /[\0-\x1f\x7f]/.test(value) || value.length > 512) return refuse(400, "Paste the API key alone: no spaces or line breaks around it.");
				// Tried before it is kept: a key Composio refuses is not stored.
				await client(async () => value, cfg.baseUrl, fetcher).check();
				try {
					await secret.set(value);
				} catch (err) {
					return refuse(503, (err as Error).message);
				}
				const left: string[] = [];
				for (const a of apps.list()) {
					const out = await apps.setSecret(a.name, value);
					if (!out.ok) left.push(a.name);
				}
				return { body: { ok: true, ...(left.length ? { not_updated: left } : {}) } };
			}
			if (req.method === "GET" && req.path === "toolkits") {
				const page = await api.toolkits(String(req.query.search ?? "").slice(0, 80), req.query.cursor || undefined);
				return { body: { ...page, items: page.items.map((t) => ({ ...t, app: appName(t.slug) ?? null })) } };
			}
			if (req.method === "GET" && req.path === "logo") {
				const slug = String(req.query.slug ?? "");
				if (!/^[a-z0-9_-]{1,64}$/.test(slug)) return refuse(400, "bad slug");
				if (!logos.has(slug)) logos.set(slug, await logoOf(String(req.query.url ?? "")));
				const l = logos.get(slug);
				return l ? { body: l } : refuse(404, "no logo");
			}
			if (req.method === "POST" && req.path === "connect") {
				const slug = typeof body.toolkit === "string" ? body.toolkit : "";
				// The label is what the owner typed (work, or the account's email), kept as it is for the app's description; the app's name takes
				// its lowercase letters and digits, before an @, cut to fit the 32 characters of a name: sam.lee@example.com is composio-gmail-samlee.
				const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : undefined;
				const base = appName(slug);
				if (!base) return refuse(400, "That app's name is too long to be an app here.");
				if (label !== undefined && (label.length > 100 || /[\0-\x1f\x7f<>]/.test(label))) return refuse(400, "A label is one line of at most 100 characters, such as work or the account's email.");
				const part = label === undefined ? undefined : label.split("@")[0].toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, Math.max(0, 31 - base.length));
				if (part === "") return refuse(400, "A label needs a letter or digit before any @, such as work or the account's email.");
				const name = part ? `${base}-${part}` : base;
				const taken = new Set([...apps.list().map((a) => a.name), ...Object.values(s.pending).map((p) => p.app)]);
				const mine = Object.values(s.apps).filter((m) => m.slug === slug);
				if (taken.has(name)) return refuse(409, label ? `${name} is already an app here. Pick another label, such as work.` : `${base} is already connected. Give this account a short label, such as work, to add it as a second one.`);
				// An app from before addresses were bound to an account names the user, which would be ambiguous next to a second account.
				const loose = mine.find((m) => !m.bound);
				if (loose) return refuse(409, `${loose.app} was connected before each account got its own address. Remove it and connect it again first, then add the second account.`);
				const kit = await api.toolkit(slug);
				if (!kit.slug) return refuse(404, "Composio has no such app.");
				if (kit.noAuth) return refuse(400, `${kit.name} needs no sign-in, so there is nothing to connect.`);
				if (!kit.managed) return refuse(400, `Composio does not sign in to ${kit.name} for you: it needs an auth config of your own, made in Composio's dashboard first.`);
				const authConfig = await api.authConfig(slug);
				const link = await api.link(authConfig, userOf(), backTo(body.origin, req.host, env.port));
				update((now) => void (now.pending[link.account] = { slug, name: kit.name, authConfig, app: name, ...(label ? { label } : {}), at: new Date(env.now()).toISOString() }));
				return { body: { url: link.url, account: link.account } };
			}
			if (req.method === "GET" && req.path === "poll") {
				const account = String(req.query.account ?? "");
				if (!s.pending[account]) return refuse(404, "That sign-in is not one this page started, or it has finished.");
				const a = await api.account(account);
				if (a.status === "ACTIVE") return finish(s, account);
				if (a.status === "FAILED" || a.status === "EXPIRED" || a.status === "INACTIVE") {
					update((now) => void delete now.pending[account]);
					return { body: { state: "failed", why: a.status === "EXPIRED" ? "The sign-in link expired." : "The sign-in did not finish at Composio." } };
				}
				return { body: { state: "waiting" } };
			}
			if (req.method === "POST" && req.path === "forget") {
				// A sign-in the owner gave up on.
				const account = typeof body.account === "string" ? body.account : "";
				if (s.pending[account]) {
					update((now) => void delete now.pending[account]);
					await api.deleteAccount(account).catch(() => {});
				}
				return { body: { ok: true } };
			}
			if (req.method === "POST" && req.path === "remove") {
				const m = typeof body.app === "string" ? s.apps[body.app] : undefined;
				if (!m) return refuse(404, "That app is not one this plugin added.");
				if (apps.list().some((a) => a.name === m.app)) {
					const out = await apps.undefine(m.app, { release: body.release === true });
					if (!out.ok) return refuse(out.status, out.error);
				}
				const errors: string[] = [];
				// The server goes with the last account that uses it.
				const others = Object.values(s.apps).some((o) => o.app !== m.app && o.server === m.server);
				if (m.server && !others) await api.deleteMcpServer(m.server).catch((e) => errors.push((e as Error).message));
				await api.deleteAccount(m.account).catch((e) => errors.push((e as Error).message));
				update((now) => void delete now.apps[m.app]);
				return { body: { ok: true, ...(errors.length ? { warning: `Removed here, but Composio still has part of it; remove it in Composio's dashboard. ${errors[0]}` } : {}) } };
			}
			return refuse(404, "no such route");
		} catch (err) {
			return failed(err);
		}
	}

	/** A toolkit's logo for the page (its policy takes no outside image): fetched once from https, at most 96 KB, an image type, as base64. */
	async function logoOf(url: string): Promise<{ type: string; data: string } | null> {
		try {
			const u = new URL(url);
			if (u.protocol !== "https:") return null;
			const res = await fetcher(u, { redirect: "follow", signal: AbortSignal.timeout(10_000) });
			const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
			if (!res.ok || !LOGO_TYPES.test(type)) return null;
			const buf = Buffer.from(await res.arrayBuffer());
			return buf.length <= LOGO_MAX ? { type, data: buf.toString("base64") } : null;
		} catch {
			return null;
		}
	}

	// What changes the key, an account at Composio or the apps here (a poll adds the app once its sign-in is done): the owner's own device only.
	return { route, ownerDevice: ["POST key", "POST connect", "GET poll", "POST remove", "POST forget"] as const };
}

/** The plugin; a test gives its own state file and fetch. */
export function composioPlugin(opts: { stateFile?: string; fetcher?: typeof fetch } = {}): Plugin {
	return {
		name: "composio",
		api: 19,
		description: "Apps from Composio's catalogue: sign in once, then give each app to the bots that need it.",
		apps: true,
		config: { key: "composio", parse: (raw, ctx) => parseConfig(raw, ctx) },
		start: (env) => start(env, opts),
		ui: "ui",
		pages: [{ id: "catalogue", label: "Composio", module: "composio.js", styles: ["composio.css"], place: "apps" }],
	};
}

export default composioPlugin();
