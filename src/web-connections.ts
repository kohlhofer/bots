// The Apps page's routes under /api/connections, and what a plugin that adds apps is given: the list of connections, a slot's secret set
// or deleted in the Keychain (or the file store), an app added or deleted in connections.json, an MCP server added by its address or from
// a paste, a git card's app, and the sign-in's Connect and its pasted finish. web.ts checks the Host and the bearer token before a request
// reaches here; every change here also needs the owner's own device (fromOwnerDevice), a JSON body of a fixed size read within 10 seconds,
// one change at a time and at most SECRET_OPS Keychain operations in ten minutes. A connection's secret is written only here.
import type http from "node:http";
import os from "node:os";
import type { PluginAppAnswer, PluginApps, PluginSecret } from "./plugin-api.ts";
import type { Config } from "./config.ts";
import type { Runtime } from "./runtime.ts";
import { escapeControls } from "./text.ts";
import { auditSummary } from "./broker.ts";
import { crossing, look, mcpDefinition, probe, refusedRedirect, register, type Look, type Probe, type Registered } from "./mcp-discover.ts";
import { credentialOf, headerWith, parsePaste, pasteDefinition } from "./mcp-paste.ts";
import { ConnectionsFileError, CONN_NAME, isLoopback, ownItemSentence, parseConnection, readConnectionsFile, shellReach, slotsOf, uiDefinitionProblem, writeConnection, type Connection, type Slot } from "./connections.ts";
import { gitDefinition, matchesCard, pendingGitCard } from "./git-card.ts";
import type { KeychainError } from "./keychain.ts";
import { callbackFor, callbackUrls, ctEq, error, fromOwnerDevice, fromThisMac, json, jsonOf, type PageTokens, type Res } from "./web-http.ts";

/** What of the runtime these routes use. */
export type ConnectionsHost = Pick<Runtime, "house" | "broker" | "personas" | "gate" | "bus" | "log" | "now" | "reserved" | "connectionsHash" | "connectionsFile" | "appPluginOf" | "pluginToolOf" | "grantRows" | "applyConnection" | "releaseConnection" | "connectionHolders" | "mcp">;

/** Tests: MCP discovery and client registration without the network (src/mcp-discover.ts). */
export type McpDeps = { discover?: (url: string) => Promise<Look>; register?: typeof register; probe?: (url: string, headers: Record<string, string>) => Promise<Probe> };

/** A route handler's answer when the route is not one of its own. */
const MISS = Symbol("not this module's route");

/** One connection as the Settings page and the Setup page show it: its definition's shape, slots, state, who holds it and its last use. Never a value. */
/** The definition as the page shows it: what the file says, with the fixed headers by name only, never a value. */
function definitionOf(c: Connection): Record<string, unknown> {
	const { name: _name, ...rest } = c;
	return c.type === "api" ? { ...rest, headers: Object.keys(c.headers) } : rest;
}

/** Why the page offers no Delete for a connection, or undefined: what it reads or reaches is set in the file by hand. */
function notEditable(rt: ConnectionsHost, c: Connection): string | undefined {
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

async function connectionJson(rt: ConnectionsHost, c: Connection, sums: ReturnType<typeof auditSummary>) {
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


export function connectionRoutes(o: { config: Config; tokens: PageTokens; deps?: McpDeps }) {
	const { config, tokens } = o;
	const deps = o.deps ?? {};
	let listing: Promise<{ connections: unknown[]; version: string }> | undefined;
	// One Keychain write at a time, and at most SECRET_OPS in a window, counted on the runtime's clock.
	let writing = false;
	const opsAt: number[] = [];

	async function secretChange(r: ConnectionsHost, req: http.IncomingMessage, res: Res, method: string, rawName: string, rawSlot: string): Promise<void> {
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
			let value = "";
			if (set) {
				const got = await jsonOf(req, { max: r.broker.store.kind === "file" ? SECRET_BODY_MAX_FILE : SECRET_BODY_MAX, ms: SECRET_READ_MS, type: true });
				if (!got.ok) return refuse(got.status, got.error);
				const body = got.value;
				const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
				const v = (body as { value?: unknown } | null)?.value;
				if (keys.length !== 1 || keys[0] !== "value" || typeof v !== "string" || !v) return refuse(400, 'The body must be {"value": "..."} with the secret as text.');
				if (/[\0-\x1f\x7f]/.test(v) || v !== v.trim()) return refuse(400, "The value has a control character or a space at either end. Nothing was changed.");
				if (tokens(req).some((t) => ctEq(v, t))) return refuse(400, "That is this page's own access token, not a secret for the connection. Nothing was changed.");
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
	async function secretApply(r: ConnectionsHost, c: Connection, name: string, slot: Slot, set: boolean, value: string, via: string): Promise<{ status: number; body: Record<string, unknown> }> {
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

	/** Why a value cannot be a plugin's secret, or undefined. */
	const valueProblem = (v: string) => (!v || /[\0-\x1f\x7f]/.test(v) || v !== v.trim() ? "The value is empty, or has a control character or a space at either end." : tokens().some((t) => ctEq(v, t)) ? "That is this page's own access token." : undefined);

	/** The one secret of a plugin's own (src/plugin-api.ts PluginSecret), under `name` in the house's store. */
	function pluginSecret(r: ConnectionsHost, plugin: string, name: string): PluginSecret {
		return Object.freeze({
			get: () => r.broker.store.get(name, "secret"),
			set: async (value: string) => {
				const bad = valueProblem(value);
				if (bad) throw new Error(bad);
				try {
					await r.broker.store.set(name, "secret", value);
				} catch (err) {
					// The page's own sentence for the store's failure, never `security`'s text.
					const says = r.broker.store.kind === "file" ? FILE_SAYS : KEYCHAIN_SAYS;
					const kind = (err as KeychainError).kind in says ? (err as KeychainError).kind : "failed";
					r.log(`WARN plugin ${plugin}: its secret was not stored: ${kind}`);
					throw new Error(says[kind][1](plugin, "secret"));
				}
			},
			delete: () => r.broker.store.delete(name, "secret"),
		});
	}

	/**
	 * What a plugin that adds apps gets (src/plugin-api.ts PluginApps, PluginSecret): its apps changed through the page's own code, and one
	 * secret of its own in the house's store under its name. The name is a connection name no app can have while the plugin is loaded.
	 */
	function pluginApps(r: ConnectionsHost, plugin: string): { apps: PluginApps; secret: PluginSecret } {
		const answer = (o: { status: number; body: Record<string, unknown> }): PluginAppAnswer => (o.status < 300 ? { ok: true } : { ok: false, status: o.status, error: String(o.body.error ?? "refused") });
		const mine = (name: string) => name.startsWith(`${plugin}-`);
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
			secret: pluginSecret(r, plugin, plugin),
		};
	}

	/**
	 * Adds or deletes one connection from the Apps page. Same guards as a secret (bearer token, this Mac's own browser, one
	 * change at a time, Keychain operations counted), a body of at most 64 KB, and a `version` that must be the file as bots
	 * loaded it. The order of a delete: pending sign-ins cancelled and the refresh in flight awaited, the file written, the
	 * definition swapped out, then the Keychain items deleted (a leftover is harmless: a create clears it).
	 */
	async function appChange(r: ConnectionsHost, req: http.IncomingMessage, res: Res, action: "define" | "undefine", rawName: string): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const refuse = (status: number, message: string) => reply(status, { error: message });
		let name = "";
		try {
			name = decodeURIComponent(rawName);
		} catch {}
		try {
			if (!fromOwnerDevice(config, req)) return refuse(403, `Apps are added and removed from the computer bots runs on or your own devices on its tailnet: open http://127.0.0.1:${config.port}/#/settings/apps there.`);
			const got = await jsonOf(req, { max: APP_BODY_MAX, ms: SECRET_READ_MS, type: true });
			if (!got.ok) return refuse(got.status, got.error);
			const body = got.value;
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
		const got = await jsonOf(req, { max: APP_BODY_MAX, ms: SECRET_READ_MS, type: true });
		if (!got.ok) return refuse(got.status, got.error);
		const body = got.value;
		const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
		const keys = b ? Object.keys(b) : [];
		if (!b || !want.every((k) => keys.includes(k)) || keys.some((k) => !want.includes(k) && !may.includes(k))) return refuse(400, `The body must be {${want.map((k) => `"${k}": ...`).join(", ")}}.`);
		return b;
	}

	/** What the owner confirms before a server signs in at a provider that is not its own. */
	const crossingSays = (o: { server: string; provider: string }) => `${o.server} will get access to your ${o.provider} account.`;

	/** What discovery found, as the Add form reads it: never a token, and the provider's addresses only by host. */
	const lookView = (found: Look) =>
		found.kind === "oauth"
			? { kind: "oauth", url: found.url, register: found.register, provider: new URL(found.oauth.authorize_url).host, scopes: found.oauth.scopes, pkce: found.oauth.pkce, ...(crossing(found.url, found.oauth) ? { crossing: crossing(found.url, found.oauth) } : {}) }
			: found.kind === "failed"
				? { kind: "failed", url: found.url, why: escapeControls(found.why) }
				: found.kind === "none"
					? { kind: "none", url: found.url, ...(found.server ? { server: Object.fromEntries(Object.entries(found.server).map(([k, v]) => [k, escapeControls(v ?? "")])) } : {}) }
					: { kind: "token", url: found.url, scheme: found.scheme ?? null };

	/**
	 * POST /api/connections/mcp {name, url, description, version, client_id?, confidential?, use_token?, confirm_provider?}: adds an MCP server by its address. Discovery runs
	 * again here (the page's answer is never trusted), the provider registers bots as a client where it can, and the app is defined through the
	 * page's own code. A sign-in with a provider on another site than the server's needs `confirm_provider`, the provider's host as the owner read it:
	 * without it the answer is 409 {needs_confirm, error, found} and nothing is registered or added. A client secret the provider issued goes to the store; a token the owner types and the sign-in follow on the page.
	 */
	async function mcpAdd(r: ConnectionsHost, req: http.IncomingMessage, res: Res): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const b = await appBody(req, res, ["name", "url", "description", "version"], ["client_id", "confidential", "use_token", "confirm_provider"]);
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
			const over = crossing(found.url, found.oauth);
			if (over && b.confirm_provider !== over.provider) return reply(409, { needs_confirm: true, error: crossingSays(over), found: lookView(found) });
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
	async function mcpPaste(r: ConnectionsHost, req: http.IncomingMessage, res: Res): Promise<void> {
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
		if (tokens(req).some((t) => ctEq(secret, t))) return reply(400, { error: "That is this page's own access token, not the server's key. Nothing was changed.", fix: "key", found });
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
	async function gitFromCard(r: ConnectionsHost, req: http.IncomingMessage, res: Res): Promise<void> {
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

	async function appApply(r: ConnectionsHost, action: "define" | "undefine", name: string, definition: unknown, version: string, by: "page" | { plugin: string } | { card: string }, release = false): Promise<{ status: number; body: Record<string, unknown> }> {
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
	async function finishSignIn(r: ConnectionsHost, q: URLSearchParams): Promise<{ ok: boolean; body: string; name?: string }> {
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

	/** Answers a route under /api/connections; false when it is none of these. */
	async function handle(r: ConnectionsHost, req: http.IncomingMessage, res: Res, method: string, route: string): Promise<boolean> {
		return (await serve(r, req, res, method, route)) !== MISS;
	}

	async function serve(r: ConnectionsHost, req: http.IncomingMessage, res: Res, method: string, route: string): Promise<void | typeof MISS> {
		let m: RegExpExecArray | null;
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
		// POST /api/connections/:name/refresh: an MCP server's tools listed again (it added or changed some), without a restart. Says what changed.
		if (method === "POST" && (m = /^\/api\/connections\/([^/]+)\/refresh$/.exec(route))) {
			const name = decodeURIComponent(m[1]);
			if (r.broker.get(name)?.type !== "mcp" && !r.mcp.config.servers.has(name)) return error(res, 404, `no MCP server ${name}`);
			const out = await r.mcp.refresh(name);
			return out.ok ? json(res, 200, out, { "cache-control": "no-store" }) : json(res, 409, { error: escapeControls(out.error) }, { "cache-control": "no-store" });
		}
		// The address a loopback sign-in ended on, pasted from the owner's other device: read as the callback would read it.
		if (method === "POST" && (m = /^\/api\/connections\/([^/]+)\/finish$/.exec(route))) {
			if (!fromOwnerDevice(config, req)) return error(res, 403, `Finish a sign-in from the computer bots runs on or your own devices on its tailnet.`);
			const got = await jsonOf(req, { max: 8 * 1024, ms: 10_000 });
			let address: URL;
			try {
				if (!got.ok) throw new Error(got.error);
				address = new URL(String((got.value as { address?: unknown } | null)?.address ?? "").trim());
			} catch {
				return error(res, 400, "Paste the whole address the browser ended on, starting with http://127.0.0.1.");
			}
			if (!isLoopback(address.hostname) || address.pathname !== "/oauth/callback") return error(res, 400, "That is not the address the sign-in ended on. It starts with http://127.0.0.1 and has /oauth/callback in it.");
			const out = await finishSignIn(r, address.searchParams);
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
		return MISS;
	}

	return {
		handle,
		finishSignIn,
		pluginApps,
		pluginSecret,
		/** A change elsewhere (a persona given or refused an app) makes the next listing a fresh one. */
		relist: () => {
			listing = undefined;
		},
	};
}
