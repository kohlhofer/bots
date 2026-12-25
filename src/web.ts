// The JSON and SSE API and the web page, on node:http: every route of the retired Rust daemon. Every route checks the Host header;
// every route except GET /, GET /api/status, GET /oauth/callback, GET /favicon.ico, GET /api/prove (this computer only) and the page's own files (GET /ui/css/*.css, GET /ui/app/*.{js,css})
// needs the bearer token from ~/.config/bots/token, or a device's own (src/devices.ts). GET /api/settings and POST /api/settings/model/check serve the Settings page. A connection's secret is
// written only by the routes under /api/connections/:name/secrets (src/web-connections.ts), and a set only from the owner's own device.
// The owner answers a surface (a question with buttons or a form a persona made, src/surface.ts) through GET /api/surfaces and
// POST /api/surfaces/:id/action, which only ever writes an untrusted message from bots to the persona that made it.
// Here: the server, the Host and token checks, the page's files, the plugins' open routes and the owner's smaller routes. The rest are
// modules this dispatches to by prefix once those checks pass: src/web-connections.ts (Apps), src/web-personas.ts (personas and Setup),
// src/web-messages.ts (messages, feed, surfaces) and src/settings-write.ts (Settings). src/web-http.ts is what they share.
import { copyOf } from "./release.ts";
import { NONCE, proofOf } from "./prove.ts";
import { UpdateCheck } from "./update-check.ts";
import { decisionText, runDecisions } from "./decisions.ts";
import { undoNote } from "./notes.ts";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { addSubscription, ApprovalPush, checkSubscription, pushAll, readSubscriptions, removeSubscription, removeSubscriptionsOf, vapid, type Subscription } from "./push.ts";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rotateToken, tokenPath, type Config } from "./config.ts";
import { Devices } from "./devices.ts";
import { deviceRoutes } from "./web-devices.ts";
import { MAX_UPLOAD, storeUpload, TYPES, workFile } from "./attachments.ts";
import { openConfined, PERSONA, TOKEN } from "./house.ts";
import { localDate, localIso, readDay, readRecord } from "./records.ts";
import type { Runtime } from "./runtime.ts";
import { SESSION_KEEP_DAYS } from "./session-prune.ts";
import { aboutJson, saveAbout } from "./about.ts";
import { sseWrite } from "./sse.ts";
import { settingsWrites, type SettingsHooks } from "./settings-write.ts";
import { holdsPiece, PluginWeb, type PageView, type PluginWebOpts } from "./plugin-web.ts";
import { pluginProblem, pluginSecretName } from "./plugin.ts";
import { findAsset, newRelist, sendFile, uiAssets, uiBuild } from "./ui-files.ts";
import { connectionRoutes, type McpDeps } from "./web-connections.ts";
import { personaRoutes } from "./web-personas.ts";
import { MESSAGE_PREFIXES, messageRoutes } from "./web-messages.ts";
import { bearerOf, bodyOf, ctEq, error, fromOwnerDevice, fromThisMac, hostAllowed, json, jsonOf, pageTokens, readJson, readRaw, type Res } from "./web-http.ts";

export { callbackFor, callbackUrls, fromOwnerDevice, fromThisMac, hostAllowed } from "./web-http.ts";
export { setupJson } from "./web-personas.ts";
export { readAll } from "./web-messages.ts";

export type Web = { server: http.Server; attach(rt: Runtime): void; close(): Promise<void> };

const UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));
const UI = path.join(UI_DIR, "index.html");
// What the page may load and do: its own scripts (never inline), styles from its own files and the style attributes it sets (the
// avatar colour and a few sizes), pictures and video from its own origin or a blob: it made from a fetched file, requests to its own
// API, and nothing else: no frame, no form post, no <base>. A message's text only ever reaches it as text nodes; this holds if that fails.
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** What the page installs and shows as an app on a phone's home screen, and the worker that shows its pushes (src/push.ts): served without the token, as the page itself is. */
const APP_FILES: Record<string, { file: string; type: string; headers?: Record<string, string> }> = {
	"/sw.js": { file: "sw.js", type: "text/javascript; charset=utf-8", headers: { "service-worker-allowed": "/", "cache-control": "no-cache" } },
	"/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json" },
	"/icon-192.png": { file: "icon-192.png", type: "image/png" },
	"/icon-512.png": { file: "icon-512.png", type: "image/png" },
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const iso = (ms: number | undefined) => (ms === undefined ? null : localIso(ms));

/** The badges of the plugins that list what waits on Home: a plugin without a section there keeps its own number, and is not in the count. */
const homeBadges = (pages: readonly PageView[]) => pages.filter((p) => p.badge && p.place === "sidebar" && pages.some((q) => q.plugin === p.plugin && q.place === "home")).reduce((n, p) => n + p.badge!, 0);

export function status(rt: Runtime, pages: readonly PageView[] = []) {
	const worker = (key: string) => rt.workerInfo(key) ?? rt.buildInfo(key);
	const pending = [...rt.queue.pending].map(([persona, p]) => ({ persona, priority: p.priority, triggers: p.triggers, since: iso(p.since), ...worker(persona) }));
	const running = [
		...[...rt.active].map(([persona, a]) => ({ run: a.run.runId, persona, session_id: null, slot: true, ...worker(persona) })),
		...[...rt.builds].map(([persona, j]) => ({ run: j.id, persona, session_id: null, slot: true, ...worker(persona) })),
	];
	return {
		version: "pi",
		runtime: "pi",
		sha: rt.sha,
		house: rt.house.root,
		model: rt.model === true ? "ok" : rt.model === undefined ? "checking" : "unreachable",
		model_error: typeof rt.model === "string" ? rt.model : null,
		// Only whether: this route needs no token, so nothing of the model's host, id or key is here (GET /api/model has them).
		model_configured: rt.modelConfigured,
		running,
		pending,
		approvals: rt.approvalCount(),
		// What waits on the owner in all, as Home's count says it: the cards, the open questions and what plugins with a section on Home hold (a blocked task).
		needs_you: rt.approvalCount() + rt.surfacesOpen().length + homeBadges(pages),
	};
}

/** The largest body a plugin's open route takes (PluginService.open): an MCP request of 16,000 characters, escaped, with room to spare. */
const OPEN_BODY_MAX = 256 * 1024;
/** Bodies of open routes read at once, before any plugin has checked who sends them. */
const OPEN_READS_MAX = 8;
/** How long a sign-in code of `bots open` works. */
export const SIGNIN_MS = 120_000;

export type ListenOpts = SettingsHooks & { /** Tests: the push service and how often the approval count is read (src/push.ts). */ push?: { fetch?: typeof fetch; everyMs?: number }; plugins?: PluginWebOpts; /** Tests: MCP discovery and client registration without the network (src/mcp-discover.ts). */ mcp?: McpDeps; /** Tests: GitHub without the network, for a persona import (src/persona-share.ts). */ share?: { fetch?: typeof fetch } };

/** Binds the port first, so a second process (or the Rust daemon) fails fast; routes answer 503 until attached. */
export async function listen(config: Config, token: string, opts: ListenOpts = {}): Promise<Web> {
	let rt: Runtime | undefined;
	// The plugins' services, routes, files and sockets (src/plugin-web.ts): started when the runtime is attached.
	let plugins: PluginWeb | undefined;
	// What /ui/ may serve: listed now, and a folder is listed again (at most once a second) when an asset-shaped URL misses, so a file
	// a later deploy adds is served without a restart; an edit to a file shows on reload.
	const assets = uiAssets(UI_DIR);
	const relist = newRelist();
	// The page's build, read once the plugins' files are known: the files this process serves the page from. A file a deploy adds
	// to a running process (the relist above) does not change it; a restart does.
	let build: string | undefined;
	const pageBuild = () => (build ??= uiBuild([UI, ...[...assets.values()].map((a) => a.file), ...(plugins?.assets() ?? []).map((a) => a.file)]));
	const pushEnv = { ...process.env, HOME: opts.home ?? process.env.HOME };
	let approvalPush: ApprovalPush | undefined;
	// This computer's token (~/.config/bots/token) lets in the CLI, Bots.app and a browser `bots open` signed in; any other browser has one of its
	// own (src/devices.ts). Sign out everywhere replaces the first, in the file and here, so nothing below keeps a copy of it.
	let main = token;
	const home = opts.home ?? process.env.HOME ?? "/";
	const devices = new Devices(home, { warn: (l) => (rt ? rt.log(l) : console.error(l)) });
	const tokens = pageTokens(() => main);
	/** A device was removed, or every browser signed out: its notifications go, and the page's event stream it holds open ends now. */
	const dropped = (d: string | "all") => {
		removeSubscriptionsOf(d, pushEnv);
		for (const [s, by] of streams) if (d === "all" || by === d) s.end();
	};
	const deviceApi = deviceRoutes({ config, devices, main: () => main, rotate: () => (main = rotateToken(tokenPath(home))), dropped, access: { list: () => plugins?.access() ?? [], revoke: (p, id) => plugins?.revokeAccess(p, id) ?? false, gone: (d) => plugins?.deviceGone(d) ?? { revoked: 0, left: [] } } });
	let weekly: UpdateCheck | undefined;
	const settings = settingsWrites({ config, hooks: opts, tokens, weekly: () => weekly });
	const connections = connectionRoutes({ config, tokens, deps: opts.mcp });
	const pageList = () => plugins?.pages((plugin, page) => rt!.houses.badge(plugin, page)) ?? [];
	const personas = personaRoutes({ tokens, pages: pageList, relist: connections.relist, fetch: opts.share?.fetch });
	const messages = messageRoutes({ tokens });
	/** Which module answers under which prefixes: each says whether the route was one of its own. */
	const modules: { prefixes: readonly string[]; handle: (r: Runtime, req: http.IncomingMessage, res: Res, method: string, route: string, url: URL) => Promise<boolean> }[] = [
		{ prefixes: ["/api/connections"], handle: connections.handle },
		{ prefixes: ["/api/personas"], handle: personas.handle },
		{ prefixes: MESSAGE_PREFIXES, handle: messages.handle },
	];
	/** The open event streams, each with the device whose token asked for it ("" for this computer's token). */
	const streams = new Map<Res, string>();
	let openReads = 0;
	const server = http.createServer((req, res) => {
		void handle(req, res).catch((err) => {
			// The detail (an fs error names an absolute path) goes to the log, not to whoever asked.
			rt?.log(`WARN web: ${req.method} ${(req.url ?? "").split("?")[0].slice(0, 120)} failed: ${String((err as Error).message ?? err).slice(0, 300)}`);
			if (!res.headersSent) error(res, 500, "something went wrong on the bots side; the log says what");
			else res.end();
		});
	});

	/** The one-time codes of `bots open`, each with when it stops working. */
	const codes = new Map<string, number>();

	/**
	 * POST /api/signin {code}: a token, for a code that has not been used or expired. A code of `bots open` (/api/signin/code) answers this
	 * computer's token, to this computer's own browser only. A link from Settings, Devices answers a new token made for the browser that asks,
	 * on any address the house allows: the link is meant for another device, and it is the secret.
	 */
	async function signIn(req: http.IncomingMessage, res: Res): Promise<void> {
		const headers = { "cache-control": "no-store" };
		const got = await jsonOf(req, { max: 1024, ms: 10_000 });
		if (!got.ok) return json(res, 400, { error: 'The body must be {"code": "..."}.' }, headers);
		const code = (got.value as { code?: unknown } | null)?.code;
		const gone = "This sign-in link was used already or is too old. Make a new one: bots open on the computer bots runs on, or Add a device in Settings.";
		if (typeof code === "string" && devices.waiting(code)) {
			const made = devices.trade(code);
			if (!made) return json(res, 410, { error: gone }, headers);
			rt?.log(`INFO devices: ${made.device.id} was let in`);
			return json(res, 200, { token: made.token, device: made.device.id }, headers);
		}
		// A code of `bots open` shown to another device is not spent, and says where it works; anything else is a link that is gone.
		const known = typeof code === "string" && codes.has(code);
		if (!fromThisMac(config, req)) return json(res, known ? 403 : 410, { error: known ? `This sign-in link works only in a browser on the computer bots runs on (http://127.0.0.1:${config.port}/).` : gone }, headers);
		const at = typeof code === "string" ? codes.get(code) : undefined;
		if (typeof code === "string") codes.delete(code);
		if (at === undefined || at <= Date.now()) return json(res, 410, { error: gone }, headers);
		return json(res, 200, { token: main }, headers);
	}

	async function handle(req: http.IncomingMessage, res: Res): Promise<void> {
		// Whatever answers under /api/connections, a refusal included, is about secrets: nothing keeps a copy.
		if ((req.url ?? "").startsWith("/api/connections")) res.setHeader("cache-control", "no-store");
		if (!hostAllowed(config, req.headers.host)) return error(res, 403, "host not allowed");
		const url = new URL(req.url ?? "/", "http://x");
		const route = url.pathname;
		const method = req.method ?? "GET";
		// The provider's redirect back after the owner's consent carries no token: it is trusted for its single-use `state` alone.
		// The page's own files carry no token either: a <script src> or <link href> cannot send the header. They are code the repo
		// publishes, looked up by exact URL in the list made at start.
		const asset = method === "GET" ? (route.startsWith("/ui/plugins/") ? plugins?.asset(route) : findAsset(UI_DIR, assets, route, relist)) : undefined;
		// The sign-in link of `bots open` carries a one-time code, not the token: it is traded for the token here, once, by this computer's own browser.
		if (method === "POST" && route === "/api/signin") return signIn(req, res);
		// GET /api/prove?nonce=<64 hex>: that this process holds the token, for a program on this computer that is about to send it (src/prove.ts).
		if (method === "GET" && route === "/api/prove") {
			const nonce = url.searchParams.get("nonce") ?? "";
			if (!fromThisMac(config, req)) return error(res, 403, "only for this computer");
			if (!NONCE.test(nonce)) return error(res, 400, "nonce must be 64 hex digits");
			return json(res, 200, { proof: proofOf(main, req.socket.localPort ?? config.port, nonce) }, { "cache-control": "no-store" });
		}
		const appFile = method === "GET" ? APP_FILES[route] : undefined;
		if (appFile) return sendFile(req, res, path.join(UI_DIR, appFile.file), appFile.type, { "x-content-type-options": "nosniff", ...(appFile.headers ?? {}) });
		// A plugin's open route (PluginService.open) is for another program, an agent's MCP client: the plugin checks who asks. Never a web page's request.
		if (route.startsWith("/plugins/")) {
			// A cross-site request a browser sends without an Origin (a no-cors GET) still says where it came from in Sec-Fetch-Site.
			const site = req.headers["sec-fetch-site"];
			if (req.headers.origin !== undefined || (site !== undefined && site !== "none" && site !== "same-origin")) return error(res, 403, "this address takes no request from a web page");
			if (!rt || !plugins) return error(res, 503, "starting");
			let body: unknown;
			if (method === "POST") {
				if (openReads >= OPEN_READS_MAX) return json(res, 503, { error: "too many requests at once; try again in a few seconds" }, { "retry-after": "5" });
				openReads++;
				let got;
				try {
					got = await jsonOf(req, { max: OPEN_BODY_MAX, ms: 10_000, empty: true, says: { slow: "too slow", large: "too large", json: "the body must be JSON" } });
				} finally {
					openReads--;
				}
				if (!got.ok) return error(res, got.status, got.error);
				body = got.value;
			}
			if (await plugins.open(req, res, route, body)) return;
			return error(res, 404, "not found");
		}
		const open = method === "GET" && (route === "/" || route === "/api/status" || route === "/oauth/callback" || asset !== undefined || route === "/favicon.ico");
		// The device the request's token is, when it is not this computer's: undefined for an open route too.
		const device = open || ctEq(bearerOf(req), main) ? undefined : devices.find(bearerOf(req));
		if (!open && !device && !ctEq(bearerOf(req), main)) return error(res, 401, "missing or wrong token");
		// The page names no icon, so a browser asks for this one on every load: "no icon" with no token is quieter than a 401 in its console.
		if (method === "GET" && route === "/favicon.ico") {
			res.writeHead(204, { "cache-control": "max-age=86400" });
			return void res.end();
		}
		if (method === "GET" && route === "/") return sendFile(req, res, UI, "text/html; charset=utf-8", { "content-security-policy": PAGE_CSP });
		if (asset) return sendFile(req, res, asset.file, asset.type);
		if (!rt) return error(res, 503, "starting");
		const r = rt;
		let m: RegExpExecArray | null;

		if (method === "GET" && route === "/api/status") return json(res, 200, { ...status(r, pageList()), build: pageBuild(), update: weekly?.notice() ?? null });

		// POST /api/signin/code {}: a code for `bots open`'s link, good once for SIGNIN_MS. Only the CLI on this computer has the token to ask.
		if (method === "POST" && route === "/api/signin/code") {
			const now = Date.now();
			for (const [c, at] of codes) if (at <= now) codes.delete(c);
			if (codes.size >= 5) return error(res, 429, "Too many sign-in links are waiting. Use one, or wait a minute.");
			const code = randomBytes(24).toString("base64url");
			codes.set(code, now + SIGNIN_MS);
			return json(res, 200, { code, expires_in: SIGNIN_MS / 1000 }, { "cache-control": "no-store" });
		}

		if ((route === "/api/devices" || route.startsWith("/api/devices/")) && (await deviceApi.handle(r, req, res, method, route, device))) return;

		if (method === "GET" && route === "/api/model") return json(res, 200, { configured: r.modelConfigured, ...(r.modelView ?? {}) }, { "cache-control": "no-store" });

		// GET /api/settings: the Settings page, read only: the model (never its key), the plugins and a little of this computer. A plugin's own check runs on each read.
		if (method === "GET" && route === "/api/settings") await settings.ready();
		if (method === "GET" && route === "/api/settings") return json(res, 200, { ...r.settingsSetup(), edit: settings.editView(r, req), update: await settings.updateState(r, false) }, { "cache-control": "no-store" });
		// GET /api/update[?check=1]: what version runs and, when asked, the latest release (src/release.ts). Asking is the owner's press; nothing asks at start.
		if (method === "GET" && route === "/api/update") return json(res, 200, await settings.updateState(r, url.searchParams.get("check") === "1"), { "cache-control": "no-store" });
		if (route.startsWith("/api/settings/") && (await settings.handle(r, req, res, method, route))) return;

		// POST /api/settings/model/check {}: asks the model's server what `config check` asks; the bearer token, a JSON body of at most 1 KB.
		if (method === "POST" && route === "/api/settings/model/check") {
			const got = await bodyOf(req, { max: 1024, ms: 10_000, type: true });
			if (!got.ok) return error(res, got.status, got.error);
			const out = await r.checkModel();
			if (!out) return error(res, 409, "No model is set up yet: choose one with Edit, then Apply and restart.");
			return json(res, 200, out, { "cache-control": "no-store" });
		}

		// The provider's redirect after consent: one fixed page, never an echo of the query. The state alone decides.
		if (method === "GET" && route === "/oauth/callback") {
			const { ok, body } = await connections.finishSignIn(r, url.searchParams);
			const html = `<!doctype html><meta charset="utf-8"><title>Connection</title><p>${body}</p>`;
			res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff" });
			res.end(html);
			return;
		}

		// The route modules: the first whose prefix holds the route and that has it answers. Every one is behind the Host and the token above.
		for (const mod of modules) if (mod.prefixes.some((p) => route === p || route.startsWith(`${p}/`)) && (await mod.handle(r, req, res, method, route, url))) return;

		// POST /api/container/start: the Setup page's Start button, for a container system that is only stopped (after a reboot); the
		// bearer token. It starts nothing else and installs nothing, and answers with the state the probe then finds.
		if (method === "POST" && route === "/api/container/start") return json(res, 200, { container: await r.startContainers() }, { "cache-control": "no-store" });

		if (method === "POST" && route === "/api/files") {
			const raw = req.headers["x-filename"];
			let name = "";
			try {
				name = decodeURIComponent(String(raw ?? ""));
			} catch {}
			if (!name.trim()) return error(res, 400, "give the file name in an X-Filename header");
			let bytes: Buffer;
			try {
				bytes = await readRaw(req, MAX_UPLOAD);
			} catch (err) {
				return error(res, (err as { status?: number }).status ?? 400, `the file is over ${MAX_UPLOAD / 1024 / 1024} MB`);
			}
			try {
				const stored = storeUpload(r.house, name, bytes, r.now());
				return json(res, 201, { path: stored, name: path.basename(stored), size: bytes.length });
			} catch (err) {
				return error(res, 415, (err as Error).message);
			}
		}

		if (method === "GET" && route === "/api/files") {
			let file: { shown: string; abs: string };
			let opened: { fd: number; st: fs.Stats };
			try {
				file = workFile(r.house, url.searchParams.get("path") ?? "");
				// Opened from its pinned folder: what is streamed is the file inside work/ even if a folder on the way is swapped after the check.
				opened = openConfined(r.house, file.shown);
			} catch (err) {
				return error(res, 404, (err as Error).message);
			}
			const ext = path.extname(file.abs).toLowerCase();
			const size = opened.st.size;
			const name = path.basename(file.abs);
			res.writeHead(200, {
				"content-type": TYPES[ext] ?? "application/octet-stream",
				"content-length": size,
				"content-disposition": `inline; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
				"x-content-type-options": "nosniff",
				"content-security-policy": "default-src 'none'; sandbox",
				"cache-control": "private, max-age=3600",
			});
			if (!size) {
				fs.closeSync(opened.fd);
				res.end();
				return;
			}
			const stream = fs.createReadStream("", { fd: opened.fd, start: 0, end: size - 1 });
			res.on("close", () => stream.destroy());
			stream.pipe(res);
			return;
		}

		if (method === "GET" && route === "/api/runs") {
			const date = url.searchParams.get("date") ?? localDate(r.now());
			if (!DATE.test(date)) return error(res, 400, "date must be YYYY-MM-DD");
			return json(res, 200, { date, runs: readDay(r.house.runsDir(), date) });
		}

		if (method === "POST" && route === "/api/runs") {
			const body = await readJson(req);
			const persona = String(body?.persona ?? "");
			if (!PERSONA.test(persona)) return error(res, 400, "bad persona id");
			if (!r.personas.personas.has(persona)) return error(res, 404, `no persona ${persona}`);
			if (r.ownerHeld(persona)) return error(res, 409, `${persona} is paused; resume it first`);
			r.runNow(persona);
			return json(res, 202, { queued: persona });
		}

		// POST /api/pause and /api/resume {persona} or {all: true}: the owner pauses or resumes one persona or the whole house (src/owner-pause.ts).
		// Pausing stops what it holds by Stop's path. The bearer token, as every route here: no persona tool and no agent over MCP reaches it.
		if (method === "POST" && (route === "/api/pause" || route === "/api/resume")) {
			const body = (await readJson(req)) ?? {};
			let persona: string | undefined;
			if (body.all === true && body.persona === undefined) persona = undefined;
			else if (typeof body.persona === "string" && body.all === undefined) {
				persona = body.persona;
				if (!PERSONA.test(persona) || persona === r.house.owner.id) return error(res, 400, "bad persona id");
				if (route === "/api/pause" && !r.house.isPersona(persona)) return error(res, 404, `no persona ${persona}`);
			} else return error(res, 400, "send {persona: <id>} or {all: true}");
			const out = route === "/api/pause" ? await r.pause(persona) : r.resume(persona);
			return json(res, out.status, out.body);
		}

		// POST /api/unmute {persona}: the owner unmutes a persona the failure mute holds (src/failure-mute.ts). Owner routes only, as above.
		if (method === "POST" && route === "/api/unmute") {
			const body = (await readJson(req)) ?? {};
			const persona = body.persona;
			if (typeof persona !== "string" || !PERSONA.test(persona) || persona === r.house.owner.id) return error(res, 400, "send {persona: <id>}");
			if (!r.house.isPersona(persona)) return error(res, 404, `no persona ${persona}`);
			const out = r.unmutePersona(persona);
			return json(res, out.status, out.body);
		}

		// The owner's Stop for a run going, and his Retry of a persona's latest run that did not finish.
		if (method === "POST" && (m = /^\/api\/runs\/([^/]+)\/(stop|retry)$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!TOKEN.test(id)) return error(res, 400, "bad run id");
			const out = m[2] === "stop" ? await r.stopRun(id) : await r.retryRun(id);
			return json(res, out.status, out.body);
		}

		if (method === "GET" && (m = /^\/api\/runs\/([^/]+)\/transcript$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!TOKEN.test(id)) return error(res, 400, "bad run id");
			const date = url.searchParams.get("date") ?? localDate(r.now());
			if (!DATE.test(date)) return error(res, 400, "date must be YYYY-MM-DD");
			const run = readRecord(r.house.runsDir(), date, id);
			if (!run) return error(res, 404, `no run ${id} on ${date}`);
			const messages = await r.transcript(run);
			if (messages === undefined && run.conversation_id !== undefined) {
				// Its session was pruned past the retention window (docs/retention.md): what recall keeps of it, if anything.
				const text = r.prunedTranscript(run);
				return json(res, 200, { run, messages: [], pruned: { days: SESSION_KEEP_DAYS, ...(text === undefined ? {} : { text }) } });
			}
			if (messages === undefined) return json(res, 200, { run, messages: [], opencode: true });
			return json(res, 200, { run, messages });
		}

		// A run's decisions (src/decisions.ts), each with its line in plain words: the run's page lists them.
		if (method === "GET" && (m = /^\/api\/runs\/([^/]+)\/decisions$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!TOKEN.test(id)) return error(res, 400, "bad run id");
			const date = url.searchParams.get("date") ?? localDate(r.now());
			if (!DATE.test(date)) return error(res, 400, "date must be YYYY-MM-DD");
			const decisions = runDecisions(r.house, id, date).map((d) => ({ ...d, text: decisionText(d, r.displayName, r.house.owner.id) }));
			return json(res, 200, { run: id, decisions });
		}

		if (route === "/api/about" && (method === "GET" || method === "PUT")) {
			if (method === "GET") return json(res, 200, aboutJson(r.house));
			const body = await readJson(req);
			if (typeof body?.text !== "string") return error(res, 400, "text must be a string");
			const refused = saveAbout(r.house, body.text, typeof body.hash === "string" ? body.hash : undefined);
			if (refused) return error(res, refused.status, refused.error);
			r.bus.emitBots("about.changed", null, null, {});
			return json(res, 200, aboutJson(r.house));
		}

		if (method === "GET" && route === "/api/approvals") return json(res, 200, { approvals: await r.approvals() });
		// Web Push (src/push.ts): the key a browser subscribes with, and its subscription kept or dropped. Any device with the token.
		if (method === "GET" && route === "/api/push") return json(res, 200, { key: vapid(pushEnv).publicKey, devices: readSubscriptions(pushEnv).map((x) => ({ label: x.label, added: x.added })) });
		if (method === "POST" && (route === "/api/push/subscribe" || route === "/api/push/unsubscribe" || route === "/api/push/test")) {
			const body = (await readJson(req)) ?? {};
			if (route === "/api/push/subscribe") {
				const why = checkSubscription(body.subscription);
				if (why) return json(res, 400, { error: `Notifications were not turned on: ${why}.` });
				const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : "a browser";
				addSubscription(body.subscription as Subscription, label, new Date(r.now()), pushEnv, device?.id);
				r.log(`INFO push: notifications turned on for ${label.slice(0, 80)}`);
				return json(res, 200, { on: true });
			}
			if (route === "/api/push/unsubscribe") return json(res, 200, { removed: typeof body.endpoint === "string" && removeSubscription(body.endpoint, pushEnv) });
			const sent = await pushAll({ title: "Notifications are on", body: "bots will tell this device when an approval is waiting.", url: "/#/approvals" }, { env: pushEnv, ...(opts.push?.fetch ? { fetch: opts.push.fetch } : {}), log: (l) => r.log(l) });
			return json(res, 200, { sent: sent.length, ok: sent.filter((x) => typeof x.status === "number" && x.status < 300).length });
		}
		if (method === "GET" && route === "/api/grants") return json(res, 200, { grants: r.grants() });
		// The owner's standing keep for one persona's notes (Setup, Knowledge), and Undo on a note it kept (Activity).
		if (method === "POST" && (m = /^\/api\/notes\/([^/]+)\/undo$/.exec(route))) {
			const out = undoNote({ house: r.house, now: r.now, log: r.log }, decodeURIComponent(m[1]));
			if (out.status === 200) r.bus.emitBots("memory.changed", null, null, { id: decodeURIComponent(m[1]), undone: true });
			return json(res, out.status, out.body);
		}
		if (method === "POST" && (m = /^\/api\/receipts\/([^/]+)\/undo$/.exec(route))) {
			const out = r.undoReceipt(decodeURIComponent(m[1]));
			return json(res, out.status, out.body);
		}
		if (method === "POST" && (m = /^\/api\/grants\/uses\/([^/]+)\/undo$/.exec(route))) {
			const out = await r.undoUse(decodeURIComponent(m[1]));
			return json(res, out.status, out.body);
		}
		if (method === "DELETE" && (m = /^\/api\/grants\/([^/]+)$/.exec(route))) {
			const out = r.revokeGrant(decodeURIComponent(m[1]));
			return json(res, out.status, out.body);
		}
		if (method === "POST" && (m = /^\/api\/approvals\/([^/]+)$/.exec(route))) {
			const body = (await readJson(req)) ?? {};
			const out = await r.answerApproval(decodeURIComponent(m[1]), body);
			return json(res, out.status, out.body);
		}

		if (method === "GET" && route === "/api/events") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
			res.write(": bots\n\n");
			streams.set(res, device?.id ?? "");
			// A client that stops reading is dropped past SSE_MAX_BUFFERED (src/sse.ts); its page reconnects.
			const off = r.bus.subscribe((e) => sseWrite(res, `data: ${JSON.stringify(e)}\n\n`));
			const ping = setInterval(() => sseWrite(res, ": keep-alive\n\n"), 15_000);
			const end = () => {
				clearInterval(ping);
				off();
				streams.delete(res);
			};
			req.on("close", end);
			res.on("close", end);
			return;
		}
		// A plugin's own routes and its socket's ticket: the bearer token was checked above; a POST's body is JSON of at most 64 KB.
		if (route.startsWith("/api/plugins/") && plugins) {
			let out;
			try {
				out = await plugins.route(method, route, url.searchParams, async () => {
					const got = await jsonOf(req, { max: 64 * 1024, ms: 10_000, empty: true });
					if (!got.ok) throw Object.assign(new Error(got.error), { status: got.status });
					return got.value;
				}, fromOwnerDevice(config, req), req.headers.host ?? "", device?.id);
			} catch (err) {
				const st = (err as { status?: number }).status;
				if (st === 400) return error(res, 400, "The body is not valid JSON.");
				if (st === 408 || st === 413) return error(res, st, st === 408 ? "The request body did not arrive in time." : "The request is too large.");
				throw err;
			}
			if (out) return json(res, out.status, out.body, { "cache-control": "no-store" });
		}
		return error(res, 404, "not found");
	}

	// Every upgrade lands here: a plugin's socket, or nothing (the connection is destroyed).
	server.on("upgrade", (req, socket, head) => (plugins ? plugins.upgrade(req, socket, head) : socket.destroy()));

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.bind, () => {
			server.off("error", reject);
			resolve();
		});
	});
	return {
		server,
		attach: (x) => {
			rt = x;
			approvalPush = new ApprovalPush(() => x.approvalCount(), (note) => pushAll(note, { env: pushEnv, ...(opts.push?.fetch ? { fetch: opts.push.fetch } : {}), log: (l) => x.log(l) }));
			approvalPush.start(opts.push?.everyMs);
			weekly = new UpdateCheck({ house: config.house, copy: opts.copy ?? copyOf(), on: config.checkUpdates === true, now: () => x.now(), log: (l) => x.log(l), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
			weekly.start();
			const holdsToken = (t: string) => holdsPiece(t, main);
			plugins = new PluginWeb({ port: config.port, hostAllowed: (host) => hostAllowed(config, host), holdsToken, now: () => x.now(), log: (l) => x.log(l), problem: (n, t) => pluginProblem(x.plugins.report, n, t), ...(opts.plugins ? { opts: opts.plugins } : {}) });
			plugins.start(x.plugins.active, (c, a) => Object.freeze({ ...x.serviceEnv(c), holdsToken, ...(a.plugin.apps === true ? connections.pluginApps(x, a.name) : a.plugin.secret === true ? { secret: connections.pluginSecret(x, a.name, pluginSecretName(a.plugin)) } : {}) }));
			plugins.reconcile(devices.standing());
		},
		close: () =>
			new Promise((resolve) => {
				approvalPush?.stop();
				weekly?.stop();
				plugins?.close();
				for (const s of streams.keys()) s.end();
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

