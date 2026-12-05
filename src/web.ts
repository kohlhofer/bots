// The JSON and SSE API and the web page, on node:http: every route of the retired Rust daemon. Every route checks the Host header;
// every route except GET /, GET /api/status, GET /oauth/callback, GET /favicon.ico and the page's own files (GET /ui/css/*.css, GET /ui/app/*.{js,css})
// needs the bearer token from ~/.config/bots/token. GET /api/settings and POST /api/settings/model/check serve the Settings page. A connection's secret is
// written only by the routes under /api/connections/:name/secrets, and a set only from a browser on this Mac.
// The owner answers a surface (a question with buttons or a form a persona made, src/surface.ts) through GET /api/surfaces and
// POST /api/surfaces/:id/action, which only ever writes an untrusted message from bots to the persona that made it.
import { inverseOf, readUndone } from "./undo.ts";
import { receiptStates } from "./receipts.ts";
import { decisionText, runDecisions } from "./decisions.ts";
import { autoKeptNotes, keepsNotes, setKeeps, undoNote } from "./notes.ts";
import { recentUses, type GrantUse } from "./grants.ts";
import type { PluginAppAnswer, PluginApps, PluginSecret } from "./plugin-api.ts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { addSubscription, ApprovalPush, checkSubscription, pushAll, readSubscriptions, removeSubscription, vapid, type Subscription } from "./push.ts";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.ts";
import { checkAttachments, MAX_UPLOAD, storeUpload, TYPES, workFile } from "./attachments.ts";
import { openConfined, parse, PERSONA, TOKEN, ulid, type House, type Message, type Meta } from "./house.ts";
import { nextFire } from "./own-schedule.ts";
import { ADMIN, parseCron, type Persona } from "./persona.ts";
import { addLocalDays, liveRun, localDate, localIso, readAround, readDay, readRecord, type RunRecord } from "./records.ts";
import { readMemoryChanges, type MemoryChange } from "./memory-log.ts";
import type { MemoryEditView } from "./memory-edit.ts";
import { readArchive } from "./memory-archive.ts";
import { castMessageId, castReport } from "./cast.ts";
import { readOutcomes, reviewRunIn, stampTime } from "./outcome.ts";
import { FEED_MEMORY_BYTES, FEED_MEMORY_RECORDS } from "./thresholds.ts";
import { archivedText, listSkills, parseSkill, readChanges, readSkill, skillStatuses, SKILL_NAME, type SkillChange } from "./skills.ts";
import { appendFeedback, excerpt, feedbackBody, MAX_NOTE, readFeedback } from "./feedback.ts";
import { DEFAULT_ROUNDS, MAX_GOAL_BYTES, MAX_ROUNDS } from "./goals.ts";
import { scriptProblem } from "./jobs.ts";
import { entriesGive } from "./mcp.ts";
import type { Runtime } from "./runtime.ts";
import { SESSION_KEEP_DAYS } from "./session-prune.ts";
import { escapeControls } from "./text.ts";
import { aboutJson, saveAbout } from "./about.ts";
import { auditSummary } from "./broker.ts";
import { look, mcpDefinition, probe, refusedRedirect, register, type Look, type Probe, type Registered } from "./mcp-discover.ts";
import { credentialOf, headerWith, parsePaste, pasteDefinition } from "./mcp-paste.ts";
import { ConnectionsFileError, CONN_NAME, isLoopback, ownItemSentence, parseConnection, readConnectionsFile, shellReach, slotsOf, uiDefinitionProblem, writeConnection, type Connection, type Slot } from "./connections.ts";
import { gitDefinition, matchesCard, pendingGitCard } from "./git-card.ts";
import type { KeychainError } from "./keychain.ts";
import { foldProblems, problemsJson, readRecord as readProblems } from "./problems.ts";
import { losses } from "./proposal.ts";
import { exportPersona, readGitHub, readZipBundle, zipOf, type Bundle } from "./persona-share.ts";
import { MAX_BODY as TOOLS_BODY_MAX, readToolChanges, type ToolChange, type ToolsView } from "./tool-toggles.ts";
import type { RunsOnView } from "./runs-on.ts";
import type { WorkspaceView } from "./workspace-settings.ts";
import type { PersonaSettingsView } from "./persona-settings.ts";
import { sseWrite } from "./sse.ts";
import { listSurfaces, readSurface, shownBy, surfaceView } from "./surface.ts";
import { settingsWrites, type SettingsHooks } from "./settings-write.ts";
import { holdsPiece, PluginWeb, type PageView, type PluginWebOpts } from "./plugin-web.ts";
import { findAsset, newRelist, sendFile, uiAssets, uiBuild } from "./ui-files.ts";

export type Web = { server: http.Server; attach(rt: Runtime): void; close(): Promise<void> };
type Res = http.ServerResponse;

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

function json(res: Res, status: number, body: unknown, headers: Record<string, string> = {}): void {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
	res.end(text);
}
const error = (res: Res, status: number, message: string) => json(res, status, { error: message });

/** A raw body of at most `max` bytes; throws a 413 error past it, and a 408 when `timeoutMs` passes before it is all there. */
async function readRaw(req: http.IncomingMessage, max: number, timeoutMs?: number): Promise<Buffer> {
	const read = readBody(req, max);
	if (!timeoutMs) return read;
	read.catch(() => {});
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(Object.assign(new Error("too slow"), { status: 408 })), timeoutMs);
	});
	try {
		return await Promise.race([read, late]);
	} finally {
		clearTimeout(timer);
	}
}

async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
	const declared = Number(req.headers["content-length"] ?? 0);
	if (declared > max) throw Object.assign(new Error("too large"), { status: 413 });
	const chunks: Buffer[] = [];
	let n = 0;
	for await (const c of req) {
		n += (c as Buffer).length;
		if (n > max) throw Object.assign(new Error("too large"), { status: 413 });
		chunks.push(c as Buffer);
	}
	return Buffer.concat(chunks);
}

/** Compares in time independent of where the inputs differ. */
function ctEq(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

/** A JSON body of at most 1 MB. */
async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
	const chunks: Buffer[] = [];
	let n = 0;
	for await (const c of req) {
		n += (c as Buffer).length;
		if (n > 1 << 20) throw new Error("body too large");
		chunks.push(c as Buffer);
	}
	try {
		const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

export function hostAllowed(config: Config, host: string | undefined): boolean {
	if (!host) return false;
	// A browser leaves :443 off the Host of an https page, so an allowed_hosts entry `name:443` matches `name`.
	return host === `127.0.0.1:${config.port}` || host === `localhost:${config.port}` || config.allowedHosts.includes(host) || (!host.includes(":") && config.allowedHosts.includes(`${host}:443`));
}

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const FORWARDED = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "tailscale-user-login"];

/**
 * Whether a request came from a browser on this Mac, by its own address: the Host is the loopback one, the socket peer is
 * loopback, no proxy header is there (behind Tailscale Serve the peer is loopback too), and an Origin, when the browser
 * sends one, is the loopback origin. A rule of the page's own, behind the bearer token and not instead of it.
 */
export function fromThisMac(config: Config, req: Pick<http.IncomingMessage, "headers" | "socket">): boolean {
	const host = req.headers.host;
	if (host !== `127.0.0.1:${config.port}` && host !== `localhost:${config.port}`) return false;
	if (!LOOPBACK_PEERS.has(req.socket.remoteAddress ?? "")) return false;
	if (FORWARDED.some((h) => req.headers[h] !== undefined)) return false;
	const origin = req.headers.origin;
	return origin === undefined || origin === `http://127.0.0.1:${config.port}` || origin === `http://localhost:${config.port}`;
}

/**
 * Whether a request came from the owner's own device: a browser on this Mac (fromThisMac), or one on the owner's tailnet through Tailscale
 * Serve. The second needs the socket peer on loopback (Serve proxies from this Mac), a Host from `allowed_hosts`, the tailnet identity
 * header Serve sets for a signed-in tailnet user (Serve drops one the client sent, and a Funnel request from the internet carries none),
 * no Funnel marker, and an Origin, when the browser sends one, that is the https origin of that Host. Behind the bearer token, not instead of it.
 */
export function fromOwnerDevice(config: Config, req: Pick<http.IncomingMessage, "headers" | "socket">): boolean {
	if (fromThisMac(config, req)) return true;
	if (!LOOPBACK_PEERS.has(req.socket.remoteAddress ?? "")) return false;
	const host = req.headers.host;
	if (!host || host === `127.0.0.1:${config.port}` || host === `localhost:${config.port}` || !hostAllowed(config, host)) return false;
	const login = req.headers["tailscale-user-login"];
	if (typeof login !== "string" || !login.trim()) return false;
	if (req.headers["tailscale-funnel-request"] !== undefined) return false;
	const origin = req.headers.origin;
	return origin === undefined || origin === `https://${host}`;
}

/**
 * The sign-in return addresses bots registers with a provider: this computer's loopback one, and each `allowed_hosts` name over https,
 * the address Tailscale Serve gives the page on the owner's other devices (a browser leaves :443 off).
 */
export function callbackUrls(config: Config): string[] {
	const names = config.allowedHosts.filter((h) => !isLoopback(h.replace(/:\d+$/, ""))).map((h) => `https://${h.replace(/:443$/, "")}/oauth/callback`);
	return [`http://127.0.0.1:${config.port}/oauth/callback`, ...new Set(names)];
}

/** Where a sign-in started by this request comes back to: the loopback address for this computer's browser, the page's own https address for the owner's device on the tailnet, else nowhere. */
export function callbackFor(config: Config, req: Pick<http.IncomingMessage, "headers" | "socket">): string | undefined {
	if (fromThisMac(config, req)) return `http://127.0.0.1:${req.socket.localPort}/oauth/callback`;
	if (fromOwnerDevice(config, req)) return `https://${req.headers.host}/oauth/callback`;
	return undefined;
}

/** The shortest piece of the bearer token that is refused too: a token split across two fields, or cut short, still carries 16 characters of it. */
const TOKEN_PIECE = 16;
/** Whether any string in a JSON value contains the bearer token or any piece of it of 16 characters or more: an answer that carries it is refused, and nothing of it is written. */
function holds(v: unknown, secret: string, depth = 0): boolean {
	if (typeof v === "string") {
		if (!secret.length || v.includes(secret)) return secret.length > 0;
		// Any substring of 16 or more characters contains the window of 16 that starts it, so the windows of the token are enough.
		for (let i = 0; i + TOKEN_PIECE <= secret.length; i++) if (v.includes(secret.slice(i, i + TOKEN_PIECE))) return true;
		return false;
	}
	if (depth > 8 || !v || typeof v !== "object") return false;
	return Object.entries(v).some(([k, x]) => holds(k, secret, depth + 1) || holds(x, secret, depth + 1));
}

const iso = (ms: number | undefined) => (ms === undefined ? null : localIso(ms));

export function status(rt: Runtime) {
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
	};
}

/** The owner's schedules from persona.md, then the persona's own, and the earliest next fire across both. */
function schedules(rt: Runtime, p: Persona, now: number) {
	const list: Record<string, unknown>[] = [];
	let next: number | undefined;
	const earliest = (t: number | undefined) => {
		if (t !== undefined) next = next === undefined ? t : Math.min(next, t);
		return t;
	};
	for (const expr of p.schedule) {
		const at = earliest(parseCron(expr).nextRun(new Date(now))?.getTime());
		list.push({ source: "alex", id: null, kind: "cron", cron: expr, note: null, next_fire: iso(at) });
	}
	const own = rt.own.get(p.id);
	for (const e of own?.entries ?? []) {
		const { cronJob: _c, ...entry } = e;
		list.push({ ...entry, source: "own", next_fire: iso(earliest(nextFire(e, now))), fired: e.kind === "once" && Date.parse(e.at) <= now });
	}
	return { list, next: iso(next), errors: own?.errors ?? [] };
}

async function personasJson(rt: Runtime, pages: PageView[]) {
	const now = rt.now();
	const unread = rt.unreadAll();
	// What the model used today (and this month) against the caps, for the house and each persona (src/spend.ts).
	const spend = rt.spend.view(rt.spendCaps(), [...rt.personas.personas.keys()]);
	const list = [];
	for (const p of rt.personas.personas.values()) {
		const s = schedules(rt, p, now);
		list.push({
			id: p.id,
			name: p.name ?? null,
			description: p.description ?? null,
			bots: { schedule: p.schedule, tools: p.tools, mcp: p.mcp, skills: [], runs_per_hour: p.runsPerHour, turns: p.turns, timeout_secs: Math.round(p.timeoutMs / 1000), ...(p.workers ? { workers: p.workers } : {}) },
			next_fire: s.next,
			schedules: s.list,
			schedule_errors: s.errors,
			runs_last_hour: rt.queue.runsInWindow(p.id, now),
			paused: rt.pausedUntil(p.id),
			// The owner's own pause of this persona (Pause on its page), apart from the rate's above and the house's below.
			owner_paused: rt.ownerPausedSince(p.id),
			// Muted after MUTE_FAILURES failed runs in an hour (src/failure-mute.ts): {at, runs} until the owner unmutes it, else null.
			muted: rt.mutedView(p.id),
			spend: spend.personas[p.id],
			running: rt.queue.isRunning(p.id),
			pending: rt.queue.isPending(p.id),
			unread: unread[p.id] ?? 0,
			warnings: p.warnings,
			session: await rt.sessionView(p),
			goal: rt.goals.view(p.id),
		});
	}
	// Who the page calls the owner: the id its messages are from and to, and the name (null when the house has none, so the page greets without one).
	const o = rt.house.owner;
	// `pages`: the plugins' pages the sidebar shows now (src/plugin-web.ts).
	// `house_paused`: since when the owner paused every persona (Pause all on Home), or null.
	return { personas: list, errors: Object.fromEntries(rt.personas.errors), owner: { id: o.id, name: o.named ? o.name : null }, pages, house_paused: rt.housePaused(), spend: { today: spend.today, month: spend.month } };
}

/** What makes up a persona beyond /api/personas, for its read-only setup page. Text a persona or its files hold shows hidden characters. */
export function setupJson(rt: Runtime, p: Persona, mcpDeferred = false, tools?: ToolsView, runsOn?: RunsOnView, edit?: PersonaSettingsView, workspace?: WorkspaceView, memoryEdit?: MemoryEditView) {
	return {
		// The memory form: memory.md as it is (unescaped, for the text box) and its hash, or why it cannot be edited here.
		...(memoryEdit ? { memory_edit: memoryEdit } : {}),
		// Its workspace: for a persona that works in one, or has files left in one.
		...(workspace ? { workspace } : {}),
		// The forms for its schedule, limits, conversation and instructions: the values as persona.md writes them.
		...(edit ? { edit } : {}),
		...(tools ? { tools } : {}),
		// Where its shell works: only for a persona that holds the shell.
		...(runsOn ? { runs_on: runsOn } : {}),
		persona: p.id,
		instructions: escapeControls(p.body),
		session: p.session,
		reflect: p.reflect,
		jobs: p.jobs.map((j) => ({ id: j.id, cron: j.cron, script: j.script, to: j.to, timeout_secs: j.timeoutMs / 1000, problem: scriptProblem(rt.house.root, j.script) ?? null })),
		memory: escapeControls(rt.house.memory(p.id)),
		// memory.archive.md: older notes moved out of memory.md when it was full or past their until date; read-only here.
		memory_archive: escapeControls(readArchive(rt.house, p.id)),
		// Whether its notes can be held for the owner (it holds a gated tool or a plugin tool that acts outside), and the owner's standing keep.
		keep_notes: { applies: rt.gate.holdsGated(p) || p.tools.some((t) => rt.plugins.catalog.get(t)?.effect === "write"), on: keepsNotes(rt.house, p.id) },
		mcp: p.mcp.map((entry) => {
			const [server, tool] = entry.split("/");
			// A glob shows what it matches now; the tools a server adds later are gated and asked about when called.
			const matches = tool?.includes("*") ? rt.mcp.toolsOf(server)?.filter((t) => entriesGive([entry], server, t)).map((t) => ({ tool: t, gated: rt.gate.isGated(server, t) })) : undefined;
			return { entry, gated: tool === undefined || rt.gate.isGated(server, tool), ...(matches ? { matches } : {}) };
		}),
		mcp_deferred: mcpDeferred,
		// A persona that holds the browser: whether it can open one now, from the last background probe (never run here).
		...(p.tools.includes("browser") ? { browser: { ...rt.browsers.availability(), ...(rt.modelConfigured ? { check: rt.checker } : {}) } } : {}),
		// What each granted connection operation is, never a credential: whether it only reads or asks first.
		connections: Object.entries(p.connections).flatMap(([name, ops]) => ops.map((op) => ({ connection: name, operation: op, write: rt.gate.isWrite(name, op), usable: rt.broker.config.connections.get(name)?.type === "api" }))),
		// What the owner's Delete on the setup page would move to the archive, or why it is not offered.
		delete: (() => {
			const refused = rt.deleteRefusal(p.id);
			let l;
			try {
				l = losses(rt.house, p.id, fs.readFileSync(path.join(rt.house.personaDir(p.id), "persona.md"), "utf8"));
			} catch {}
			return refused ? { allowed: false, why: refused, loses: l } : { allowed: true, loses: l };
		})(),
		skills: listSkills(rt.house, p.id).map((s) => ({ name: s.name, summary: escapeControls(s.summary), updated: s.updated, body: escapeControls(readSkill(rt.house, p.id, s.name)?.body ?? "") })),
		// What it was corrected on and what it changed for it, read-only; `model` is the one it runs now.
		problems: (() => {
			try {
				return problemsJson(foldProblems(readProblems(rt.house, p.id)), rt.now());
			} catch (err) {
				rt.log(`EVENT setup-step-failed ${p.id} problems: ${(err as Error).message}`);
				return [];
			}
		})(),
		model: rt.modelIdOf(p.id),
	};
}

const messageJson = (m: Message, done: boolean) => ({ ...m.meta, body: m.body, done });

/** A skill change as a feed item: from the persona (or alex, or bots when it archived it), kind skill, with its diff. */
const skillItem = (c: SkillChange): Record<string, unknown> => ({
	id: c.id,
	kind: "skill",
	from: c.by,
	to: c.persona,
	thread: c.id,
	hop: 0,
	created: c.at,
	body: "",
	done: true,
	persona: c.persona,
	name: c.name,
	action: c.action,
	by: c.by,
	run: c.run ?? null,
	diff: c.diff,
});

/** A tool the owner turned on or off on the Setup page, as a feed item: kind tools. */
const toolsItem = (c: ToolChange, label: string): Record<string, unknown> => ({
	id: c.id,
	kind: "tools",
	from: c.by,
	to: c.persona,
	thread: c.id,
	hop: 0,
	created: c.at,
	body: "",
	done: true,
	persona: c.persona,
	by: c.by,
	tool: c.tool,
	label,
	action: c.action,
	before: c.before,
	after: c.after,
	warnings: c.warnings ?? [],
});

/** A call a standing grant let run without a card, as a feed item: kind grant, with the arguments it ran with. */
const grantItem = (u: GrantUse, undo: (u: GrantUse) => string | null): Record<string, unknown> => ({
	id: `${u.grant}-${u.at}-${u.run}`,
	kind: "grant",
	from: u.persona,
	to: u.persona,
	thread: u.grant,
	hop: 0,
	created: u.at,
	body: "",
	done: true,
	persona: u.persona,
	grant: u.grant,
	server: u.server,
	tool: u.tool,
	run: u.run || null,
	// An older use kept what it ran with; one from the decision log keeps the argument names only (its run shows the call).
	args: escapeControls(u.args ?? ""),
	keys: (u.keys ?? []).map((k) => escapeControls(k)),
	source: u.source ? escapeControls(u.source) : null,
	use: u.id ?? null,
	undo: undo(u),
	because: u.grant === "words" && u.because ? escapeControls(u.because) : null,
});

/** Each use's undo: `can` (an inverse exists), `done`, `unknown` (pressed, and the outcome was not written), or null for none. */
function grantItems(house: House, now: number): Record<string, unknown>[] {
	const undone = readUndone(house, now);
	return recentUses(house, now).map((u) =>
		grantItem(u, (x) => {
			const d = x.id ? undone.get(x.id) : undefined;
			if (d) return d.ok ? "done" : "unknown";
			return x.id && inverseOf(x) ? "can" : null;
		}),
	);
}

/** A note a standing keep put into memory, as a feed item: kind memory, with Undo while the line is in. */
function keptNoteItems(house: House): Record<string, unknown>[] {
	return autoKeptNotes(house).map((c) => ({
		id: c.id,
		kind: "memory",
		note: true,
		from: c.persona,
		to: c.persona,
		thread: c.id,
		hop: 0,
		created: c.decided_at ?? c.asked_at,
		body: "",
		done: true,
		persona: c.persona,
		run: c.run || null,
		line: escapeControls(c.line),
		why: c.why,
		undo: c.undone_at ? "done" : "can",
	}));
}

/** A memory rewrite as a feed item: kind memory, with the lines it dropped and its diff. */
const memoryItem = (c: MemoryChange): Record<string, unknown> => ({
	id: c.id,
	kind: "memory",
	from: c.by,
	to: c.persona,
	thread: c.id,
	hop: 0,
	created: c.at,
	body: "",
	done: true,
	persona: c.persona,
	by: c.by,
	run: c.run ?? null,
	review: c.review === true,
	before_chars: c.before_chars,
	after_chars: c.after_chars,
	shrink: c.shrink === true,
	dropped: c.dropped.length,
	dropped_total: c.dropped_total ?? c.dropped.length,
	kept: c.dropped.filter((d) => d.keep).length,
	diff: c.diff,
	// The owner's own edit on the Setup page: `by` is the owner's id.
	...(c.action === "edited" ? { action: "edited" } : {}),
	...(c.action === "archived" ? { archived: true, moved_full: (c.moved ?? []).filter((m) => m.why === "full").length, moved_expired: (c.moved ?? []).filter((m) => m.why === "expired").length } : {}),
});

/** Every message of these inboxes and their done/, newest first by created, then id. */
export function readAll(house: House, who: string[]): ReturnType<typeof messageJson>[] {
	const out: ReturnType<typeof messageJson>[] = [];
	for (const w of who) {
		const inbox = house.inbox(w);
		for (const [dir, done] of [
			[inbox, false],
			[path.join(inbox, "done"), true],
		] as const) {
			let names: string[] = [];
			try {
				names = fs.readdirSync(dir);
			} catch {
				continue;
			}
			for (const n of names) {
				if (n.startsWith(".") || !n.endsWith(".md")) continue;
				const p = path.join(dir, n);
				try {
					if (!fs.statSync(p).isFile()) continue;
					const { meta, body } = parseFile(p, n.slice(0, -3), w);
					out.push(messageJson({ meta, body, path: p }, done));
				} catch {}
			}
		}
	}
	const t = (m: { created: string }) => {
		const v = Date.parse(m.created);
		return Number.isNaN(v) ? -Infinity : v;
	};
	return out.sort((a, b) => t(b) - t(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}
const parseFile = (p: string, stem: string, owner: string) => parse(fs.readFileSync(p, "utf8"), stem, owner);

/**
 * `handled_in` (the newest run whose batch had the message) and `sent_in` (the run of the sending persona that was
 * live when it was written), each `{run, date}` or null, from the records of today and the messages' dates.
 */
function linkRuns(runsDir: string, messages: Record<string, unknown>[], now: number, ownerId: string): void {
	const dates = new Set([localDate(now)]);
	for (const m of messages) {
		const t = Date.parse(String(m.created));
		if (!Number.isNaN(t)) for (const d of [-1, 0, 1]) dates.add(localDate(addLocalDays(t, d)));
	}
	const runs: RunRecord[] = [...dates]
		.sort()
		.reverse()
		.slice(0, 8)
		.flatMap((d) => readDay(runsDir, d));
	const link = (r: RunRecord) => ({ run: r.id, date: localDate(Date.parse(r.started)) });
	for (const m of messages) {
		const id = String(m.id);
		const from = String(m.from);
		const at = Date.parse(String(m.created));
		const handled = runs.filter((r) => r.consumed.includes(id) && (r.prompt_sent || r.status === "running")).sort((a, b) => Date.parse(b.started) - Date.parse(a.started))[0];
		const sent =
			Number.isNaN(at) || from === ownerId || from === "bots"
				? undefined
				: liveRun(runs, from, at);
		m.handled_in = handled ? link(handled) : null;
		m.sent_in = sent ? link(sent) : null;
	}
}

function limitOf(url: URL, fallback: number): number | undefined {
	const l = url.searchParams.get("limit");
	if (l === null) return fallback;
	if (!/^\d+$/.test(l)) return undefined;
	return Math.min(Number(l), 1000);
}

/** One connection as the Settings page and the Setup page show it: its definition's shape, slots, state, who holds it and its last use. Never a value. */
/** The definition as the page shows it: what the file says, with the fixed headers by name only, never a value. */
function definitionOf(c: Connection): Record<string, unknown> {
	const { name: _name, ...rest } = c;
	return c.type === "api" ? { ...rest, headers: Object.keys(c.headers) } : rest;
}

/** Why the page offers no Delete for a connection, or undefined: what it reads or reaches is set in the file by hand. */
function notEditable(rt: Runtime, c: Connection): string | undefined {
	if ("keychain" in c.auth && c.auth.keychain) return "It reads a Keychain item you made, which is set in the file by hand. Remove it there, then restart.";
	if (c.type === "api" && c.shell) return "It lets a shell use it, which is set in the file by hand. Remove it there, then restart.";
	if (rt.reserved.has(c.name)) return "It has the name of a server in mcp.json, which it replaces. Remove it in the file by hand, then restart.";
	return undefined;
}

/**
 * What the Apps row says of a failed call: the HTTP status and nothing else. The audit's `error` text is never read: the
 * broker's sentences are written for a persona (they name a person, a page, a command), and some error text comes from a
 * remote server. A status counts only on a line that is not the sign-in endpoint's, and only from 400. The cause is not
 * given until the broker writes a structured one on the audit line (docs/known-issues.md).
 */
function ownerError(e: { via: string; status?: number }): string {
	return e.status !== undefined && e.via !== "oauth" && e.status >= 400 ? `The last call failed (HTTP ${e.status}).` : "The last call failed.";
}

async function connectionJson(rt: Runtime, c: Connection, sums: ReturnType<typeof auditSummary>) {
	const st = await rt.broker.status(c.name);
	// A refusal the broker learned before a restart is in the audit only: shown until a token is accepted or the slot changes.
	// The broker still tries the token once (`connection set` while stopped may have replaced it), so only the page reads it.
	if (st.connected === true && sums.get(c.name)?.refused === true) Object.assign(st, { connected: false, needs_consent: true });
	const ref = "keychain" in c.auth ? c.auth.keychain : undefined;
	const problem = st.slots.find((x) => x.problem)?.problem;
	const missing = st.slots.find((x) => !x.set && !x.problem && x.slot !== "refresh_token")?.slot;
	let status: string;
	if (ref) status = "external";
	else if (problem) status = problem === "locked" ? "keychain_locked" : "keychain_error";
	else if (missing) status = "not_set";
	else if (c.auth.kind === "oauth2_code") status = st.needs_consent ? "needs_reconnect" : st.connected ? "ready" : "needs_connect";
	else status = "ready";
	const redirect = c.auth.kind === "oauth2_code" && c.auth.redirect_uri ? new URL(c.auth.redirect_uri) : undefined;
	const held_by: { persona: string; via: string; reads: string[]; writes: string[] }[] = [];
	for (const p of rt.personas.personas.values()) {
		if (Object.hasOwn(p.connections, c.name)) {
			const ops = p.connections[c.name];
			held_by.push({ persona: p.id, via: "connection_call", reads: ops.filter((o) => !rt.gate.isWrite(c.name, o)), writes: ops.filter((o) => rt.gate.isWrite(c.name, o)) });
		}
		const entries = p.mcp.filter((e) => e.split("/")[0] === c.name && c.type === "mcp");
		if (entries.length) {
			const label = (e: string) => e.split("/")[1] ?? "all tools";
			const gated = (e: string) => e.split("/")[1] === undefined || rt.gate.isGated(c.name, e.split("/")[1]);
			held_by.push({ persona: p.id, via: "mcp", reads: entries.filter((e) => !gated(e)).map(label), writes: entries.filter(gated).map(label) });
		}
		if (c.type === "api" && p.shell?.connections.includes(c.name)) {
			const reach = shellReach(c);
			held_by.push({ persona: p.id, via: "shell", reads: reach.filter((x) => /^(GET|HEAD) /.test(x)), writes: reach.filter((x) => !/^(GET|HEAD) /.test(x)) });
		}
	}
	const sum = sums.get(c.name);
	const whyNot = notEditable(rt, c);
	return {
		name: c.name,
		type: c.type,
		description: c.description ? escapeControls(c.description) : null,
		auth: c.auth.kind,
		// An MCP address's query (a per-user id at some services) is left out: the host and path say where it talks to.
		host: c.type === "api" ? c.base_url.replace(/\/+$/, "") : c.url.replace(/^https?:\/\//, "").replace(/[?#].*$/, ""),
		...(ref ? { keychain: { service: ref.service, account: ref.account } } : {}),
		slots: st.slots,
		status,
		...(missing ? { missing } : {}),
		...(st.connected !== undefined ? { connected: st.connected, needs_consent: st.needs_consent } : {}),
		...(c.auth.kind === "oauth2_code" ? { connect: redirect && isLoopback(redirect.hostname) ? "studio" : !redirect ? "home" : "anywhere" } : {}),
		held_by,
		...(c.type === "mcp" ? { grants: rt.grantRows(c.name) } : {}),
		definition: definitionOf(c),
		...(whyNot ? { editable: false, why_not: whyNot } : { editable: true }),
		// The plugin that added it (its Settings tab lists it), or null for one added on the MCP & APIs tab or by hand in the file.
		plugin: rt.appPluginOf(c.name) ?? null,
		last_used: sum?.last_used ?? null,
		last_error: sum?.last_error ? { at: sum.last_error.at, persona: sum.last_error.persona, via: sum.last_error.via, error: ownerError(sum.last_error) } : null,
		last_set: sum?.last_set ?? null,
		last_change: sum?.last_change ?? null,
	};
}

const SLOT_NAMES: Slot[] = ["secret", "client_secret", "refresh_token"];
/** A body for a secret is `{value}` and a little JSON around it. */
const SECRET_BODY_MAX = 16 * 1024;
/** The file store takes a value of 64 KB, which JSON escaping can double. */
const SECRET_BODY_MAX_FILE = 144 * 1024;
/** A definition and its name: at most this many bytes. */
const APP_BODY_MAX = 64 * 1024;
/** The largest body a plugin's open route takes (PluginService.open). */
const OPEN_BODY_MAX = 1024 * 1024;
/** Keychain operations the Settings page may start in a window: each spawns `security`, and it can prompt on screen. */
const SECRET_OPS = 20;
/** How long a secret's body may take to arrive: the lock is claimed only after it, so a stalled client holds nothing. */
const SECRET_READ_MS = 10_000;
const SECRET_WINDOW_MS = 10 * 60_000;

/** What the owner is told when the Keychain fails, by the failure's kind. Fixed sentences: never `security`'s text, never a message, never the value. */
const KEYCHAIN_SAYS: Record<KeychainError["kind"], [number, (name: string, slot: string) => string]> = {
	too_long: [413, () => "Too long for the Keychain store (about 1.4 KB at most). Nothing was changed."],
	locked: [503, () => "The login Keychain is locked. Unlock it on the computer bots runs on and try again. Nothing was changed."],
	timeout: [504, () => "The Keychain did not answer in 10 seconds, so the change probably did not happen. Reload to check, allow any prompt on the computer bots runs on, and try again."],
	mismatch: [500, () => "The Keychain did not read back what was written. Set it again."],
	failed: [500, () => "The Keychain refused the change. Unlock it and allow any prompt on the computer bots runs on, then try again. Nothing was changed."],
};

/** The same, where the secret store is the encrypted files of src/secret-file.ts (Linux). Fixed sentences too. */
const FILE_SAYS: Record<KeychainError["kind"], [number, (name: string, slot: string) => string]> = {
	too_long: [413, () => "Too long for the secret store (64 KB at most). Nothing was changed."],
	locked: [500, () => FILE_FAILED],
	timeout: [500, () => FILE_FAILED],
	mismatch: [500, () => "The secret store did not read back what was written. Set it again."],
	failed: [500, () => FILE_FAILED],
};
const FILE_FAILED = "The secret store under ~/.config/bots could not be changed. Check that the folder is yours and not readable by others, then try again. Nothing was changed.";

/** What the callback page says when a sign-in fails: a fixed sentence per cause, naming the next step, never the provider's words. */
function consentFailureText(reason: string | undefined, file = false): string {
	switch (reason) {
		case "state":
			return "This sign-in link has expired or was already used. Close this tab and press Connect on the Apps page again.";
		case "client_secret":
			return "The client secret is not set. Set the client secret on the Apps page, then press Connect there.";
		case "no_refresh":
			return "The provider sent no refresh token, so nothing was connected. Its scopes may need offline access: check the app's definition, then press Connect on the Apps page again.";
		case "provider":
			return "The provider did not accept the sign-in, so nothing was connected. Press Connect on the Apps page to try again; if it keeps failing, the client id or secret may be wrong.";
		case "store":
			return file
				? "The refresh token could not be saved to the secret store under ~/.config/bots. Check that the folder is yours and not readable by others, then press Connect on the Apps page again."
				: "The refresh token could not be saved to the Keychain. Unlock it on the computer bots runs on, then press Connect on the Apps page again.";
		case "changing":
			return "The refresh token was being changed on the Apps page at the same time, so nothing was connected. Press Connect on the Apps page again.";
		default:
			return "Could not connect. Close this tab and try again from the Apps page.";
	}
}

/** Binds the port first, so a second process (or the Rust daemon) fails fast; routes answer 503 until attached. */
/** What the Settings routes may do that only the process that started the server can: ask it to end so its supervisor starts it again. */
/** How long a sign-in code of `bots open` works. */
export const SIGNIN_MS = 120_000;

export type ListenOpts = SettingsHooks & { /** Tests: the push service and how often the approval count is read (src/push.ts). */ push?: { fetch?: typeof fetch; everyMs?: number }; plugins?: PluginWebOpts; /** Tests: MCP discovery and client registration without the network (src/mcp-discover.ts). */ mcp?: { discover?: (url: string) => Promise<Look>; register?: typeof register; probe?: (url: string, headers: Record<string, string>) => Promise<Probe> }; /** Tests: GitHub without the network, for a persona import (src/persona-share.ts). */ share?: { fetch?: typeof fetch } };

/** The largest body of POST /api/personas/import: a zip of MAX_ZIP in base64, with room. */
const IMPORT_BODY_MAX = 4 * 1024 * 1024;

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
	let listing: Promise<{ connections: unknown[]; version: string }> | undefined;
	// One Keychain write at a time, and at most SECRET_OPS in a window, counted on the runtime's clock.
	let writing = false;
	const opsAt: number[] = [];
	const settings = settingsWrites({ config, hooks: opts, token, json, readRaw, fromOwnerDevice });
	const deps = opts.mcp ?? {};
	const streams = new Set<Res>();
	const server = http.createServer((req, res) => {
		void handle(req, res).catch((err) => {
			if (!res.headersSent) error(res, 500, String((err as Error).message ?? err));
			else res.end();
		});
	});

	async function secretChange(r: Runtime, req: http.IncomingMessage, res: Res, method: string, rawName: string, rawSlot: string): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const refuse = (status: number, message: string) => reply(status, { error: message });
		let name = "";
		let slot = "";
		try {
			name = decodeURIComponent(rawName);
			slot = decodeURIComponent(rawSlot);
		} catch {}
		try {
			if (!CONN_NAME.test(name) || !SLOT_NAMES.includes(slot as Slot)) return refuse(400, "A connection name is lowercase letters, digits, - and _; a slot is secret, client_secret or refresh_token.");
			const c = r.broker.get(name);
			if (!c) return r.broker.config.invalid.has(name) ? refuse(409, `${name} is invalid: ${escapeControls(r.broker.config.invalid.get(name)!)}. Fix it in ${r.broker.config.file}, then restart.`) : refuse(404, `No connection ${name}.`);
			const own = ownItemSentence(c);
			if (own) return refuse(409, own);
			const slots = slotsOf(c);
			if (!slots.includes(slot as Slot)) return refuse(400, `${name} has no slot ${slot}; its slots: ${slots.join(", ") || "none"}.`);
			const set = method === "POST";
			if (set && !fromOwnerDevice(config, req)) return refuse(403, `Secrets are set from the computer bots runs on or your own devices on its tailnet: open http://127.0.0.1:${config.port}/#/settings/apps there.`);
			if (set && (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return refuse(415, "The request must be JSON.");
			let value = "";
			if (set) {
				let raw: Buffer;
				try {
					raw = await readRaw(req, r.broker.store.kind === "file" ? SECRET_BODY_MAX_FILE : SECRET_BODY_MAX, SECRET_READ_MS);
				} catch (err) {
					return (err as { status?: number }).status === 408 ? refuse(408, "The request body did not arrive in time.") : refuse(413, "The request is too large.");
				}
				let body: unknown;
				try {
					body = JSON.parse(raw.toString("utf8"));
				} catch {
					return refuse(400, "The body is not valid JSON.");
				}
				const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
				const v = (body as { value?: unknown } | null)?.value;
				if (keys.length !== 1 || keys[0] !== "value" || typeof v !== "string" || !v) return refuse(400, 'The body must be {"value": "..."} with the secret as text.');
				if (/[\0-\x1f\x7f]/.test(v) || v !== v.trim()) return refuse(400, "The value has a control character or a space at either end. Nothing was changed.");
				if (ctEq(v, token)) return refuse(400, "That is this page's own access token, not a secret for the connection. Nothing was changed.");
				value = v;
			}
			const out = await secretApply(r, c, name, slot as Slot, set, value, "settings");
			return reply(out.status, out.body);
		} catch (err) {
			// Nothing of the error is passed on: it could quote the request.
			r.log(`WARN connection ${name} ${slot} from settings: ${(err as Error).name}`);
			return refuse(500, "Something went wrong on the server. Nothing was changed that the page can confirm; reload it.");
		}
	}

	/** The write itself, after the request is read: the Apps page's (`via` settings) or a plugin's for one of its apps. `c` is the definition the request was for. */
	async function secretApply(r: Runtime, c: Connection, name: string, slot: Slot, set: boolean, value: string, via: string): Promise<{ status: number; body: Record<string, unknown> }> {
		const reply = (status: number, body: Record<string, unknown>) => ({ status, body });
		const refuse = (status: number, message: string) => reply(status, { error: message });
		try {
			// The limit and the lock are checked and claimed in one step, after the body is read: no await between them.
			const now = r.now();
			while (opsAt.length && opsAt[0] <= now - SECRET_WINDOW_MS) opsAt.shift();
			// A sign-in writing this refresh token holds the broker's barrier: two writers of one item, in an unknown order, would
			// leave the Keychain with either.
			const busy = writing || (slot === "refresh_token" && r.broker.isChanging(name));
			if (busy || opsAt.length >= SECRET_OPS) {
				const what = r.broker.store.kind === "file" ? "secret store" : "Keychain";
				return refuse(429, busy ? `Another change is waiting on the ${what}. Try again in a moment.` : `Too many ${what} changes in ten minutes. Try again later.`);
			}
			// The definition read before the body arrived may be gone, or made again under the name: the secret is for the one it was sent for.
			if (r.broker.get(name) !== c) return refuse(409, `${name} changed while the request was on its way. Reload the page and try again. Nothing was changed.`);
			writing = true;
			opsAt.push(now);
			const t0 = Date.now();
			const action = set ? "set" : "delete";
			let deleted: boolean | undefined;
			let undo: (() => void) | undefined;
			let before: string | null | undefined;
			try {
				// A refresh token is forgotten before the write too, and no refresh may start until the change is over: one that
				// read the old token from the Keychain would write its rotated token after the change. It is the only slot that
				// needs it; another is forgotten once the write is done, so a refused change leaves the broker working with what
				// it held.
				if (slot === "refresh_token") {
					undo = r.broker.forget(name, slot, true);
					// What the Keychain holds now, to tell a refused write from one that landed; null when it cannot be read.
					before = await r.broker.store.get(name, slot).catch(() => null);
				}
				if (set) await r.broker.store.set(name, slot as Slot, value);
				else deleted = await r.broker.store.delete(name, slot as Slot);
				r.broker.forget(name, slot as Slot);
			} catch (err) {
				const says = r.broker.store.kind === "file" ? FILE_SAYS : KEYCHAIN_SAYS;
				const kind = (err as KeychainError).kind in says ? (err as KeychainError).kind : "failed";
				if (kind === "timeout" || kind === "mismatch") {
					// The changed slot's state in the Keychain is unknown: the broker holds nothing of it, so the next request reads it.
					// Another slot is left alone, so an unsaved rotated refresh token and a rotation under way are not dropped.
					r.broker.forget(name, slot as Slot);
					listing = undefined;
				} else if (undo) {
					// Nothing changed, if the Keychain still reads as it did (or cannot be read). `security`'s exit status is not proof
					// that a write did not land: when it landed, the broker reads the Keychain and the old token is not put back.
					const now = await r.broker.store.get(name, slot as Slot).catch(() => null);
					if (kind === "too_long" || now === null || now === before) undo();
				}
				r.broker.auditUi({ connection: name, slot: slot as Slot, action, ok: false, ms: Date.now() - t0, error: kind });
				r.log(`WARN connection ${name} ${slot} ${action} from ${via} failed: ${kind}`);
				const [status, say] = says[kind];
				return refuse(status, say(name, slot));
			} finally {
				// Only the refresh token's change took the barrier; another slot's must not release a sign-in's.
				if (slot === "refresh_token") r.broker.settle(name);
				writing = false;
			}
			// A listing under way began before the write: a later one must not join it.
			listing = undefined;
			r.broker.auditUi({ connection: name, slot: slot as Slot, action, ok: true, ms: Date.now() - t0 });
			r.log(`INFO connection ${name} ${slot} ${action} from ${via}`);
			r.bus.emitBots("connection.changed", null, null, { name, slot, action });
			const connection = await connectionJson(r, c, auditSummary(r.house.runsDir()));
			return reply(200, { ok: true, name, slot, ...(set ? {} : { deleted }), connection });
		} catch (err) {
			r.log(`WARN connection ${name} ${slot} from ${via}: ${(err as Error).name}`);
			return refuse(500, "Something went wrong on the server. Nothing was changed that the page can confirm; reload it.");
		}
	}

	/**
	 * What a plugin that adds apps gets (src/plugin-api.ts PluginApps, PluginSecret): its apps changed through the page's own code, and one
	 * secret of its own in the house's store under its name. The name is a connection name no app can have while the plugin is loaded.
	 */
	function pluginApps(r: Runtime, plugin: string): { apps: PluginApps; secret: PluginSecret } {
		const answer = (o: { status: number; body: Record<string, unknown> }): PluginAppAnswer => (o.status < 300 ? { ok: true } : { ok: false, status: o.status, error: String(o.body.error ?? "refused") });
		const mine = (name: string) => name.startsWith(`${plugin}-`);
		const valueProblem = (v: string) => (!v || /[\0-\x1f\x7f]/.test(v) || v !== v.trim() ? "The value is empty, or has a control character or a space at either end." : ctEq(v, token) ? "That is this page's own access token." : undefined);
		const setSecret = async (name: string, value: string): Promise<PluginAppAnswer> => {
			const c = r.broker.get(name);
			if (!mine(name) || !c) return { ok: false, status: 404, error: `No app ${name} of ${plugin}.` };
			const bad = valueProblem(value);
			if (bad) return { ok: false, status: 400, error: bad };
			listing = undefined;
			return answer(await secretApply(r, c, name, "secret", true, value, `plugin ${plugin}`));
		};
		return {
			apps: Object.freeze({
				list: () => [...r.broker.config.connections.values()].filter((c) => mine(c.name)).map((c) => ({ name: c.name, type: c.type })),
				define: async (name: string, definition: unknown, secret?: string) => {
					if (!mine(name)) return { ok: false as const, status: 400, error: `A plugin adds only apps whose names start with ${plugin}-.` };
					if (secret !== undefined && valueProblem(secret)) return { ok: false as const, status: 400, error: valueProblem(secret)! };
					const out = answer(await appApply(r, "define", name, definition, r.connectionsHash, { plugin }));
					listing = undefined;
					if (!out.ok || secret === undefined) return out;
					const set = await setSecret(name, secret);
					return set.ok ? set : { ok: false as const, status: set.status, error: `${name} is added, but its secret was not stored: ${set.error}` };
				},
				undefine: async (name: string, opts?: { release?: boolean }) => {
					if (!mine(name)) return { ok: false as const, status: 400, error: `A plugin removes only apps whose names start with ${plugin}-.` };
					const out = answer(await appApply(r, "undefine", name, undefined, r.connectionsHash, { plugin }, opts?.release === true));
					listing = undefined;
					return out;
				},
				setSecret,
			}),
			secret: Object.freeze({
				get: () => r.broker.store.get(plugin, "secret"),
				set: async (value: string) => {
					const bad = valueProblem(value);
					if (bad) throw new Error(bad);
					try {
						await r.broker.store.set(plugin, "secret", value);
					} catch (err) {
						// The page's own sentence for the store's failure, never `security`'s text.
						const says = r.broker.store.kind === "file" ? FILE_SAYS : KEYCHAIN_SAYS;
						const kind = (err as KeychainError).kind in says ? (err as KeychainError).kind : "failed";
						r.log(`WARN plugin ${plugin}: its secret was not stored: ${kind}`);
						throw new Error(says[kind][1](plugin, "secret"));
					}
				},
				delete: () => r.broker.store.delete(plugin, "secret"),
			}),
		};
	}

	/**
	 * Adds or deletes one connection from the Apps page. Same guards as a secret (bearer token, this Mac's own browser, one
	 * change at a time, Keychain operations counted), a body of at most 64 KB, and a `version` that must be the file as bots
	 * loaded it. The order of a delete: pending sign-ins cancelled and the refresh in flight awaited, the file written, the
	 * definition swapped out, then the Keychain items deleted (a leftover is harmless: a create clears it).
	 */
	async function appChange(r: Runtime, req: http.IncomingMessage, res: Res, action: "define" | "undefine", rawName: string): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const refuse = (status: number, message: string) => reply(status, { error: message });
		let name = "";
		try {
			name = decodeURIComponent(rawName);
		} catch {}
		try {
			if (!fromOwnerDevice(config, req)) return refuse(403, `Apps are added and removed from the computer bots runs on or your own devices on its tailnet: open http://127.0.0.1:${config.port}/#/settings/apps there.`);
			if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return refuse(415, "The request must be JSON.");
			let raw: Buffer;
			try {
				raw = await readRaw(req, APP_BODY_MAX, SECRET_READ_MS);
			} catch (err) {
				return (err as { status?: number }).status === 408 ? refuse(408, "The request body did not arrive in time.") : refuse(413, "The request is too large.");
			}
			let body: unknown;
			try {
				body = JSON.parse(raw.toString("utf8"));
			} catch {
				return refuse(400, "The body is not valid JSON.");
			}
			const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
			const b = (body ?? {}) as { name?: unknown; definition?: unknown; version?: unknown; release?: unknown };
			const want = action === "define" ? ["name", "definition", "version"] : ["version", ...(keys.includes("release") ? ["release"] : [])];
			if (keys.length !== want.length || !want.every((k) => keys.includes(k)) || typeof b.version !== "string" || (b.release !== undefined && typeof b.release !== "boolean"))
				return refuse(400, `The body must be {${want.map((k) => `"${k}": ...`).join(", ")}}.`);
			if (action === "define") {
				if (typeof b.name !== "string") return refuse(400, "The name must be text.");
				name = b.name;
			}
			const out = await appApply(r, action, name, b.definition, b.version, "page", b.release === true);
			return reply(out.status, out.body);
		} catch (err) {
			// Nothing of the error is passed on: it could quote the request.
			r.log(`WARN connection ${name} ${action} from apps: ${(err as Error).name}`);
			return refuse(500, "Something went wrong on the server. Reload the page to see what changed.");
		}
	}

	/** A JSON body of the Apps page with exactly the keys `want` (and any of `may`), or the refusal already sent. */
	async function appBody(req: http.IncomingMessage, res: Res, want: readonly string[], may: readonly string[] = []): Promise<Record<string, unknown> | undefined> {
		const refuse = (status: number, message: string) => void json(res, status, { error: message }, { "cache-control": "no-store" });
		if (!fromOwnerDevice(config, req)) return refuse(403, `Apps are added from the computer bots runs on or your own devices on its tailnet: open http://127.0.0.1:${config.port}/#/settings/apps there.`);
		if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return refuse(415, "The request must be JSON.");
		let raw: Buffer;
		try {
			raw = await readRaw(req, APP_BODY_MAX, SECRET_READ_MS);
		} catch (err) {
			return (err as { status?: number }).status === 408 ? refuse(408, "The request body did not arrive in time.") : refuse(413, "The request is too large.");
		}
		let body: unknown;
		try {
			body = JSON.parse(raw.toString("utf8"));
		} catch {
			return refuse(400, "The body is not valid JSON.");
		}
		const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
		const keys = b ? Object.keys(b) : [];
		if (!b || !want.every((k) => keys.includes(k)) || keys.some((k) => !want.includes(k) && !may.includes(k))) return refuse(400, `The body must be {${want.map((k) => `"${k}": ...`).join(", ")}}.`);
		return b;
	}

	/** What discovery found, as the Add form reads it: never a token, and the provider's addresses only by host. */
	const lookView = (found: Look) =>
		found.kind === "oauth"
			? { kind: "oauth", url: found.url, register: found.register, provider: new URL(found.oauth.authorize_url).host, scopes: found.oauth.scopes, pkce: found.oauth.pkce }
			: found.kind === "failed"
				? { kind: "failed", url: found.url, why: escapeControls(found.why) }
				: found.kind === "none"
					? { kind: "none", url: found.url, ...(found.server ? { server: Object.fromEntries(Object.entries(found.server).map(([k, v]) => [k, escapeControls(v ?? "")])) } : {}) }
					: { kind: "token", url: found.url, scheme: found.scheme ?? null };

	/**
	 * POST /api/connections/mcp {name, url, description, version, client_id?, confidential?, use_token?}: adds an MCP server by its address. Discovery runs
	 * again here (the page's answer is never trusted), the provider registers bots as a client where it can, and the app is defined through the
	 * page's own code. A client secret the provider issued goes to the store; a token the owner types and the sign-in follow on the page.
	 */
	async function mcpAdd(r: Runtime, req: http.IncomingMessage, res: Res): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const b = await appBody(req, res, ["name", "url", "description", "version"], ["client_id", "confidential", "use_token"]);
		if (!b) return;
		const { name, url, description, version } = b;
		if (typeof name !== "string" || typeof url !== "string" || typeof description !== "string" || typeof version !== "string") return reply(400, { error: "The name, address, description and version are text." });
		if (b.client_id !== undefined && (typeof b.client_id !== "string" || !b.client_id.trim() || /[\0-\x1f\x7f]/.test(b.client_id) || b.client_id.length > 500)) return reply(400, { error: "The client id is one line of text." });
		if ((b.confidential !== undefined && typeof b.confidential !== "boolean") || (b.use_token !== undefined && typeof b.use_token !== "boolean")) return reply(400, { error: "confidential and use_token are true or false." });
		if (!CONN_NAME.test(name)) return reply(400, { error: "A name is lowercase letters, digits, - and _, at most 32." });
		if (r.broker.get(name) || r.reserved.has(name)) return reply(409, { error: `There is already an app called ${name}.` });
		const seen = await (deps.discover ?? look)(url);
		if (seen.kind === "failed") return reply(422, { error: escapeControls(seen.why), found: lookView(seen) });
		// A server with a sign-in may take a personal token instead (GitHub's does): the owner's choice, sent as the bearer.
		const found: Exclude<Look, { kind: "failed" }> = b.use_token === true && seen.kind === "oauth" ? { kind: "token", url: seen.url } : seen;
		let client: Registered | undefined;
		let loopbackOnly: string | undefined;
		if (found.kind === "oauth") {
			if (typeof b.client_id === "string") client = { client_id: b.client_id.trim(), token_auth: b.confidential ? "post" : "none" };
			else if (!found.register) return reply(422, { error: "This server's sign-in does not let bots register itself. Register a client with the provider (redirect addresses below), then type its client id.", found: lookView(found), redirects: callbackUrls(config) });
			else {
				const all = callbackUrls(config);
				try {
					client = await (deps.register ?? register)(found.oauth, all, name);
				} catch (err) {
					// A provider that lets clients come back only to its own list and this computer (fewer.photos: claude.ai, claude.com, loopback)
					// refuses the tailnet address: register again with this computer's alone, and pin the app to it, so Connect says where to go.
					if (!(refusedRedirect(err) && all.length > 1)) return reply(502, { error: escapeControls((err as Error).message), found: lookView(found) });
					try {
						client = await (deps.register ?? register)(found.oauth, all.slice(0, 1), name);
						loopbackOnly = all[0];
					} catch (again) {
						return reply(502, { error: escapeControls((again as Error).message), found: lookView(found) });
					}
				}
			}
		}
		const def = mcpDefinition(found, description.trim(), client);
		if (loopbackOnly) (def.auth as Record<string, unknown>).redirect_uri = loopbackOnly;
		const out = await appApply(r, "define", name, def, version, "page");
		if (out.status >= 300) return reply(out.status, out.body);
		let secretError: string | undefined;
		if (client?.client_secret) {
			const c = r.broker.get(name);
			const set = c ? await secretApply(r, c, name, "client_secret", true, client.client_secret, "ui") : { status: 500, body: { error: "the app is gone" } };
			if (set.status >= 300) secretError = `${name} is added, but the client secret the provider issued was not stored: ${String(set.body.error ?? "refused")} Delete the app and add it again.`;
		}
		listing = undefined;
		// A provider that took only the loopback address still connects from the owner's other device: Connect asks for the address pasted back.
		const next = found.kind === "none" ? "ready" : found.kind === "token" ? "secret" : client?.token_auth !== "none" && !client?.client_secret ? "client_secret" : "connect";
		return reply(201, { connection: name, version: r.connectionsHash, kind: found.kind, next, ...(secretError ? { error: secretError } : {}) });
	}

	/**
	 * POST /api/connections/paste {text, version, name?, description?, secret?}: adds an MCP server from what the owner pasted (an address, a
	 * `claude mcp add` line or a JSON block, src/mcp-paste.ts). One with no header goes on to discovery (`next: look`), which finds its sign-in.
	 * One with a header is tried first, a full handshake with that header, and only a server that answered is written: the app through the
	 * page's own code, the header's value to the store as its secret, never to the file. `name` and `secret` are the owner's fixes in place
	 * (`fix: name` for a name that is taken, `fix: key` for a placeholder or a key the server refused).
	 */
	async function mcpPaste(r: Runtime, req: http.IncomingMessage, res: Res): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const b = await appBody(req, res, ["text", "version"], ["name", "description", "secret"]);
		if (!b) return;
		if (typeof b.text !== "string" || typeof b.version !== "string") return reply(400, { error: "The text and version are text." });
		for (const k of ["name", "description", "secret"] as const) if (b[k] !== undefined && typeof b[k] !== "string") return reply(400, { error: `The ${k} is text.` });
		const p = parsePaste(b.text);
		if (!p.ok) return reply(400, { error: escapeControls(p.error) });
		const s = p.server;
		const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : s.name;
		const description = typeof b.description === "string" ? b.description.trim() : (s.description ?? "");
		const found = { name, url: s.url, description, header: s.header?.name ?? null };
		if (!CONN_NAME.test(name)) return reply(400, { error: "A name is lowercase letters, digits, - and _, at most 32.", fix: "name", found });
		if (r.broker.get(name) || r.broker.config.invalid.has(name) || r.reserved.has(name)) return reply(409, { error: `There is already an app called ${name}. Pick another name.`, fix: "name", found });
		// No header: the address alone, and discovery (POST /api/connections/look) finds whether it needs a sign-in or a token.
		if (!s.header) return reply(200, { next: "look", found });
		const typed = typeof b.secret === "string" ? b.secret : undefined;
		if (typed === undefined && p.placeholder) return reply(422, { error: `The value of ${s.header.name} is a placeholder (${escapeControls(p.placeholder).slice(0, 40)}), not a key. Type the real key below.`, fix: "key", found });
		const secret = typed ?? credentialOf(s.header).secret;
		if (!secret || /[\0-\x1f\x7f]/.test(secret) || secret !== secret.trim()) return reply(400, { error: "The key is empty, or has a control character or a space at either end. Nothing was changed.", fix: "key", found });
		if (ctEq(secret, token)) return reply(400, { error: "That is this page's own access token, not the server's key. Nothing was changed.", fix: "key", found });
		if (Buffer.byteLength(secret) > (r.broker.store.kind === "file" ? 65536 : 1400)) return reply(400, { error: `The key is too long for the ${r.broker.store.kind === "file" ? "secret store (64 KB at most)" : "Keychain (about 1.4 KB at most)"}. Nothing was changed.`, found });
		const def = pasteDefinition(s, description);
		const problem = uiDefinitionProblem(name, def, (h) => config.allowedHosts.includes(h));
		if (problem) return reply(400, { error: escapeControls(problem), found });
		const tried = await (deps.probe ?? probe)(s.url, headerWith(s.header, secret));
		if (!tried.ok) return reply(422, { error: tried.why, ...(tried.status === 401 || tried.status === 403 ? { fix: "key" } : {}), found });
		const out = await appApply(r, "define", name, def, b.version, "page");
		if (out.status >= 300) return reply(out.status, { ...out.body, found });
		const c = r.broker.get(name);
		const set = c ? await secretApply(r, c, name, "secret", true, secret, "ui") : { status: 500, body: { error: "the app is gone" } };
		listing = undefined;
		const error = set.status >= 300 ? `${name} is added, but its key was not stored: ${String(set.body.error ?? "refused")} Set it on its row.` : undefined;
		return reply(201, { connection: name, version: r.connectionsHash, tools: tried.tools, ...(error ? { error } : {}) });
	}

	/**
	 * The change itself, after the request is read: the Apps page's (`by` page) and a plugin's (`by` its name, for an app named `<plugin>-...`).
	 * Same rules and the same lock either way; a name a plugin keeps for its own apps is refused to the page.
	 */
	const byWords = (by: "page" | { plugin: string } | { card: string }) => (by === "page" ? "apps" : "plugin" in by ? `plugin ${by.plugin}` : `card ${by.card}`);

	/**
	 * POST /api/connections/from-card {card, version}: the Add of a git card. The definition is built here from the pending card (never
	 * from the page), with its `shell` field, and written through the Apps page's own code; the token follows on the secret route.
	 */
	async function gitFromCard(r: Runtime, req: http.IncomingMessage, res: Res): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const b = await appBody(req, res, ["card", "version"]);
		if (!b) return;
		if (typeof b.card !== "string" || typeof b.version !== "string") return reply(400, { error: 'The body must be {"card": "...", "version": "..."}.' });
		const card = pendingGitCard(r.house, b.card);
		if (typeof card === "string") return reply(409, { error: card });
		const known = r.broker.get(card.name);
		// Added already (a second press, or a reload after the token failed): the card goes on to its token.
		if (known) return matchesCard(known, card) ? reply(200, { already: true, version: r.connectionsHash }) : reply(409, { error: `There is already a connection called ${card.name} that is not the one the card asks for.` });
		const out = await appApply(r, "define", card.name, gitDefinition(card), b.version, { card: card.id });
		return reply(out.status, out.body);
	}

	async function appApply(r: Runtime, action: "define" | "undefine", name: string, definition: unknown, version: string, by: "page" | { plugin: string } | { card: string }, release = false): Promise<{ status: number; body: Record<string, unknown> }> {
		const reply = (status: number, body: Record<string, unknown>) => ({ status, body });
		const refuse = (status: number, message: string) => reply(status, { error: message });
		try {
			if (!CONN_NAME.test(name)) return refuse(400, "A name is lowercase letters, digits, - and _, at most 32.");
			// A plugin that adds apps keeps its name and `<name>-...` for them: the page may delete one, and adds none there.
			const keeper = r.appPluginOf(name);
			const fromPlugin = typeof by === "object" && "plugin" in by ? by.plugin : undefined;
			if (fromPlugin === undefined ? keeper && action === "define" : keeper !== fromPlugin) return refuse(409, fromPlugin === undefined ? `The plugin ${keeper} keeps names that start with ${keeper} for the apps it adds. Pick another name.` : `A plugin adds only apps whose names start with its own name and a -.`);
			let parsed: Connection | undefined;
			if (action === "define") {
				// Only a git card's definition, which the server built from the card, may carry `shell`.
				const problem = uiDefinitionProblem(name, definition, (h) => config.allowedHosts.includes(h), { shell: typeof by === "object" && "card" in by });
				if (problem) return refuse(400, escapeControls(problem));
				parsed = parseConnection(name, definition);
			}
			// The limit and the lock are checked and claimed in one step, after the body is read: no await between them.
			const now = r.now();
			while (opsAt.length && opsAt[0] <= now - SECRET_WINDOW_MS) opsAt.shift();
			if (writing || opsAt.length >= SECRET_OPS) return refuse(429, writing ? "Another change is waiting. Try again in a moment." : "Too many Keychain changes in ten minutes. Try again later.");
			writing = true;
			const t0 = Date.now();
			const audit = (ok: boolean, why?: string) => r.broker.auditChange({ connection: name, action, ok, ms: Date.now() - t0, ...(why ? { error: why } : {}) });
			try {
				if (!r.connectionsFile) return refuse(409, "This server was given its definitions and has no file the page can write.");
				if (version !== r.connectionsHash) return refuse(409, "The list is out of date. Reload the page and try again.");
				const known = r.broker.get(name);
				let released: string[] = [];
				if (action === "define") {
					if (known || r.broker.config.invalid.has(name)) return refuse(409, `There is already an app called ${name}.`);
					if (r.reserved.has(name)) return refuse(409, `A server in mcp.json already has the name ${name}. Pick another name; one that replaces it is written in the file by hand.`);
					const taken = r.pluginToolOf(name);
					if (taken) return refuse(409, `A plugin has a tool called ${taken}, and an app called ${name} would take that name for its own tools. Pick another name.`);
					// Items an earlier app of this name left in the Keychain are not this one's: cleared before anything is written.
					for (const slot of SLOT_NAMES) {
						try {
							if (await r.broker.store.delete(name, slot)) opsAt.push(r.now());
						} catch (err) {
							const says = r.broker.store.kind === "file" ? FILE_SAYS : KEYCHAIN_SAYS;
							const kind = (err as KeychainError).kind in says ? (err as KeychainError).kind : "failed";
							audit(false, kind);
							r.log(`WARN connection ${name} define from apps failed: ${kind}`);
							const [status, say] = says[kind];
							return refuse(status, say(name, slot));
						}
					}
				} else {
					if (!known) return r.broker.config.invalid.has(name) ? refuse(409, `${name} is invalid and is fixed or removed in the file by hand.`) : refuse(404, `There is no app called ${name}.`);
					const why = notEditable(r, known);
					if (why) return refuse(409, why);
					// With `release` (the owner confirmed a delete that takes it from the bots) each persona holding it through bots.mcp loses it
					// first, by the Apps page's switch. Held first, so a refused delete leaves an open sign-in alone; checked again after the wait,
					// because a grant may have been approved while it lasted.
					const freed = release ? r.releaseConnection(name) : { released: [], refused: [] };
					if (freed.released.length) {
						released = freed.released;
						listing = undefined;
					}
					let held = r.connectionHolders(name);
					if (!held.length) {
						await r.broker.quiesce(name);
						held = r.connectionHolders(name);
					}
					if (held.length) {
						const took = freed.released.length ? `It was taken from ${freed.released.join(", ")}, but ` : "";
						const why = freed.refused.length ? ` ${freed.refused[0]}` : "";
						return refuse(409, `${took}${name} is held by ${held.join(", ")}${release ? " in a way only Admin changes (a per-operation or shell grant, or a proposal waiting on Approvals)" : ""}. Ask Admin to take it from ${held.length === 1 ? "that persona" : "those personas"} first, then delete it.${why}`);
					}
				}
				let hash: string;
				try {
					hash = writeConnection(r.connectionsFile, version, name, action === "define" ? definition : undefined, { log: r.log });
				} catch (err) {
					const kind = err instanceof ConnectionsFileError ? err.kind : "io";
					audit(false, `file_${kind}`);
					r.log(`WARN connection ${name} ${action} from apps: the file was not written (${kind})`);
					if (kind === "stale") return refuse(409, "connections.json was changed outside this page since bots started. Restart bots to load it, then try again.");
					if (kind === "unwritable" && err instanceof ConnectionsFileError) return refuse(409, escapeControls(err.message));
					if (kind === "exists" || kind === "missing") return refuse(409, "The list is out of date. Reload the page and try again.");
					return refuse(500, "connections.json could not be written. Nothing was changed.");
				}
				// From here the file says it, and the running broker follows in one synchronous step.
				r.applyConnection(name, parsed, hash);
				listing = undefined;
				let left: string[] = [];
				if (action === "undefine") {
					for (const slot of SLOT_NAMES) {
						try {
							if (await r.broker.store.delete(name, slot)) opsAt.push(r.now());
						} catch {
							left.push(slot);
						}
					}
				}
				audit(true, left.length ? "keychain_left" : undefined);
				r.log(`INFO connection ${name} ${action} from ${byWords(by)}${left.length ? ` (Keychain items left: ${left.join(", ")})` : ""}`);
				r.bus.emitBots("connection.changed", null, null, { name, action });
				if (action === "define") return reply(201, { connection: await connectionJson(r, parsed!, auditSummary(r.house.runsDir())), version: hash });
				return reply(200, { version: hash, ...(left.length ? { keychain_left: left } : {}), ...(released.length ? { released } : {}) });
			} finally {
				writing = false;
			}
		} catch (err) {
			r.log(`WARN connection ${name} ${action} from ${byWords(by)}: ${(err as Error).name}`);
			return refuse(500, "Something went wrong on the server. Reload the page to see what changed.");
		}
	}

	/** A provider's answer to a sign-in (its redirect, or pasted back): one of our own sentences, never an echo of the query. The state decides. */
	async function finishSignIn(q: URLSearchParams): Promise<{ ok: boolean; body: string; name?: string }> {
		const r = rt!;
		const [state, code, denied] = [q.get("state") ?? "", q.get("code") ?? "", q.get("error")];
		if (denied) return { ok: false, body: denied === "access_denied" ? "Access was denied. Nothing was connected." : "The provider refused the sign-in, so nothing was connected. Close this tab and press Connect on the Apps page to try again." };
		if (!state || !code) return { ok: false, body: "Could not connect. Close this tab and try again from the Apps page." };
		try {
			const name = await r.broker.finishConsent(state, code);
			// A listing under way began before the sign-in: a later one must not join it.
			listing = undefined;
			r.bus.emitBots("connection.changed", null, null, { name, action: "connected" });
			return { ok: true, name, body: `Connected ${name.replace(/[^a-z0-9_-]/g, "")}. You can close this tab.` };
		} catch (err) {
			r.log(`WARN oauth callback: ${String((err as Error).message).slice(0, 200)}`);
			return { ok: false, body: consentFailureText((err as { reason?: string }).reason, r.broker.store.kind === "file") };
		}
	}

	/** The one-time codes of `bots open`, each with when it stops working. */
	const codes = new Map<string, number>();

	/** POST /api/signin {code}: the token, for a code from /api/signin/code that has not been used or expired, to this computer's own browser only. */
	async function signIn(req: http.IncomingMessage, res: Res): Promise<void> {
		const headers = { "cache-control": "no-store" };
		if (!fromThisMac(config, req)) return json(res, 403, { error: `A sign-in link works only in a browser on the computer bots runs on (http://127.0.0.1:${config.port}/).` }, headers);
		let code: unknown;
		try {
			code = JSON.parse((await readRaw(req, 1024, 10_000)).toString("utf8"))?.code;
		} catch {
			return json(res, 400, { error: 'The body must be {"code": "..."}.' }, headers);
		}
		const at = typeof code === "string" ? codes.get(code) : undefined;
		if (typeof code === "string") codes.delete(code);
		if (at === undefined || at <= Date.now()) return json(res, 410, { error: "This sign-in link was used already or is too old. Run bots open again." }, headers);
		return json(res, 200, { token }, headers);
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
		const appFile = method === "GET" ? APP_FILES[route] : undefined;
		if (appFile) return sendFile(req, res, path.join(UI_DIR, appFile.file), appFile.type, { "x-content-type-options": "nosniff", ...(appFile.headers ?? {}) });
		// A plugin's open route (PluginService.open) is for another program, an agent's MCP client: the plugin checks who asks. Never a web page's request.
		if (route.startsWith("/plugins/")) {
			if (req.headers.origin !== undefined) return error(res, 403, "this address takes no request from a web page");
			if (!rt || !plugins) return error(res, 503, "starting");
			let body: unknown;
			if (method === "POST") {
				let raw: Buffer;
				try {
					raw = await readRaw(req, OPEN_BODY_MAX, 30_000);
				} catch (err) {
					return error(res, (err as { status?: number }).status ?? 400, (err as Error).message);
				}
				try {
					body = raw.length ? JSON.parse(raw.toString("utf8")) : undefined;
				} catch {
					return error(res, 400, "the body must be JSON");
				}
			}
			if (await plugins.open(req, res, route, body)) return;
			return error(res, 404, "not found");
		}
		const open = method === "GET" && (route === "/" || route === "/api/status" || route === "/oauth/callback" || asset !== undefined || route === "/favicon.ico");
		if (!open) {
			const auth = req.headers.authorization ?? "";
			const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
			if (!ctEq(given, token)) return error(res, 401, "missing or wrong token");
		}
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

		if (method === "GET" && route === "/api/status") return json(res, 200, { ...status(r), build: pageBuild() });

		// POST /api/signin/code {}: a code for `bots open`'s link, good once for SIGNIN_MS. Only the CLI on this computer has the token to ask.
		if (method === "POST" && route === "/api/signin/code") {
			const now = Date.now();
			for (const [c, at] of codes) if (at <= now) codes.delete(c);
			if (codes.size >= 5) return error(res, 429, "Too many sign-in links are waiting. Use one, or wait a minute.");
			const code = randomBytes(24).toString("base64url");
			codes.set(code, now + SIGNIN_MS);
			return json(res, 200, { code, expires_in: SIGNIN_MS / 1000 }, { "cache-control": "no-store" });
		}

		if (method === "GET" && route === "/api/model") return json(res, 200, { configured: r.modelConfigured, ...(r.modelView ?? {}) }, { "cache-control": "no-store" });

		// GET /api/settings: the Settings page, read only: the model (never its key), the plugins and a little of this computer. A plugin's own check runs on each read.
		if (method === "GET" && route === "/api/settings") await settings.ready();
		if (method === "GET" && route === "/api/settings") return json(res, 200, { ...r.settingsSetup(), edit: settings.editView(r, req), update: await settings.updateState(r, false) }, { "cache-control": "no-store" });
		// GET /api/update[?check=1]: what version runs and, when asked, the latest release (src/release.ts). Asking is the owner's press; nothing asks at start.
		if (method === "GET" && route === "/api/update") return json(res, 200, await settings.updateState(r, url.searchParams.get("check") === "1"), { "cache-control": "no-store" });
		if (route.startsWith("/api/settings/") && (await settings.handle(r, req, res, method, route))) return;

		// POST /api/settings/model/check {}: asks the model's server what `config check` asks; the bearer token, a JSON body of at most 1 KB.
		if (method === "POST" && route === "/api/settings/model/check") {
			if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return error(res, 415, "The request must be JSON.");
			try {
				await readRaw(req, 1024, 10_000);
			} catch (err) {
				return (err as { status?: number }).status === 408 ? error(res, 408, "The request body did not arrive in time.") : error(res, 413, "The request is too large.");
			}
			const out = await r.checkModel();
			if (!out) return error(res, 409, "No model is set up yet: choose one with Edit, then Apply and restart.");
			return json(res, 200, out, { "cache-control": "no-store" });
		}

		// The provider's redirect after consent: one fixed page, never an echo of the query. The state alone decides.
		if (method === "GET" && route === "/oauth/callback") {
			const { ok, body } = await finishSignIn(url.searchParams);
			const html = `<!doctype html><meta charset="utf-8"><title>Connection</title><p>${body}</p>`;
			res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff" });
			res.end(html);
			return;
		}

		// What the owner's connections are and whether each is ready, never a value; Connect starts the consent of one that asks for it.
		if (method === "GET" && route === "/api/connections") {
			// Each listing asks the Keychain once per slot: concurrent requests share one.
			const cfg = r.broker.config;
			if (!listing) {
				// The hash is taken with the list, in the same step: the version a page holds is the one its list was made from.
				const mine: Promise<{ connections: unknown[]; version: string }> = (async () => {
					const version = r.connectionsHash;
					const sums = auditSummary(r.house.runsDir());
					return { connections: await Promise.all([...cfg.connections.values()].map((c) => connectionJson(r, c, sums))), version };
				})().finally(() => {
					// A change may have replaced it: only its own is cleared.
					if (listing === mine) listing = undefined;
				});
				listing = mine;
			}
			const { connections, version } = await listing;
			const file = r.connectionsFile ? readConnectionsFile(r.connectionsFile) : undefined;
			const readOnly = !file ? "This server was given its definitions and has no file the page can write." : (file.problem ?? (file.hash !== r.connectionsHash ? "connections.json was changed outside this page since bots started. Restart bots to load it." : undefined));
			return json(
				res,
				200,
				{ connections, invalid: Object.fromEntries(cfg.invalid), version, ...(r.broker.store.kind === "file" ? { store: "file" } : {}), writable: !readOnly, ...(readOnly ? { read_only: escapeControls(readOnly) } : {}), reserved: [...r.reserved].sort(), local: fromThisMac(config, req), here: fromOwnerDevice(config, req), port: config.port, callbacks: callbackUrls(config), machine: os.hostname().replace(/\.local$/, ""), file: cfg.file.replace(os.homedir(), "~"), ...(cfg.error ? { error: cfg.error } : {}) },
				{ "cache-control": "no-store" },
			);
		}
		if (method === "POST" && (m = /^\/api\/connections\/([^/]+)\/connect$/.exec(route))) {
			const name = decodeURIComponent(m[1]);
			const c = r.broker.get(name);
			if (!c || c.auth.kind !== "oauth2_code") return error(res, 404, `no connection ${name} that asks for consent`);
			// The definition's own redirect is used as it is. Else the sign-in comes back to the address this page was opened at: the loopback one
			// on this Mac, the Tailscale Serve name on the owner's device (bots registered both where it registered itself).
			const own = c.auth.redirect_uri && !isLoopback(new URL(c.auth.redirect_uri).hostname) ? c.auth.redirect_uri : undefined;
			// A loopback one from the owner's other device ends on an address it cannot open: the page asks for it pasted back (POST .../finish).
			const loop = !own && !!c.auth.redirect_uri;
			const back = own ?? (loop ? (fromOwnerDevice(config, req) ? c.auth.redirect_uri : undefined) : callbackFor(config, req));
			if (!back)
				return error(res, 409, `Connect from the computer bots runs on (http://127.0.0.1:${config.port}/#/settings/apps) or from your own device through Tailscale Serve: the sign-in comes back to one of those addresses.`);
			return json(res, 200, { url: r.broker.startConsent(name, back), ...(loop && !fromThisMac(config, req) ? { paste: true } : {}) });
		}
		// The address a loopback sign-in ended on, pasted from the owner's other device: read as the callback would read it.
		if (method === "POST" && (m = /^\/api\/connections\/([^/]+)\/finish$/.exec(route))) {
			if (!fromOwnerDevice(config, req)) return error(res, 403, `Finish a sign-in from the computer bots runs on or your own devices on its tailnet.`);
			let address: URL;
			try {
				const body = JSON.parse((await readRaw(req, 8 * 1024, 10_000)).toString("utf8")) as { address?: unknown };
				address = new URL(String(body?.address ?? "").trim());
			} catch {
				return error(res, 400, "Paste the whole address the browser ended on, starting with http://127.0.0.1.");
			}
			if (!isLoopback(address.hostname) || address.pathname !== "/oauth/callback") return error(res, 400, "That is not the address the sign-in ended on. It starts with http://127.0.0.1 and has /oauth/callback in it.");
			const out = await finishSignIn(address.searchParams);
			return json(res, out.ok ? 200 : 400, out.ok ? { ok: true, name: out.name } : { error: out.body }, { "cache-control": "no-store" });
		}
		// Add (POST {name, definition, version}) or delete (DELETE {version}) an app: connections.json is written and the running broker follows, no restart.
		// POST /api/connections/look {url}: what an MCP server at that address asks for, read and changed nothing. POST .../mcp adds it.
		if (method === "POST" && route === "/api/connections/look") {
			const b = await appBody(req, res, ["url"]);
			if (!b) return;
			if (typeof b.url !== "string") return json(res, 400, { error: "The address is text." });
			return json(res, 200, { found: lookView(await (deps.discover ?? look)(b.url)), redirects: callbackUrls(config) }, { "cache-control": "no-store" });
		}
		if (method === "POST" && route === "/api/connections/mcp") return mcpAdd(r, req, res);
		if (method === "POST" && route === "/api/connections/paste") return mcpPaste(r, req, res);
		if (method === "POST" && route === "/api/connections/from-card") return gitFromCard(r, req, res);
		if (method === "POST" && route === "/api/connections") return appChange(r, req, res, "define", "");
		if ((m = (method === "DELETE" && /^\/api\/connections\/([^/]+)$/.exec(route)) || null)) return appChange(r, req, res, "undefine", m[1]);
		// Set (POST {value}) or delete a slot's secret in the Keychain. Every answer is no-store and a fixed sentence.
		if ((m = (method === "POST" || method === "DELETE") && /^\/api\/connections\/([^/]+)\/secrets\/([^/]+)$/.exec(route) || null)) return secretChange(r, req, res, method, m[1], m[2]);
		if (method === "GET" && route === "/api/personas") return json(res, 200, await personasJson(r, plugins?.pages((plugin, page) => r.houses.badge(plugin, page)) ?? []));

		// POST .../session {action: new|compact, save?}: a new session or a compaction, after a save turn unless save is false.
		// GET .../sessions: every session of the persona and its compactions.
		const sessionRoute = (method === "POST" && /^\/api\/personas\/([^/]+)\/session$/.exec(route)) || (method === "GET" && /^\/api\/personas\/([^/]+)\/sessions$/.exec(route));
		if (sessionRoute) {
			const id = decodeURIComponent(sessionRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			const p = r.personas.personas.get(id);
			if (!p) return error(res, 404, `no persona ${id}`);
			if (method === "GET") return json(res, 200, { persona: id, sessions: await r.sessionsOf(id) });
			const body = (await readJson(req)) ?? {};
			const action = body.action;
			if (action !== "new" && action !== "compact") return error(res, 400, "action must be new or compact");
			if (p.session === "fresh") return error(res, 409, `${id} starts every run afresh (bots.session: fresh); it has no session to ${action === "new" ? "renew" : "compact"}`);
			if (!(await r.currentSession(id))) return error(res, 409, `${id} has no session yet`);
			const upkeep = await r.requestUpkeep(id, { action, why: "alex", save: body.save !== false });
			return json(res, 202, { persona: id, upkeep });
		}

		// POST .../goal {text, max_rounds?}: the owner sets a standing goal; .../goal/end ends it; .../goal/resume asks the judge again, or continues a stalled goal.
		const goalRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/goal(?:\/(end|resume))?$/.exec(route);
		if (goalRoute) {
			const id = decodeURIComponent(goalRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			// End and Judge again work while persona.md does not load; a new goal needs a persona that runs.
			if (!(goalRoute[2] ? r.house.isPersona(id) : r.personas.personas.has(id))) return error(res, 404, `no persona ${id}`);
			if (goalRoute[2] === "end") {
				const out = await r.goals.end(id);
				return json(res, out.status, out.body);
			}
			if (goalRoute[2] === "resume") {
				const out = r.goals.resume(id);
				return json(res, out.status, out.body);
			}
			const body = (await readJson(req)) ?? {};
			const text = typeof body.text === "string" ? body.text.trim() : "";
			if (!text || Buffer.byteLength(text) > MAX_GOAL_BYTES) return error(res, 400, `text must be 1 byte to ${MAX_GOAL_BYTES / 1024} KB`);
			const rounds = body.max_rounds === undefined || body.max_rounds === null ? DEFAULT_ROUNDS : body.max_rounds;
			if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) return error(res, 400, `max_rounds must be a whole number from 1 to ${MAX_ROUNDS}`);
			const out = r.goals.set(id, text, rounds);
			return json(res, out.status, out.body);
		}

		// GET .../setup: everything that makes up a persona, to read. Changes go through the admin.
		const setupRoute = method === "GET" && /^\/api\/personas\/([^/]+)\/setup$/.exec(route);
		if (setupRoute) {
			const id = decodeURIComponent(setupRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			const p = r.personas.personas.get(id);
			if (!p) return error(res, 404, `no persona ${id}`);
			return json(res, 200, setupJson(r, p, await r.mcpDeferred(p), await r.toolsSetup(p), r.runsOnSetup(p), r.personaSettingsSetup(p), r.workspaceSetup(p), r.memoryEditSetup(p)));
		}

		// POST /api/container/start: the Setup page's Start button, for a container system that is only stopped (after a reboot); the
		// bearer token. It starts nothing else and installs nothing, and answers with the state the probe then finds.
		if (method === "POST" && route === "/api/container/start") return json(res, 200, { container: await r.startContainers() }, { "cache-control": "no-store" });

		// POST .../runs-on {value, hash, confirm?}: the owner moves a persona's shell into a container or back to this Mac; the bearer token, a JSON body of at most 64 KB.
		const runsOnRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/(runs-on|settings|workspace|memory)$/.exec(route);
		if (runsOnRoute) {
			const id = decodeURIComponent(runsOnRoute[1]);
			if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return error(res, 415, "The request must be JSON.");
			let raw: Buffer;
			try {
				raw = await readRaw(req, TOOLS_BODY_MAX, 10_000);
			} catch (err) {
				return (err as { status?: number }).status === 408 ? error(res, 408, "The request body did not arrive in time.") : error(res, 413, "The request is too large.");
			}
			let body: unknown;
			try {
				body = JSON.parse(raw.toString("utf8"));
			} catch {
				return error(res, 400, "The body is not valid JSON.");
			}
			if (!body || typeof body !== "object" || Array.isArray(body)) return error(res, 400, "The body must be a JSON object.");
			// POST .../settings {hash, set}: its schedule, limits, conversation or instructions (persona-settings.ts).
			// POST .../workspace {action, ...}: its workspace's settings, Stop, Close a port or Delete (workspace-settings.ts).
			if (runsOnRoute[2] === "workspace") {
				if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
				const w = await r.workspaceAction(id, body as Record<string, unknown>);
				return json(res, w.status, w.body, { "cache-control": "no-store" });
			}
			// POST .../memory {hash, text}: its whole memory.md, from the Knowledge tab (memory-edit.ts).
			if (runsOnRoute[2] === "memory") {
				const m = r.setMemory(id, body as Record<string, unknown>);
				return json(res, m.status, m.body, { "cache-control": "no-store" });
			}
			const out = runsOnRoute[2] === "settings" ? r.setPersonaSettings(id, body as Record<string, unknown>) : r.setRunsOn(id, body as Record<string, unknown>);
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}

		// POST .../tools {tool, on, hash, confirm?}: the owner turns one bots.tools opt-in on or off; POST .../apps {app, on, hash, confirm?}: the
		// Apps page gives an MCP app to the persona or takes it away (bots.mcp). The bearer token, a JSON body of at most 64 KB.
		const toolsRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/(tools|apps)$/.exec(route);
		if (toolsRoute) {
			const id = decodeURIComponent(toolsRoute[1]);
			if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return error(res, 415, "The request must be JSON.");
			let raw: Buffer;
			try {
				raw = await readRaw(req, TOOLS_BODY_MAX, 10_000);
			} catch (err) {
				return (err as { status?: number }).status === 408 ? error(res, 408, "The request body did not arrive in time.") : error(res, 413, "The request is too large.");
			}
			let body: unknown;
			try {
				body = JSON.parse(raw.toString("utf8"));
			} catch {
				return error(res, 400, "The body is not valid JSON.");
			}
			if (!body || typeof body !== "object" || Array.isArray(body)) return error(res, 400, "The body must be a JSON object.");
			const out = toolsRoute[2] === "apps" ? r.setGrant(id, body as Record<string, unknown>) : r.setTool(id, body as Record<string, unknown>);
			if (toolsRoute[2] === "apps" && out.status === 200) listing = undefined;
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}

		// GET /api/personas/<id>/export: a copy of the persona to share (src/persona-share.ts), a zip in base64 with what was left out and scrubbed.
		const exportRoute = method === "GET" && /^\/api\/personas\/([^/]+)\/export$/.exec(route);
		if (exportRoute) {
			const id = decodeURIComponent(exportRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			if (id === ADMIN) return error(res, 403, "The admin is the house's own, and every house has one: it is not shared.");
			if (!r.house.isPersona(id)) return error(res, 404, `no persona ${id}`);
			const ex = exportPersona(r.house, id, [token]);
			return json(res, 200, { persona: id, file: `${id}.zip`, zip: zipOf(ex).toString("base64"), files: ex.files.map((f) => f.path), left_out: ex.leftOut, scrubbed: ex.scrubbed, warnings: ex.warnings }, { "cache-control": "no-store" });
		}
		// POST /api/personas/import {url} | {zip, name} | {files, name, source}, with `as` for the id: a card on Approvals, never a write. The bearer token, JSON of at most 4 MB.
		if (method === "POST" && route === "/api/personas/import") {
			if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return error(res, 415, "The request must be JSON.");
			let raw: Buffer;
			try {
				raw = await readRaw(req, IMPORT_BODY_MAX, 30_000);
			} catch (err) {
				return (err as { status?: number }).status === 408 ? error(res, 408, "The request body did not arrive in time.") : error(res, 413, "The request is too large.");
			}
			let b: Record<string, unknown>;
			try {
				b = JSON.parse(raw.toString("utf8"));
			} catch {
				return error(res, 400, "The body is not valid JSON.");
			}
			if (!b || typeof b !== "object" || Array.isArray(b)) return error(res, 400, "The body must be a JSON object.");
			if (b.as !== undefined && typeof b.as !== "string") return error(res, 400, "as is the persona id to give it.");
			const as = typeof b.as === "string" && b.as.trim() ? b.as.trim() : undefined;
			let bundle: Bundle;
			try {
				if (typeof b.url === "string") bundle = await readGitHub(b.url, opts.share?.fetch ?? fetch);
				else if (typeof b.zip === "string") bundle = readZipBundle(Buffer.from(b.zip, "base64"), typeof b.name === "string" && b.name ? b.name : "imported.zip");
				else if (b.files && typeof b.files === "object" && !Array.isArray(b.files)) {
					const files = new Map<string, Buffer | null>();
					for (const [p, v] of Object.entries(b.files as Record<string, unknown>)) files.set(p, typeof v === "string" ? Buffer.from(v, "base64") : null);
					bundle = { files, source: typeof b.source === "string" ? b.source : "a folder", name: typeof b.name === "string" ? b.name : "" };
				} else return error(res, 400, "Give url (a public GitHub address), zip (a zip in base64) or files.");
			} catch (err) {
				return error(res, 400, escapeControls((err as Error).message.split("\n")[0]));
			}
			const out = r.importPersona(bundle, as);
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}

		// DELETE /api/personas/<id> {confirm: <id>}: the owner deletes a persona; its folder moves to archive/personas/ like an approved delete proposal.
		const personaRoute = method === "DELETE" && /^\/api\/personas\/([^/]+)$/.exec(route);
		if (personaRoute) {
			const id = decodeURIComponent(personaRoute[1]);
			const body = (await readJson(req)) ?? {};
			const out = await r.deletePersona(id, body.confirm);
			return json(res, out.status, out.body);
		}

		// GET .../skills: the persona's skills; GET .../skills/<name>: one, with its body; DELETE: the owner removes it.
		const skillRoute = /^\/api\/personas\/([^/]+)\/skills(?:\/([^/]+))?$/.exec(route);
		if (skillRoute && (method === "GET" || (method === "DELETE" && skillRoute[2] !== undefined))) {
			const id = decodeURIComponent(skillRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			if (!r.house.isPersona(id)) return error(res, 404, `no persona ${id}`);
			if (skillRoute[2] === undefined) {
				// What the page shows as text: hidden characters are spelled out, as in the setup JSON.
				const st = skillStatuses(r.house, id, r.now());
				const esc = (l: typeof st.skills) => l.map((x) => ({ ...x, summary: escapeControls(x.summary) }));
				return json(res, 200, { persona: id, skills: esc(st.skills), archived: esc(st.archived) });
			}
			const name = decodeURIComponent(skillRoute[2]);
			if (!SKILL_NAME.test(name)) return error(res, 400, "bad skill name");
			if (method === "DELETE") return r.deleteSkill(id, name) ? json(res, 200, { ok: true, persona: id, name }) : error(res, 404, `${id} has no skill ${name}`);
			const sk = readSkill(r.house, id, name);
			if (!sk) {
				const old = method === "GET" ? archivedText(r.house, id, name) : undefined;
				if (old === undefined) return error(res, 404, `${id} has no skill ${name}`);
				return json(res, 200, { persona: id, name, ...(({ summary, body }) => ({ summary: escapeControls(summary), body: escapeControls(body) }))(parseSkill(old)), updated: skillStatuses(r.house, id, r.now()).archived.find((x) => x.name === name)?.updated ?? null, state: "archived" });
			}
			const info = listSkills(r.house, id).find((x) => x.name === name);
			return json(res, 200, { persona: id, ...sk, updated: info?.updated ?? null });
		}

		// POST .../skills/<name>/restore: the owner brings an archived skill back.
		const restoreRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/skills\/([^/]+)\/restore$/.exec(route);
		if (restoreRoute) {
			const id = decodeURIComponent(restoreRoute[1]);
			const name = decodeURIComponent(restoreRoute[2]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			if (!r.house.isPersona(id)) return error(res, 404, `no persona ${id}`);
			if (!SKILL_NAME.test(name)) return error(res, 400, "bad skill name");
			const refused = r.restoreSkill(id, name);
			return refused ? error(res, refused.status, refused.error) : json(res, 200, { ok: true, persona: id, name });
		}

		// POST .../read: alex opened the conversation; what the persona sent him and the notices about it are read.
		// A persona whose persona.md does not load has a page too, and its notices are read there.
		const readRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/read$/.exec(route);
		if (readRoute) {
			const id = decodeURIComponent(readRoute[1]);
			if (!PERSONA.test(id) || id === r.house.owner.id) return error(res, 400, "bad persona id");
			if (!r.personas.personas.has(id) && !r.personas.errors.has(id)) return error(res, 404, `no persona ${id}`);
			return json(res, 200, { ok: true, persona: id, read: r.markRead(id), unread: 0 });
		}

		// GET /api/surfaces: what still waits for the owner, from the files. GET /api/surfaces/<id>?persona=<id>: one, as the page draws it.
		if (method === "GET" && route === "/api/surfaces") return json(res, 200, { surfaces: r.surfacesOpen() }, { "cache-control": "no-store" });
		const surfaceRoute = /^\/api\/surfaces\/([^/]+?)(?:\/(action))?$/.exec(route);
		if (surfaceRoute && method === "GET" && !surfaceRoute[2]) {
			const out = r.surfaceGet(url.searchParams.get("persona"), decodeURIComponent(surfaceRoute[1]));
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}
		// POST /api/surfaces/<id>/action {persona, rev, component, values}: the owner's press or submit; the bearer token, a JSON body of at most 64 KB.
		if (surfaceRoute && method === "POST" && surfaceRoute[2]) {
			const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
			if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return reply(415, { error: "The request must be JSON." });
			let raw: Buffer;
			try {
				raw = await readRaw(req, 64 * 1024, 10_000);
			} catch (err) {
				return (err as { status?: number }).status === 408 ? reply(408, { error: "The request body did not arrive in time." }) : reply(413, { error: "The request is too large." });
			}
			let body: unknown;
			try {
				body = JSON.parse(raw.toString("utf8"));
			} catch {
				return reply(400, { error: "The body is not valid JSON." });
			}
			if (!body || typeof body !== "object" || Array.isArray(body)) return reply(400, { error: "The body must be a JSON object." });
			// What is typed goes to a persona: the token that lets this page act is never sent on.
			if (holds(body, token)) return reply(400, { error: "That looks like the bots token; it is never sent to a bot." });
			const out = r.answerSurface(decodeURIComponent(surfaceRoute[1]), body as Record<string, unknown>);
			return reply(out.status, out.body);
		}

		if (method === "GET" && route === "/api/messages") {
			const limit = limitOf(url, 100);
			if (limit === undefined) return error(res, 400, "limit must be a number");
			const p = url.searchParams.get("persona");
			let who: string[];
			if (p !== null) {
				if (!(p === r.house.owner.id || PERSONA.test(p))) return error(res, 400, "bad persona id");
				if (p !== r.house.owner.id && !r.personas.personas.has(p)) return error(res, 404, `no persona ${p}`);
				who = [p];
			} else who = [...r.personas.personas.keys(), r.house.owner.id];
			// The page takes its unread state from this list: what still waits in alex/inbox comes along past the limit.
			const all = readAll(r.house, who);
			const page = all.slice(0, limit);
			const shown = new Set(page.map((x) => x.id));
			const waiting = who.includes(r.house.owner.id) ? all.filter((x) => x.to === r.house.owner.id && !x.done && !shown.has(x.id)) : [];
			// A message that shows a surface carries its view when the file is what the message says: the page draws it, and an older page shows the body.
			const now = r.now();
			const receipts = receiptStates(r.house, [...page, ...waiting].flatMap((x) => (x.receipt ? [x.receipt] : [])));
			const out = [...page, ...waiting].map((x) => {
				if (x.receipt) return { ...x, receipt_undo: receipts.get(x.receipt) ?? null };
				if (typeof x.surface !== "string" || x.to !== r.house.owner.id) return x;
				const file = readSurface(r.house, x.from, x.surface);
				return file && shownBy(r.house, file)?.meta.id === x.id ? { ...x, surface_view: surfaceView(r.house, file, now, listSurfaces(r.house, x.from)) } : x;
			});
			return json(res, 200, { messages: out });
		}

		if (method === "GET" && route === "/api/feed") {
			const limit = limitOf(url, 200);
			if (limit === undefined) return error(res, 400, "limit must be a number");
			const who = [...r.personas.personas.keys(), ...r.personas.errors.keys(), r.house.owner.id];
			const seen = new Set<string>();
			const all = readAll(r.house, who);
			// A message the owner passed on lives twice, his copy and the delivery: the feed keeps the delivery and says he passed it on.
			const passed = new Map(all.filter((x) => x.to === r.house.owner.id && x.passed_on).map((x) => [x.id, x.passed_on]));
			const messagesIn = all
				.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)))
				.map((x) => (x.to !== r.house.owner.id && passed.has(x.id) ? { ...x, passed_on: passed.get(x.id) } : x))
				// Schedule fires are the house's own bookkeeping; the persona's inbox still shows them. A skill's receipt is its skill item below.
				.filter((x) => !(x.from === "bots" && (x.kind === "schedule" || x.kind === "reflect" || x.kind === "ui-action" || x.receipt?.startsWith("skill_")))) as Record<string, unknown>[];
			// A persona's own change, with the Undo of its receipt (src/receipts.ts) while it is kept.
			const skills = readChanges(r.house);
			const receipts = receiptStates(r.house, [...skills.filter((c) => c.by === c.persona).map((c) => c.id), ...messagesIn.flatMap((x) => (typeof x.receipt === "string" ? [x.receipt] : []))]);
			for (const x of messagesIn) if (typeof x.receipt === "string") x.receipt_undo = receipts.get(x.receipt) ?? null;
			// Skill and memory changes, as items in the same stream: "ops updated its skill digest" with the diff.
			const items = [...messagesIn, ...skills.map((c): Record<string, unknown> => ({ ...skillItem(c), undo: receipts.get(c.id) ?? null })), ...readMemoryChanges(r.house, { records: FEED_MEMORY_RECORDS, bytes: FEED_MEMORY_BYTES, cap: FEED_MEMORY_BYTES }).map(memoryItem), ...readToolChanges(r.house).map((c) => toolsItem(c, r.toolLabel(c.tool))), ...grantItems(r.house, r.now()), ...keptNoteItems(r.house)]
				.sort((a, b) => (Date.parse(String(b.created)) || 0) - (Date.parse(String(a.created)) || 0) || (String(a.id) < String(b.id) ? 1 : -1))
				.slice(0, limit);
			linkRuns(r.house.runsDir(), items, r.now(), r.house.owner.id);
			return json(res, 200, { messages: items });
		}

		if (method === "POST" && route === "/api/messages") {
			const body = await readJson(req);
			const to = String(body?.to ?? "");
			const text = typeof body?.text === "string" ? body.text : "";
			const thread = body?.thread === undefined || body?.thread === null ? undefined : String(body.thread);
			if (!PERSONA.test(to) || to === r.house.owner.id) return error(res, 400, "to must be a persona id");
			if (thread !== undefined && !TOKEN.test(thread)) return error(res, 400, "bad thread id");
			if (!text.trim() || Buffer.byteLength(text) > 32 * 1024) return error(res, 400, "text must be 1 byte to 32 KB");
			const loadError = r.personas.errors.get(to);
			if (!r.personas.personas.has(to) && loadError === undefined) return error(res, 404, `no persona ${to}`);
			let attachments: string[];
			try {
				attachments = checkAttachments(r.house, body?.attachments);
			} catch (err) {
				return error(res, 400, (err as Error).message);
			}
			const id = ulid();
			const meta: Meta = { id, from: r.house.owner.id, to, thread: thread ?? id, hop: 0, created: new Date().toISOString(), kind: "message" };
			if (attachments.length) meta.attachments = attachments;
			const p = r.house.write(meta, `${text}\n`);
			r.bus.emitBots("message.created", to, null, { id, from: r.house.owner.id, to, thread: meta.thread });
			r.markSeen(id);
			// A run going takes it now; otherwise, as the daemon's post_message, it raises the persona's entry to his priority.
			const steered = loadError === undefined && (await r.steer({ meta, body: `${text}\n`, path: p }));
			if (loadError === undefined && !steered) r.queue.push(to, "alex", r.now());
			r.kick();
			const out: Record<string, unknown> = messageJson({ meta, body: `${text}\n`, path: p }, false);
			if (steered) out.steered = true;
			if (loadError !== undefined) out.warning = `${to} has an error in persona.md: ${loadError}; the message waits until it loads`;
			return json(res, 201, out);
		}

		// The cast report: idle, failing, overlapping and overloaded personas, computed from the records now. Writes nothing.
		if (method === "GET" && route === "/api/cast") {
			const now = r.now();
			return json(res, 200, { at: new Date(now).toISOString(), personas: castReport(r.house, r.personas.personas, now).map((row) => ({ ...row, asked: r.house.exists(ADMIN, castMessageId(row.persona, now)) })) });
		}
		// POST /api/cast/ask {persona}: the owner asks the admin to look at a flagged persona; one message from bots per persona and week.
		if (method === "POST" && route === "/api/cast/ask") {
			const body = (await readJson(req)) ?? {};
			if (typeof body.persona !== "string" || !PERSONA.test(body.persona)) return error(res, 400, "persona must be a persona id");
			const out = r.askAdminAboutCast(body.persona);
			return json(res, out.status, out.body);
		}

		// The weekly scorecards (runs/outcomes.jsonl), newest week first, each held line joined to its review run.
		if (method === "GET" && route === "/api/outcomes") {
			const p = url.searchParams.get("persona");
			if (p !== null && !PERSONA.test(p)) return error(res, 400, "bad persona id");
			const w = url.searchParams.get("weeks");
			if (w !== null && !/^\d{1,3}$/.test(w)) return error(res, 400, "weeks must be a number");
			const weeks = Math.min(Math.max(Number(w ?? 8), 1), 104);
			const lines = readOutcomes(r.house, { records: 5000 }).filter((o) => p === null || o.persona === p);
			const keep = [...new Set(lines.map((o) => o.week))].sort().reverse().slice(0, weeks);
			const days = new Map<string, RunRecord[]>();
			const around = (at: number) => [-1, 0, 1].flatMap((d) => {
				const date = localDate(addLocalDays(at, d));
				if (!days.has(date)) days.set(date, readDay(r.house.runsDir(), date));
				return days.get(date)!;
			});
			// The record the line names, read straight from its day; the scan of three days is the fallback for a rerun's other id.
			const directReview = (o: { held: boolean; persona: string; at: string; review_run?: string }) => {
				if (!o.held || !o.review_run) return undefined;
				for (const d of [0, 1, -1]) {
					const run = readRecord(r.house.runsDir(), localDate(addLocalDays(Date.parse(o.at), d)), o.review_run);
					if (run && run.persona === o.persona && run.triggers.includes("reflect")) return run;
				}
				return undefined;
			};
			const grouped = keep.map((week) => ({
				week,
				at: new Date(stampTime(week)).toISOString(),
				lines: lines
					.filter((o) => o.week === week)
					.sort((a, b) => (a.persona < b.persona ? -1 : a.persona > b.persona ? 1 : 0))
					.map((o) => {
						const run = directReview(o) ?? reviewRunIn(around(Date.parse(o.at)), o);
						return { ...o, review: run ? { run: run.id, date: localDate(Date.parse(run.started)), status: run.status, reflect: run.reflect ?? null } : null };
					}),
			}));
			return json(res, 200, { weeks: grouped });
		}

		// The owner's verdict on a persona's reply: good is logged; wrong is logged and sent to the persona as feedback.
		if (method === "GET" && route === "/api/feedback") {
			const p = url.searchParams.get("persona");
			if (p !== null && !PERSONA.test(p)) return error(res, 400, "bad persona id");
			return json(res, 200, { feedback: readFeedback(r.house, p ?? undefined) });
		}
		if (method === "POST" && route === "/api/feedback") {
			const body = (await readJson(req)) ?? {};
			const who = String(body.persona ?? "");
			const id = String(body.message ?? "");
			const verdict = body.verdict;
			const note = typeof body.note === "string" ? body.note.trim() : "";
			if (verdict !== "good" && verdict !== "wrong") return error(res, 400, "verdict must be good or wrong");
			if (!PERSONA.test(who) || who === r.house.owner.id) return error(res, 400, "persona must be a persona id");
			if (!TOKEN.test(id)) return error(res, 400, "bad message id");
			if (Buffer.byteLength(note) > MAX_NOTE) return error(res, 400, `the note is over ${MAX_NOTE} bytes`);
			if (!r.personas.personas.has(who)) return error(res, 404, `no persona ${who}`);
			const reply = readAll(r.house, [r.house.owner.id]).find((x) => x.id === id && x.from === who);
			if (!reply) return error(res, 404, `no message ${id} from ${who} to ${r.house.owner.id}`);
			const at = new Date(r.now()).toISOString();
			// The run that wrote the reply, found now while its record is at hand: the scorecard counts a Not right against it.
			const sentAt = Date.parse(reply.created);
			const sentIn = Number.isNaN(sentAt) ? undefined : liveRun(readAround(r.house.runsDir(), sentAt), who, sentAt);
			const line = { at, persona: who, message: id, thread: reply.thread, verdict, excerpt: excerpt(reply.body, 300), ...(sentIn ? { run: sentIn.id } : {}), reply_at: reply.created } as const;
			if (verdict === "good") {
				if (readFeedback(r.house, who).some((f) => f.message === id && f.verdict === "good")) return json(res, 200, { ok: true, verdict, already: true });
				appendFeedback(r.house, line);
				r.bus.emitBots("feedback.added", who, null, { message: id, verdict });
				return json(res, 201, { ok: true, verdict });
			}
			const fid = ulid();
			const meta: Meta = { id: fid, from: r.house.owner.id, to: who, thread: reply.thread, hop: 0, created: at, kind: "feedback" };
			const text = feedbackBody(reply, note || undefined, r.house.owner);
			const p = r.house.write(meta, text);
			appendFeedback(r.house, { ...line, ...(note ? { note } : {}), feedback: fid });
			r.bus.emitBots("message.created", who, null, { id: fid, from: r.house.owner.id, to: who, thread: meta.thread, kind: "feedback" });
			r.bus.emitBots("feedback.added", who, null, { message: id, verdict });
			r.markSeen(fid);
			r.queue.push(who, "alex", r.now());
			r.kick();
			return json(res, 201, { ok: true, verdict, message: messageJson({ meta, body: text, path: p }, false) });
		}

		// A notice or a failed run's notice, read by its Dismiss on Home.
		if (method === "POST" && (m = /^\/api\/messages\/([^/]+)\/done$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!TOKEN.test(id)) return error(res, 400, "bad message id");
			const p = path.join(r.house.inbox(r.house.owner.id), `${id}.md`);
			if (!fs.existsSync(p)) return error(res, 404, `no unread message ${id}`);
			r.house.moveToDone({ meta: { id } as Message["meta"], body: "", path: p });
			r.bus.emitBots("messages.read", null, null, { count: 1 });
			return json(res, 200, { ok: true, id });
		}

		// A message the hop limit turned around goes on to the persona it was meant for, as it was sent, at hop 0.
		if (method === "POST" && (m = /^\/api\/messages\/([^/]+)\/pass$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!TOKEN.test(id)) return error(res, 400, "bad message id");
			const out = r.passOn(id);
			return json(res, out.status, out.body);
		}

		if (method === "GET" && route === "/api/search") {
			const q = (url.searchParams.get("q") ?? "").trim();
			if (!q || q.length > 500) return error(res, 400, "q must be 1 to 500 characters");
			const limit = limitOf(url, 30);
			if (limit === undefined) return error(res, 400, "limit must be a number");
			// The owner sees every source of every persona.
			const hits = await r.recall.find(q, r.house.owner.id, { limit: Math.min(limit, 100) });
			return json(res, 200, { query: q, hits: hits.map(({ source, label, snippet, link, score }) => ({ source, label, snippet, link, score: Math.round(score * 100) / 100 })) });
		}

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
			const run = readDay(r.house.runsDir(), date).find((x) => x.id === id);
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
				addSubscription(body.subscription as Subscription, label, new Date(r.now()), pushEnv);
				r.log(`INFO push: notifications turned on for ${label.slice(0, 80)}`);
				return json(res, 200, { on: true });
			}
			if (route === "/api/push/unsubscribe") return json(res, 200, { removed: typeof body.endpoint === "string" && removeSubscription(body.endpoint, pushEnv) });
			const sent = await pushAll({ title: "Notifications are on", body: "bots will tell this device when an approval is waiting.", url: "/#/approvals" }, { env: pushEnv, ...(opts.push?.fetch ? { fetch: opts.push.fetch } : {}), log: (l) => r.log(l) });
			return json(res, 200, { sent: sent.length, ok: sent.filter((x) => typeof x.status === "number" && x.status < 300).length });
		}
		if (method === "GET" && route === "/api/grants") return json(res, 200, { grants: r.grants() });
		// The owner's standing keep for one persona's notes (Setup, Knowledge), and Undo on a note it kept (Activity).
		if (method === "POST" && (m = /^\/api\/personas\/([^/]+)\/keep-notes$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!PERSONA.test(id) || !r.personas.personas.has(id)) return error(res, 404, `no persona ${id}`);
			const body = (await readJson(req)) ?? {};
			if (typeof body.on !== "boolean") return error(res, 400, "on must be true or false");
			setKeeps(r.house, id, body.on, r.now());
			r.log(`EVENT note-keeps ${id} ${body.on ? "on" : "off"}`);
			r.bus.emitBots("personas.changed", id, null, { keep_notes: body.on });
			return json(res, 200, { on: keepsNotes(r.house, id) });
		}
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
			streams.add(res);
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
					const raw = await readRaw(req, 64 * 1024, 10_000);
					try {
						return raw.length ? JSON.parse(raw.toString("utf8")) : undefined;
					} catch {
						throw Object.assign(new Error("not JSON"), { status: 400 });
					}
				}, fromOwnerDevice(config, req), req.headers.host ?? "");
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
			const holdsToken = (t: string) => holdsPiece(t, token);
			plugins = new PluginWeb({ port: config.port, hostAllowed: (host) => hostAllowed(config, host), holdsToken, now: () => x.now(), log: (l) => x.log(l), ...(opts.plugins ? { opts: opts.plugins } : {}) });
			plugins.start(x.plugins.active, (c, a) => Object.freeze({ ...x.serviceEnv(c), holdsToken, ...(a.plugin.apps === true ? pluginApps(x, a.name) : {}) }));
		},
		close: () =>
			new Promise((resolve) => {
				approvalPush?.stop();
				plugins?.close();
				for (const s of streams) s.end();
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

