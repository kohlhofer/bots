// The broker: the one place a connection's credential is added to a request. A call builds its URL from the operation's
// template, checks it against the connection's base URL (the same origin and whole path segments of its prefix), adds
// the credential, never follows a redirect to another host, redacts what comes back and audits the call in
// runs/connections/<date>.jsonl without arguments, bodies, filled URLs or tokens. The model sees `HTTP <status>
// (<type>)` and the body, capped like an MCP result.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CMD } from "./cmd-name.ts";
import { renderResult, type Connector } from "./mcp.ts";
import { localDate, localIso } from "./records.ts";
import { escapeControls } from "./text.ts";
import type { Auth, ApiConnection, Connection, ConnectionsConfig, Operation, Slot } from "./connections.ts";
import { paramsOf, slotsOf } from "./connections.ts";
import type { SecretStore } from "./keychain.ts";
import { cap } from "./owner.ts";

const CALL_MS = 120_000;
const READ_CAP = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
/** A value shorter than this is not redacted: it would mask ordinary text. */
const MIN_REDACT = 8;
/** What a persona is told when a write may have run: it must not repeat it. */
const mayHaveRun = (owner: string) => ` It may have run. Do not call it again; check with a read or tell ${owner} with bots_ask.`;
const KEPT_HEADERS = ["content-type", "link", "retry-after"];

/** Why a sign-in could not finish, for the page the owner lands on: each has a fixed sentence of ours (src/web-connections.ts). */
export type ConsentFailure = "state" | "client_secret" | "no_refresh" | "provider" | "store" | "changing";

/** `ui` is the owner changing a secret, or adding or removing an app, on the Apps page. */
export type Via = "tool" | "card" | "mcp" | "shell" | "oauth" | "ui";
export type AuditLine = {
	at: string;
	persona: string;
	run?: string;
	connection: string;
	operation?: string;
	method?: string;
	/** The template, never a filled URL. */
	path_template?: string;
	via: Via;
	write: boolean;
	status?: number;
	ok: boolean;
	ms: number;
	card?: string;
	error?: string;
	/** On a call that did not succeed: `failed` never reached the server's work (nothing ran), `unknown` may have run. */
	outcome?: "failed" | "unknown";
	/** On a `ui` line: the slot changed and how. */
	slot?: string;
	/** `connect` is on the ok `oauth` line of a finished sign-in only: a token refresh writes the same line without it. */
	action?: "set" | "delete" | "define" | "undefine" | "connect";
	/** On the failed `oauth` line of a refresh the provider refused (`invalid_grant`): the Apps page reads it after a restart. */
	refused?: true;
};
export type Audit = (line: AuditLine) => void;

/** Appends to runs/connections/<local date>.jsonl; a failure to write is logged by the caller's `onError`, never thrown. */
export function auditTo(runsDir: string, onError: (msg: string) => void = () => {}): Audit {
	return (line) => {
		try {
			const dir = path.join(runsDir, "connections");
			fs.mkdirSync(dir, { recursive: true });
			fs.appendFileSync(path.join(dir, `${localDate(Date.now())}.jsonl`), `${JSON.stringify(line)}\n`);
		} catch (err) {
			onError(`WARN connections audit not written: ${(err as Error).message}`);
		}
	};
}

export type AuditSummary = {
	last_used?: { at: string; persona: string; via: string };
	last_error?: { at: string; persona: string; via: string; error: string; status?: number };
	last_set?: { at: string; slot: string; action: string };
	/** The newest change that is not a slot: an app defined or removed on the Apps page, or a sign-in finished. */
	last_change?: { at: string; action: string };
	/** The newest token answer was a refusal: no accepted token, sign-in, refresh_token change or definition since. */
	refused?: true;
};

/** What a date file held when it was last read, keyed by its path: a file is read again only when its size or time changed. */
const tails = new Map<string, { size: number; mtimeMs: number; lines: AuditLine[] }>();
/** How many date files are held (for a test). */
export const auditCacheSize = () => tails.size;

function tailOf(file: string, tailBytes: number): AuditLine[] {
	const st = fs.statSync(file);
	const had = tails.get(file);
	if (had && had.size === st.size && had.mtimeMs === st.mtimeMs) return had.lines;
	const start = Math.max(0, st.size - tailBytes);
	const buf = Buffer.alloc(st.size - start);
	const fd = fs.openSync(file, "r");
	try {
		fs.readSync(fd, buf, 0, buf.length, start);
	} finally {
		fs.closeSync(fd);
	}
	let text = buf.toString("utf8");
	// A cut in the middle of a line leaves a partial first one: dropped.
	if (start > 0) text = text.slice(text.indexOf("\n") + 1);
	const lines: AuditLine[] = [];
	for (const l of text.split("\n")) {
		try {
			const v = JSON.parse(l);
			if (v && typeof v === "object" && typeof v.connection === "string" && typeof v.at === "string") lines.push(v);
		} catch {}
	}
	tails.set(file, { size: st.size, mtimeMs: st.mtimeMs, lines });
	return lines;
}

/**
 * Per connection, from the audit in runs/connections/: the newest use, the newest failure and the newest change the owner made on
 * the Settings page. Reads only the newest `days` date files (14), the last `tailBytes` (256 KB) of each; the folder is never pruned.
 * A `ui` line counts for the change alone; a token refresh (`oauth`) counts for failures alone.
 */
export function auditSummary(runsDir: string, opts: { days?: number; tailBytes?: number } = {}): Map<string, AuditSummary> {
	const dir = path.join(runsDir, "connections");
	const out = new Map<string, AuditSummary>();
	let files: string[];
	try {
		files = fs.readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().reverse().slice(0, opts.days ?? 14);
	} catch {
		return out;
	}
	// A file that fell out of the newest `days` is not read again: its lines are not kept.
	const keep = new Set(files.map((n) => path.join(dir, n)));
	for (const k of tails.keys()) if (path.dirname(k) === dir && !keep.has(k)) tails.delete(k);
	// Connections whose newest line about the refresh token's standing has been seen: an ok or refused token line, a
	// refresh_token change or a definition. Other failures (a provider that is down) say nothing about it.
	const decided = new Set<string>();
	for (const n of files) {
		let lines: AuditLine[];
		try {
			lines = tailOf(path.join(dir, n), opts.tailBytes ?? 256 * 1024);
		} catch {
			continue;
		}
		for (let i = lines.length - 1; i >= 0; i--) {
			const l = lines[i];
			const sum = out.get(l.connection) ?? {};
			out.set(l.connection, sum);
			if (l.ok && !sum.last_change && ((l.via === "ui" && (l.action === "define" || l.action === "undefine")) || (l.via === "oauth" && l.action === "connect"))) sum.last_change = { at: l.at, action: l.action };
			if (!decided.has(l.connection) && ((l.via === "oauth" && (l.ok || l.refused === true)) || (l.via === "ui" && l.ok && (l.slot === "refresh_token" || l.action === "define" || l.action === "undefine")))) {
				decided.add(l.connection);
				if (l.via === "oauth" && !l.ok) sum.refused = true;
			}
			if (l.via === "ui") {
				if (!sum.last_set && l.ok && l.slot && l.action) sum.last_set = { at: l.at, slot: l.slot, action: l.action };
				continue;
			}
			if (!sum.last_used && l.via !== "oauth") sum.last_used = { at: l.at, persona: l.persona, via: l.via };
			if (!sum.last_error && !l.ok) sum.last_error = { at: l.at, persona: l.persona, via: l.via, error: String(l.error ?? "").slice(0, 200), ...(typeof l.status === "number" ? { status: l.status } : {}) };
		}
	}
	return out;
}

export type CallContext = { persona: string; run?: string; via: Via; card?: string; signal?: AbortSignal };
export type CallResult = {
	text: string;
	isError: boolean;
	status?: number;
	/** Nothing ran: the call never left, or the server answered with a redirect that stands for no action. */
	failed?: boolean;
	/** The request may have been sent and the outcome is not known. */
	unknown?: boolean;
};

export type BrokerOptions = {
	config: ConnectionsConfig;
	store: SecretStore;
	audit: Audit;
	log?: (line: string) => void;
	now?: () => number;
	/** The owner's id: the `persona` of an audit line for a change made on the page. */
	ownerId: string;
	/** What persona-facing text calls the owner: the house's owner.name. */
	ownerName: string;
	/** Tells the owner something once (the id makes it once); the runtime's notice. */
	notice?: (text: string, id: string) => void;
};

const enc = (s: string) => Buffer.from(s).toString("base64");
const ttl = (v: unknown) => (typeof v === "number" && v > 0 ? v * 1000 : 300_000);
/** An OAuth error code as ` (invalid_client)` when it is a plain word, else nothing: never a provider's own text. */
const plain = (e: unknown) => (typeof e === "string" && /^[a-z_]{1,40}$/.test(e) ? ` (${e})` : "");

/** Whether `url` is the connection's origin and inside its path prefix, whole segments only. */
export function within(base: URL, url: URL): boolean {
	if (url.origin !== base.origin) return false;
	const prefix = base.pathname.replace(/\/+$/, "");
	return url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
}

type Token = { value: string; expires: number };

export class Broker {
	readonly config: ConnectionsConfig;
	readonly store: SecretStore;
	private audit: Audit;
	private log: (line: string) => void;
	private now: () => number;
	private opts: BrokerOptions;
	/** What each connection's secrets were when last read: the values to redact, and the credential in use. */
	private secrets = new Map<string, { secret?: string; client_secret?: string; refresh_token?: string }>();
	private tokens = new Map<string, Token>();
	private inflight = new Map<string, Promise<Token>>();
	/** Per connection and slot, bumped by `forget`: a read, refresh or token fetch that began under an older one is stale and holds, writes or caches nothing. */
	private generation = new Map<string, number>();
	/** Connections whose refresh token the Settings page is changing: no refresh starts, and none writes, until `settle`. */
	private changing = new Set<string>();
	/** Every access token seen, and every secret or refresh token since replaced or deleted, kept only to redact it. */
	private seen = new Map<string, Set<string>>();

	constructor(o: BrokerOptions) {
		this.config = o.config;
		this.store = o.store;
		this.audit = o.audit;
		this.log = o.log ?? (() => {});
		this.now = o.now ?? Date.now;
		this.opts = o;
	}

	/** What persona-facing text calls the owner. */
	get ownerName(): string {
		return this.opts.ownerName;
	}

	get(name: string): Connection | undefined {
		return this.config.connections.get(name);
	}

	/**
	 * Adds a definition while running. The name must be free; the caller (the runtime) has made the config effective
	 * (no api connection named like an mcp.json server) and builds the connection's MCP server, if it is one.
	 */
	add(name: string, def: Connection): void {
		if (this.config.connections.has(name)) throw new Error(`${name} is already defined`);
		this.config.connections.set(name, def);
	}

	/**
	 * Removes a definition while running, synchronously: everything held for the name is forgotten (a secret or token
	 * goes to `seen`, still redacted) and its generations are bumped, so a read, refresh or consent that began under the
	 * definition holds nothing and, being a different object from any later one of the name, never sends a credential.
	 */
	remove(name: string): void {
		this.config.connections.delete(name);
		this.config.invalid.delete(name);
		const held = this.secrets.get(name);
		if (held) for (const v of Object.values(held)) if (v) this.seen.set(name, (this.seen.get(name) ?? new Set()).add(v));
		this.secrets.delete(name);
		this.tokens.delete(name);
		this.inflight.delete(name);
		for (const [k, v] of this.consents) if (v.name === name) this.consents.delete(k);
		this.reconnect.delete(name);
		this.unsaved.delete(name);
		this.changing.delete(name);
		// This connection's reconnect notices only: they are kept by name, so `x-2` and `x-store` keep theirs.
		for (const id of this.noticedBy.get(name) ?? []) this.noticed.delete(id);
		this.noticedBy.delete(name);
		for (const slot of ["secret", "client_secret", "refresh_token"] as const) this.generation.set(`${name}/${slot}`, this.gen(name, slot) + 1);
	}

	/** Before a delete: cancels the pending sign-ins of a connection and waits for the refresh it has in flight. Nothing is removed. */
	async quiesce(name: string): Promise<void> {
		for (const [k, v] of this.consents) if (v.name === name) this.consents.delete(k);
		await this.inflight.get(name)?.catch(() => {});
	}

	/** Throws when `c` is no longer the connection of its name: a call that began under a definition never uses a credential of another. */
	private same(c: Connection): void {
		if (this.get(c.name) !== c) throw new Error("its definition changed while this was going on; try again");
	}

	/** Every value of a connection that must never reach a persona, in each form it may be echoed. */
	private values(name: string): string[] {
		const s = this.secrets.get(name) ?? {};
		const c = this.get(name);
		const out = new Set<string>();
		const add = (v: string | undefined) => {
			if (!v) return;
			out.add(v);
			out.add(enc(v));
			out.add(encodeURIComponent(v));
			// URLSearchParams spells a space as + and escapes a little differently: how a query echoes back.
			out.add(new URLSearchParams({ x: v }).toString().slice(2));
		};
		add(s.secret);
		add(s.client_secret);
		add(s.refresh_token);
		for (const t of this.seen.get(name) ?? []) add(t);
		if (c?.auth.kind === "basic" && s.secret) out.add(enc(`${c.auth.username}:${s.secret}`));
		return [...out].filter((v) => v.length >= MIN_REDACT).sort((a, b) => b.length - a.length);
	}

	/** Reads what a connection holds into memory (its secret, or a token), so redaction knows it before the first request; throws why it cannot. */
	async prepare(name: string): Promise<void> {
		const c = this.get(name);
		if (!c) throw new Error(`no connection ${name}`);
		// A static secret is read from the Keychain for each command, so `connection set` reaches the next one. An oauth2
		// kind keeps its cached token: reading it afresh would refresh and rotate on every command.
		if (c.auth.kind === "bearer" || c.auth.kind === "header" || c.auth.kind === "basic" || c.auth.kind === "query") await this.secretOf(c, true);
		else await this.credential(c);
	}

	/** `text` with every secret of the connection replaced by `[secret <name>]`. */
	redact(name: string, text: string): string {
		let out = text;
		for (const v of this.values(name)) out = out.split(v).join(`[secret ${name}]`);
		return out;
	}

	/** Holds a new value of a secret or token; the one it replaces is kept to be redacted, as a deleted one is. */
	private hold(name: string, patch: { secret?: string; client_secret?: string; refresh_token?: string }): void {
		const cur = this.secrets.get(name);
		for (const [k, v] of Object.entries(patch)) {
			const was = cur?.[k as keyof typeof patch];
			if (was && was !== v) this.seen.set(name, (this.seen.get(name) ?? new Set()).add(was));
		}
		this.secrets.set(name, { ...cur, ...patch });
	}

	/**
	 * A slot of a connection was set or deleted in the Keychain behind this broker's back (the Settings page): what the
	 * running broker holds of it is forgotten (the value goes to `seen`, still redacted), the cached access token goes, and
	 * a read of the slot still under way is made stale. A refresh_token also drops the refresh in flight and the flags that
	 * were about the old value; a client_secret or secret leaves the refresh alone, for it holds a rotated token the
	 * provider already issued. No value comes in: the next request reads the Keychain afresh. Returns the way back, for a
	 * write that did not happen: it puts back what was held, if nothing newer was read since. `changing` (the page's
	 * forget before a refresh_token write) also bars every refresh of the connection until `settle`, so none can read the
	 * Keychain's old token, rotate it and write it back after the change.
	 */
	forget(name: string, slot: Slot, changing = false): () => void {
		const held = this.secrets.get(name)?.[slot];
		const was = { unsaved: this.unsaved.has(name), reconnect: this.reconnect.has(name) };
		this.hold(name, { [slot]: undefined });
		this.tokens.delete(name);
		if (slot === "refresh_token") {
			this.inflight.delete(name);
			this.unsaved.delete(name);
			this.reconnect.delete(name);
		}
		this.generation.set(`${name}/${slot}`, this.gen(name, slot) + 1);
		if (changing && slot === "refresh_token") this.changing.add(name);
		return () => {
			if (slot !== "refresh_token" || held === undefined || this.secrets.get(name)?.[slot] !== undefined) return;
			this.hold(name, { [slot]: held });
			if (was.unsaved) this.unsaved.add(name);
			if (was.reconnect) this.reconnect.add(name);
		};
	}

	/** The page's change of a refresh token is over, written or not: refreshes may start again. */
	settle(name: string): void {
		this.changing.delete(name);
	}

	/** Whether a change of the connection's refresh token holds the barrier now: the page's own, or a sign-in's write. */
	isChanging(name: string): boolean {
		return this.changing.has(name);
	}

	private gen = (name: string, slot: Slot) => this.generation.get(`${name}/${slot}`) ?? 0;

	/** Throws when `forget` has run on the slot since `from`: what this request learned is about a value that is gone. */
	private current(name: string, slot: Slot, from: number): void {
		if (this.gen(name, slot) !== from || (slot === "refresh_token" && this.changing.has(name))) throw new Error("its secrets were changed while this was going on; try again");
	}

	/** The static secret, as the Keychain holds it now (`fresh`) or as last read. */
	private async secretOf(c: Connection, fresh = false): Promise<string> {
		const have = this.secrets.get(c.name)?.secret;
		if (have !== undefined && !fresh) return have;
		const a = c.auth as Extract<Auth, { keychain?: unknown }>;
		const ref = "keychain" in a ? a.keychain : undefined;
		for (;;) {
			const g = this.gen(c.name, "secret");
			const v = ref ? await this.store.getRaw(ref) : await this.store.get(c.name, "secret");
			this.same(c);
			if (v === undefined) throw new Error(`${c.name} has no secret: ${cap(this.opts.ownerName)} must run \`${CMD} connection set ${c.name}\``);
			// A change meanwhile (Settings) makes this read old: it is held and used by no one, and the Keychain is asked again.
			if (this.gen(c.name, "secret") !== g) continue;
			this.hold(c.name, { secret: v });
			return v;
		}
	}

	private async slot(c: Connection, slot: "client_secret" | "refresh_token", fresh = false): Promise<string | undefined> {
		const have = this.secrets.get(c.name)?.[slot];
		if (have !== undefined && !fresh) return have;
		for (;;) {
			const g = this.gen(c.name, slot);
			const v = await this.store.get(c.name, slot);
			this.same(c);
			if (this.gen(c.name, slot) !== g) continue;
			if (v !== undefined) this.hold(c.name, { [slot]: v });
			return v;
		}
	}

	/** An access token for an oauth2 connection: cached until 60 s before it expires; one request at a time per connection. */
	private async accessToken(c: Connection, fresh = false, failed?: string): Promise<string> {
		const have = this.tokens.get(c.name);
		if (have && !fresh && have.expires - 60_000 > this.now()) return have.value;
		// `failed` is the token a request was refused with: if the cache already holds another, someone has refreshed since.
		if (have && failed !== undefined && have.value !== failed) return have.value;
		let p = this.inflight.get(c.name);
		if (!p) {
			const mine: Promise<Token> = (c.auth.kind === "oauth2_code" ? this.refreshAccess(c) : this.fetchClientToken(c)).finally(() => {
				// `forget` may have replaced the entry: only its own is removed.
				if (this.inflight.get(c.name) === mine) this.inflight.delete(c.name);
			});
			p = mine;
			this.inflight.set(c.name, p);
		}
		return (await p).value;
	}

	/**
	 * One request to a token endpoint: the client authenticated as the definition says (the secret read from the Keychain
	 * now), the answer read up to 64 KB. The endpoint is asked and never followed: a redirect would carry the client secret
	 * elsewhere. `error` is the OAuth error code when it is a plain word, never the provider's description.
	 */
	private async tokenCall(c: Connection, params: Record<string, string>): Promise<{ status: number; json: { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; error?: unknown } }> {
		const a = c.auth;
		if (a.kind !== "oauth2_client" && a.kind !== "oauth2_code") throw new Error("not an oauth2 connection");
		const form = new URLSearchParams(params);
		// RFC 8707: a sign-in that names the resource it is for (an MCP server's, found by discovery) names it to the token endpoint too.
		if (a.kind === "oauth2_code" && a.authorize_params.resource && !form.has("resource")) form.set("resource", a.authorize_params.resource);
		const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
		if (a.token_auth === "none") form.set("client_id", a.client_id);
		else {
			const secret = await this.slot(c, "client_secret", true);
			if (secret === undefined) throw Object.assign(new Error(`${c.name} has no client_secret: ${cap(this.opts.ownerName)} must run \`${CMD} connection set ${c.name} client_secret\``), { reason: "client_secret" });
			if (a.token_auth === "basic") headers.authorization = `Basic ${enc(`${encodeURIComponent(a.client_id)}:${encodeURIComponent(secret)}`)}`;
			else {
				form.set("client_id", a.client_id);
				form.set("client_secret", secret);
			}
		}
		this.same(c);
		const res = await fetch(a.token_url, { method: "POST", headers, body: form, redirect: "manual", signal: AbortSignal.timeout(30_000) });
		const text = (await res.text()).slice(0, 64 * 1024);
		let json: { access_token?: unknown; error?: unknown } = {};
		try {
			json = JSON.parse(text);
		} catch {}
		return { status: res.status, json };
	}

	private remember(c: Connection, tok: string): Token {
		const seen = this.seen.get(c.name) ?? new Set();
		seen.add(tok);
		this.seen.set(c.name, seen);
		return { value: tok, expires: 0 };
	}

	private audited<T>(c: Connection, run: () => Promise<{ status: number; value: T }>, action?: "connect"): Promise<T> {
		const t0 = this.now();
		return run().then(
			(r) => {
				this.audit({ at: localIso(t0), persona: "-", connection: c.name, via: "oauth", write: false, status: r.status, ok: true, ms: this.now() - t0, ...(action ? { action } : {}) });
				return r.value;
			},
			(err: Error & { status?: number; reason?: ConsentFailure; refused?: boolean }) => {
							const msg = this.redact(c.name, err.message);
				this.audit({ at: localIso(t0), persona: "-", connection: c.name, via: "oauth", write: false, ...(err.status ? { status: err.status } : {}), ok: false, ms: this.now() - t0, error: msg.slice(0, 200), ...(err.refused === true ? { refused: true as const } : {}) });
				throw Object.assign(new Error(`${c.name}: ${msg}`),	{ reason: err.reason, connection: c.name });
			},
		);
	}

	private async fetchClientToken(c: Connection): Promise<Token> {
		const a = c.auth;
		if (a.kind !== "oauth2_client") throw new Error("not an oauth2_client connection");
		const g = this.gen(c.name, "client_secret");
		return this.audited(c, async () => {
			const params: Record<string, string> = { grant_type: "client_credentials" };
			if (a.scopes.length) params.scope = a.scopes.join(" ");
			if (a.audience) params.audience = a.audience;
			const { status, json } = await this.tokenCall(c, params);
			this.same(c);
			if (status >= 300 || typeof json.access_token !== "string" || !json.access_token) throw Object.assign(new Error(`could not get a token: the token endpoint answered ${status}${plain(json.error)}`), { status });
			const tok = { ...this.remember(c, json.access_token), expires: this.now() + ttl(json.expires_in) };
			this.current(c.name, "client_secret", g);
			this.tokens.set(c.name, tok);
			return { status, value: tok };
		});
	}

	// ---- oauth2_code: consent by the owner on the Setup page, then a refresh token in the Keychain ----

	private consents = new Map<string, { name: string; verifier: string; redirect: string; expires: number }>();
	private reconnect = new Set<string>();
	/** Connections whose rotated refresh token the Keychain refused: the token in memory is the only valid one. */
	private unsaved = new Set<string>();

	/** Whether a connection's refresh token was refused: the owner must connect it again. */
	needsConsent(name: string): boolean {
		return this.reconnect.has(name);
	}

	/**
	 * The URL the owner opens to consent: a 32-byte random `state`, held in memory, single use, valid 10 minutes, bound to the
	 * connection, and PKCE S256 every time. `redirect` is the definition's own, else the one given (the runtime's loopback address).
	 */
	startConsent(name: string, redirect: string): string {
		const c = this.get(name);
		if (!c || c.auth.kind !== "oauth2_code") throw new Error(`${name} is not a connection that asks for consent`);
		const a = c.auth;
		const now = this.now();
		for (const [k, v] of this.consents) if (v.expires < now) this.consents.delete(k);
		// A few at once is plenty: the owner is one person with one browser.
		while (this.consents.size >= 20) this.consents.delete(this.consents.keys().next().value!);
		const state = randomBytes(32).toString("hex");
		const verifier = randomBytes(48).toString("base64url");
		const uri = a.redirect_uri ?? redirect;
		this.consents.set(state, { name, verifier, redirect: uri, expires: now + 10 * 60_000 });
		const u = new URL(a.authorize_url);
		for (const [k, v] of Object.entries(a.authorize_params)) u.searchParams.set(k, v);
		u.searchParams.set("response_type", "code");
		u.searchParams.set("client_id", a.client_id);
		u.searchParams.set("redirect_uri", uri);
		if (a.scopes.length) u.searchParams.set("scope", a.scopes.join(" "));
		u.searchParams.set("state", state);
		u.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
		u.searchParams.set("code_challenge_method", "S256");
		return u.href;
	}

	/**
	 * The provider's redirect back with `code` and `state`: the state must be one of ours, unused and unexpired (it is spent
	 * either way). The code is exchanged at the token endpoint with the PKCE verifier and the refresh token goes to the
	 * Keychain, read back, before anything reports success. Returns the connection's name; throws a sentence without
	 * anything the provider or the caller sent.
	 *
	 * The write is a change of the refresh token like the Settings page's: it takes the same barrier (`forget` with
	 * `changing`), which moves the slot's generation, so a refresh in flight is stale and writes and caches nothing, and no
	 * refresh starts until it is over. It waits for that refresh to end, so a rotation write already under way lands
	 * before its own. A sign-in while the page holds the barrier, or one the page changed the slot under, connects nothing.
	 * The access token is cached last, once the refresh token is stored and held.
	 */
	async finishConsent(state: string, code: string): Promise<string> {
		const pend = this.consents.get(state);
		this.consents.delete(state);
		if (!pend || pend.expires < this.now()) throw Object.assign(new Error("this sign-in link is not one that is waiting"), { reason: "state" });
		const c = this.get(pend.name);
		if (!c || c.auth.kind !== "oauth2_code") throw Object.assign(new Error("the connection is gone"), { reason: "state" });
		const moved = (status?: number) => Object.assign(new Error("its refresh token was changed on the Apps page while this was going on; connect it again"), { reason: "changing" as const, ...(status ? { status } : {}) });
		// Before the code is spent: the page's write of the refresh token is under way.
		if (this.changing.has(c.name)) throw moved();
		const g = this.gen(c.name, "refresh_token");
		const gc = this.gen(c.name, "client_secret");
		await this.audited(c, async () => {
			const { status, json } = await this.tokenCall(c, { grant_type: "authorization_code", code, redirect_uri: pend.redirect, code_verifier: pend.verifier });
			this.same(c);
			if (status >= 300 || typeof json.access_token !== "string" || !json.access_token) throw Object.assign(new Error(`the token endpoint answered ${status}${plain(json.error)}`), { status, reason: "provider" });
			if (typeof json.refresh_token !== "string" || !json.refresh_token) throw Object.assign(new Error("the provider sent no refresh token (its scopes may need offline access)"), { status, reason: "no_refresh" });
			const refresh = json.refresh_token;
			const tok = { ...this.remember(c, json.access_token), expires: this.now() + ttl(json.expires_in) };
			if (this.gen(c.name, "refresh_token") !== g || this.changing.has(c.name)) throw moved(status);
			// No await from the check to the barrier. The refresh in flight is dropped by `forget`; it is awaited below.
			const late = this.inflight.get(c.name);
			const undo = this.forget(c.name, "refresh_token", true);
			const mine = this.gen(c.name, "refresh_token");
			const ours = () => this.gen(c.name, "refresh_token") === mine;
			try {
				await late?.catch(() => {});
				this.same(c);
				if (!ours()) throw moved(status);
				// Stored and read back before the connection counts as connected.
				try {
					await this.store.set(c.name, "refresh_token", refresh);
				} catch (err) {
					// Refused: what was held is put back (an unsaved rotated token is the only valid one), unless the write's
					// outcome is unknown, the Keychain reads as written, or the slot changed since.
					const kind = (err as { kind?: string }).kind;
					if (kind !== "timeout" && kind !== "mismatch") {
						const now = await this.store.get(c.name, "refresh_token").catch(() => null);
						if (now !== refresh && ours() && this.get(c.name) === c) undo();
					}
					throw Object.assign(err as Error, { reason: "store" });
				}
				// Deleted (or deleted and made again) while the item was being written: what was just written is not this definition's.
				if (this.get(c.name) !== c) {
					await this.store.delete(c.name, "refresh_token").catch(() => {});
					this.same(c);
				}
				// The page changed the slot during the write: the Keychain holds whichever landed last, and the broker reads it afresh.
				if (!ours()) throw moved(status);
				this.hold(c.name, { refresh_token: refresh });
				this.unsaved.delete(c.name);
				this.reconnect.delete(c.name);
				// The access token was made with the client secret of the exchange: not cached when it changed meanwhile.
				if (this.gen(c.name, "client_secret") === gc) this.tokens.set(c.name, tok);
				return { status, value: undefined };
			} finally {
				// Only its own barrier: after a page change or a delete, the barrier (if any) is someone else's to settle.
				if (ours()) this.settle(c.name);
			}
		}, "connect");
		return c.name;
	}

	/** Refreshes the access token, one request at a time per connection. A rotated refresh token is stored before the new access token is used. */
	private async refreshAccess(c: Connection): Promise<Token> {
		if (this.reconnect.has(c.name)) throw new Error(`${c.name} was refused: ${cap(this.opts.ownerName)} must reconnect it on the Setup page`);
		if (this.changing.has(c.name)) throw new Error(`${c.name}'s refresh token is being changed on the Settings page; try again in a moment`);
		// The refresh token's generation guards what is read and written of it; the client secret's guards the token cached.
		const g = this.gen(c.name, "refresh_token");
		const gc = this.gen(c.name, "client_secret");
		const held = this.secrets.get(c.name)?.refresh_token;
		let old: string | undefined;
		if (this.unsaved.has(c.name)) old = held; // a rotated token the Keychain refused is the only valid one: keep it
		else {
			// The Keychain's value, so `connection set` or `delete` while running counts. A read that fails is not an answer:
			// the token held in memory goes on, and nothing is concluded about the item.
			try {
				old = await this.store.get(c.name, "refresh_token");
			} catch (err) {
				this.same(c);
				if (held === undefined) throw err;
				old = held;
			}
			this.same(c);
			// Deleted or replaced while it was read: the answer is about a value that is gone.
			this.current(c.name, "refresh_token", g);
			if (old === undefined && held !== undefined) {
				// The item is gone while this process held a token: the owner deleted it, which revokes. Never written back.
				const seen = this.seen.get(c.name) ?? new Set();
				seen.add(held);
				this.seen.set(c.name, seen);
				this.hold(c.name, { refresh_token: undefined });
				this.reconnect.add(c.name);
				throw new Error(`${c.name} was deleted: ${cap(this.opts.ownerName)} must reconnect it on the Setup page`);
			}
			if (old !== undefined) this.hold(c.name, { refresh_token: old });
		}
		if (old === undefined) throw new Error(`${c.name} is not connected: ${cap(this.opts.ownerName)} must connect it on the Setup page`);
		return this.audited(c, async () => {
			let r = await this.tokenCall(c, { grant_type: "refresh_token", refresh_token: old! });
			this.same(c);
			this.current(c.name, "refresh_token", g);
			if (r.json.error === "invalid_grant") {
				// The owner may have set a newer one with `connection set` since: one more try with the Keychain's.
				const stored = await this.store.get(c.name, "refresh_token").catch(() => undefined);
				this.same(c);
				// A change (the page, a sign-in) while it was read: neither the read nor the refusal is about the current token.
				this.current(c.name, "refresh_token", g);
				if (stored !== undefined && stored !== old) {
					old = stored;
					this.hold(c.name, { refresh_token: stored });
					r = await this.tokenCall(c, { grant_type: "refresh_token", refresh_token: stored });
					this.same(c);
					this.current(c.name, "refresh_token", g);
				}
			}
			const { status, json } = r;
			if (json.error === "invalid_grant") {
				this.reconnect.add(c.name);
				this.noticeOnce(`conn-${c.name}-${localDate(this.now())}`, `The connection ${c.name} was refused by its provider and needs you to connect it again on the Setup page.`, c.name);
				throw Object.assign(new Error(`was refused: ${cap(this.opts.ownerName)} must reconnect it on the Setup page`), { status, refused: true });
			}
			if (status >= 300 || typeof json.access_token !== "string" || !json.access_token) throw Object.assign(new Error(`could not get a token: the token endpoint answered ${status}${plain(json.error)}`), { status });
			const tok = { ...this.remember(c, json.access_token), expires: this.now() + ttl(json.expires_in) };
			// Before anything is written: a deleted or replaced refresh token is never put back by an answer that came late.
			this.current(c.name, "refresh_token", g);
			if (typeof json.refresh_token === "string" && json.refresh_token && json.refresh_token !== old) {
				// The provider rotated it: the old one may now be dead, so the new one is stored (and read back) first.
				this.hold(c.name, { refresh_token: json.refresh_token });
				try {
					await this.store.set(c.name, "refresh_token", json.refresh_token);
					if (this.get(c.name) !== c) {
						// Deleted while it was written: the item is not this definition's to keep.
						await this.store.delete(c.name, "refresh_token").catch(() => {});
						this.same(c);
					}
					// Only while the slot is as this refresh found it: after a change on the page `unsaved` is about another token.
					if (this.gen(c.name, "refresh_token") === g) this.unsaved.delete(c.name);
				} catch (err) {
					if (this.gen(c.name, "refresh_token") === g) this.unsaved.add(c.name);
					this.log(`ERROR connection ${c.name}: the rotated refresh token could not be stored: ${this.redact(c.name, (err as Error).message)}`);
					this.noticeOnce(`conn-${c.name}-store-${localDate(this.now())}`, `The connection ${c.name} got a new refresh token that could not be saved to the ${this.store.kind === "file" ? "secret store" : "Keychain"}; it works until the runtime restarts, then you will need to connect it again on the Setup page.`, c.name);
				}
			}
			// A rotated token the provider issued stays stored whatever happened to the client secret; only the access token
			// made with the old one is not cached.
			this.current(c.name, "refresh_token", g);
			this.current(c.name, "client_secret", gc);
			this.tokens.set(c.name, tok);
			return { status, value: tok };
		});
	}

	/** One notice to the owner per id (the id carries the day), through the runtime. */
	private noticeOnce(id: string, text: string, name?: string): void {
		if (this.noticed.has(id)) return;
		this.noticed.add(id);
		if (name) this.noticedBy.set(name, (this.noticedBy.get(name) ?? new Set()).add(id));
		this.log(`WARN ${text}`);
		this.opts.notice?.(text, id);
	}
	private noticed = new Set<string>();
	/** The ids in `noticed` per connection, so `remove` clears only its own. */
	private noticedBy = new Map<string, Set<string>>();

	/**
	 * What the Setup page shows of a connection: which slots are set and whether consent is needed. Never a value. A Keychain
	 * that could not answer is no answer about the item: the slot is not counted set and carries `problem` (the failure's kind).
	 */
	async status(name: string): Promise<{ name: string; slots: { slot: string; set: boolean; problem?: "locked" | "timeout" | "failed" }[]; connected?: boolean; needs_consent?: boolean }> {
		const c = this.get(name);
		if (!c) throw new Error(`no connection ${name}`);
		const slots = await Promise.all(
			slotsOf(c).map(async (slot) => {
				try {
					return { slot, set: await this.store.has(name, slot) };
				} catch (err) {
					const kind = (err as { kind?: string }).kind;
					const problem: "locked" | "timeout" | "failed" = kind === "locked" || kind === "timeout" ? kind : "failed";
					return { slot, set: false, problem };
				}
			}),
		);
		return { name, slots, ...(c.auth.kind === "oauth2_code" ? { connected: slots.find((s) => s.slot === "refresh_token")?.set === true && !this.reconnect.has(name), needs_consent: this.reconnect.has(name) } : {}) };
	}

	/** The headers and query a connection's auth adds; the credential itself is read here and nowhere else. */
	async credential(c: Connection, fresh = false, failed?: string): Promise<{ headers: Record<string, string>; query: [string, string][] }> {
		this.same(c);
		const a = c.auth;
		const headers: Record<string, string> = {};
		const query: [string, string][] = [];
		if (a.kind === "none") return { headers, query };
		if (a.kind === "oauth2_client" || a.kind === "oauth2_code") {
			headers.authorization = `Bearer ${await this.accessToken(c, fresh, failed)}`;
			return { headers, query };
		}
		const s = await this.secretOf(c, fresh);
		if (a.kind === "bearer") headers.authorization = `Bearer ${s}`;
		else if (a.kind === "header") headers[a.name.toLowerCase()] = `${a.prefix ?? ""}${s}`;
		else if (a.kind === "basic") headers.authorization = `Basic ${enc(`${a.username}:${s}`)}`;
		else if (a.kind === "query") query.push([a.name, s]);
		return { headers, query };
	}

	/** One audit line for a call of an MCP connection's server (made by the Mcp class, which knows the tool and not the credential). */
	auditMcp(line: { persona: string; run?: string; connection: string; operation: string; via: Via; write: boolean; ok: boolean; ms: number; card?: string; error?: string }): void {
		this.audit({ at: localIso(this.now() - line.ms), ...line, ...(line.error ? { error: this.redact(line.connection, line.error).slice(0, 200) } : {}) });
	}

	/** One audit line for a change the owner made to a slot on the Settings page: the slot, the action and, on a failure, the Keychain's kind word, never a value or a message. */
	auditUi(line: { connection: string; slot: Slot; action: "set" | "delete"; ok: boolean; ms: number; error?: string }): void {
		this.audit({ at: localIso(this.now() - line.ms), persona: this.opts.ownerId, via: "ui", write: true, ...line });
	}

	/** One audit line for an app the owner added or removed on the Apps page: no slot, no definition, on a failure the kind word only. */
	auditChange(line: { connection: string; action: "define" | "undefine"; ok: boolean; ms: number; error?: string }): void {
		this.audit({ at: localIso(this.now() - line.ms), persona: this.opts.ownerId, via: "ui", write: true, ...line });
	}

	/** One audit line for a request a shell made through the proxy: the method and the path under the base URL, never the query or a body. */
	auditShell(line: { persona: string; run?: string; connection: string; method: string; path_template: string; write: boolean; status?: number; ok: boolean; ms: number; error?: string; outcome?: "failed" | "unknown" }): void {
		this.audit({ at: localIso(this.now() - line.ms), ...line, via: "shell", ...(line.error ? { error: this.redact(line.connection, line.error).slice(0, 200) } : {}) });
	}

	/**
	 * The fetch an MCP connection's transport uses: every request must be for the connection's own origin and path prefix,
	 * gets the credential added from what the connection holds (read again on a 401 or 403, retried once if it changed) and
	 * never follows a redirect, so the credential cannot leave. An error answer's body is redacted here, since the SDK puts
	 * it into the error it throws; results are redacted by the Mcp class.
	 */
	fetchFor(name: string): typeof fetch {
		const c = this.get(name);
		if (c?.type !== "mcp") throw new Error(`${name} is not an MCP connection`);
		const base = new URL(c.url);
		return async (input, init) => {
			const url = new URL(typeof input === "string" || input instanceof URL ? input : (input as Request).url);
			if (!within(base, url)) throw new Error(`request to ${url.origin} refused: credentials stay on ${base.host}`);
			const send = (cred: { headers: Record<string, string> }) => {
				const headers = new Headers(init?.headers);
				for (const [k, v] of Object.entries(cred.headers)) headers.set(k, v);
				this.same(c);
				return fetch(url, { ...init, headers, redirect: "manual" });
			};
			let cred = await this.credential(c);
			let res = await send(cred);
			if (retriable(c, res.status)) {
				const again = await this.credential(c, true, bearerOf(cred)).catch(() => cred);
				if (JSON.stringify(again) !== JSON.stringify(cred)) {
					await res.body?.cancel().catch(() => {});
					cred = again;
					res = await send(cred);
				}
			}
			if (res.status < 400) return res;
			const headers = new Headers(res.headers);
			headers.delete("content-length");
			headers.delete("content-encoding");
			return new Response(this.redact(name, await res.text()), { status: res.status, statusText: res.statusText, headers });
		};
	}

	/** The URL of an operation with these arguments, or why it cannot be built. Path parameters are escaped, never `.` or `..`, and hold no `/`, `\` or `%`. */
	buildUrl(c: ApiConnection, op: Operation, args: Record<string, unknown>): URL {
		const base = new URL(c.base_url);
		const given = new Set(Object.keys(args));
		const params = paramsOf(op);
		let p = op.path;
		for (const name of params) {
			given.delete(name);
			const v = args[name];
			const s = typeof v === "number" ? String(v) : v;
			if (typeof s !== "string" || !s || s === "." || s === ".." || /[\0-\x1f\x7f]/.test(s)) throw new Error(`argument ${name} must be a non-empty value, not . or ..`);
			// One whole segment: escaped, a slash or a percent could still become a path step at a server that decodes `%2F` or `%2e` before routing.
			if (/[/\\%]/.test(s)) throw new Error(`argument ${name} is one path segment: it may not hold /, \\ or %`);
			p = p.replace(`{${name}}`, encodeURIComponent(s));
		}
		const url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, "")}${p}`);
		const q = args.query;
		given.delete("query");
		if (q !== undefined) {
			if (typeof q !== "object" || q === null || Array.isArray(q)) throw new Error("query must be an object");
			for (const [k, v] of Object.entries(q)) {
				if (!op.query.includes(k)) throw new Error(`query ${k} is not one of ${op.query.join(", ") || "(none)"}`);
				if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new Error(`query ${k} must be text, a number or true/false`);
				url.searchParams.append(k, String(v));
			}
		}
		given.delete("body");
		if (args.body !== undefined && !op.body) throw new Error("this operation takes no body");
		if (given.size) throw new Error(`unknown argument ${[...given].join(", ")}`);
		if (!within(base, url)) throw new Error("the URL leaves the connection's base URL");
		return url;
	}

	/**
	 * One operation of an api connection. Never throws: a failure is `{isError}` with a sentence, redacted. `failed` says
	 * nothing ran (the connection refused or the host does not exist), `unknown` that the request may have been sent.
	 */
	async callApi(name: string, operation: string, args: Record<string, unknown>, ctx: CallContext): Promise<CallResult> {
		const t0 = this.now();
		const c = this.get(name);
		const op = c?.type === "api" ? c.operations[operation] : undefined;
		const line = (extra: Partial<AuditLine>): AuditLine => ({ at: localIso(t0), persona: ctx.persona, ...(ctx.run ? { run: ctx.run } : {}), connection: name, operation, via: ctx.via, write: op ? !op.read : true, ok: false, ms: this.now() - t0, ...(ctx.card ? { card: ctx.card } : {}), ...extra });
		if (!c || c.type !== "api" || !op) {
			const why = `${name} has no operation ${operation}.`;
			this.audit(line({ error: why, outcome: "failed" }));
			return { text: why, isError: true, failed: true };
		}
		let status: number | undefined;
		try {
			const r = await this.send(c, op, args, ctx.signal);
			status = r.status;
			// A write's redirect is not followed; what it means for the write depends on the status. 303 means the server did
			// the work and points at the result; 307 and 308 repeat the method elsewhere, so it did nothing here; 301 and 302 say nothing.
			const acted = r.refused === true && !op.read && status === 303;
			const outcome = r.refused && !op.read && !acted ? (status === 307 || status === 308 ? "failed" : "unknown") : undefined;
			this.audit(line({ status, ok: (status < 400 && !r.refused) || acted, ...(r.refused ? { error: "redirect not followed" } : {}), ...(outcome ? { outcome } : {}) }));
			if (outcome === "unknown") return { text: `${name} ${operation} did not report back: ${r.text}${mayHaveRun(this.opts.ownerName)}`, isError: true, status, unknown: true };
			return { text: r.text, isError: (status >= 400 || r.refused === true) && !acted, status, ...(outcome === "failed" ? { failed: true } : {}) };
		} catch (err) {
			const e = err as Error & { ran?: boolean };
			const text = escapeControls(this.redact(name, e.message)).slice(0, 500);
			// Only a refused connection or a missing host is certain not to have run; a failure after the request left is not,
			// for a write. A read changed nothing, so it is just failed and can be asked again.
			const unknown = e.ran === true && !op.read;
			this.audit(line({ ok: false, error: text.slice(0, 200), outcome: unknown ? "unknown" : "failed" }));
			return { text: unknown ? `${name} ${operation} did not report back: ${text}${mayHaveRun(this.opts.ownerName)}` : e.ran === true ? `${name} ${operation} could not be read: ${text}. Try again.` : `${name} ${operation} failed (did not run): ${text}`, isError: true, ...(unknown ? { unknown } : { failed: true }) };
		}
	}

	private async send(c: ApiConnection, op: Operation, args: Record<string, unknown>, outer?: AbortSignal): Promise<{ status: number; text: string; refused?: boolean }> {
		let url = this.buildUrl(c, op, args);
		const base = new URL(c.base_url);
		const body = op.body && args.body !== undefined ? JSON.stringify(args.body) : undefined;
		let method = op.method;
		const signal = outer ? AbortSignal.any([outer, AbortSignal.timeout(CALL_MS)]) : AbortSignal.timeout(CALL_MS);
		let retried = false;
		let cred = await this.credential(c);
		for (let hops = 0; ; ) {
			const target = new URL(url);
			for (const [k, v] of cred.query) target.searchParams.set(k, v);
			const headers: Record<string, string> = { accept: "application/json", "user-agent": "bots-pi", ...lower(c.headers), ...cred.headers };
			if (body !== undefined && method !== "GET" && method !== "HEAD") headers["content-type"] = "application/json";
			let res: Response;
			this.same(c);
			try {
				res = await fetch(target, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body, redirect: "manual", signal });
			} catch (err) {
				const cause = (err as { cause?: { code?: string; message?: string } }).cause;
				const code = cause?.code ?? (cause?.message === "bad port" ? "EBADPORT" : "");
				const e = new Error(code ? `${code}` : (err as Error).name === "TimeoutError" ? "no answer in 120 s" : (err as Error).name === "AbortError" ? "aborted" : "the request failed") as Error & { ran?: boolean };
				e.ran = !["ECONNREFUSED", "ENOTFOUND", "EBADPORT"].includes(code);
				throw e;
			}
			if (res.status >= 300 && res.status < 400 && res.status !== 304) {
				const loc = res.headers.get("location");
				await res.body?.cancel().catch(() => {});
				let next: URL | undefined;
				try {
					next = loc ? new URL(loc, target) : undefined;
				} catch {}
				const safe = (method === "GET" || method === "HEAD") && next && within(base, next) && hops < MAX_REDIRECTS;
				if (!safe || !next) return { status: res.status, text: `HTTP ${res.status}: redirect to ${next ? next.origin : "an unreadable address"} not followed: credentials stay on ${base.host}`, refused: true };
				// The credential is added again on the next hop, from what this connection holds, never from the Location.
				next.searchParams.delete(c.auth.kind === "query" ? c.auth.name : "\0");
				url = next;
				hops++;
				continue;
			}
			if (retriable(c, res.status) && !retried) {
				// The Keychain or the token may have changed under a running runtime: read once more, retry only if it differs.
				const again = await this.credential(c, true, bearerOf(cred)).catch(() => cred);
				if (JSON.stringify(again) !== JSON.stringify(cred)) {
					await res.body?.cancel().catch(() => {});
					cred = again;
					retried = true;
					continue;
				}
			}
			// The server has answered: an error from here on (the body cut off, say) leaves the outcome unknown, never "did not run".
			try {
				return { status: res.status, text: await this.render(c.name, res) };
			} catch (err) {
				throw Object.assign(new Error(`the answer could not be read (${(err as Error).name === "TimeoutError" ? "no answer in 120 s" : "connection lost"})`), { ran: true });
			}
		}
	}

	/** `HTTP <status> (<type>)`, the kept headers, then the body: redacted, hidden characters escaped, capped. */
	private async render(name: string, res: Response): Promise<string> {
		const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
		const head = [`HTTP ${res.status} (${type || "no content type"})`];
		for (const h of KEPT_HEADERS.slice(1)) {
			const v = res.headers.get(h);
			if (v) head.push(`${h}: ${v}`);
		}
		const raw = await readCapped(res, READ_CAP);
		const textual = !type || /^text\/|json|xml|javascript|x-www-form-urlencoded|yaml/.test(type);
		if (!textual) return this.redact(name, `${head.join("\n")}\n[${raw.length}${raw.length >= READ_CAP ? "+" : ""} bytes of ${type} not shown]`);
		let body = raw.toString("utf8");
		if (/json/.test(type))
			try {
				body = JSON.stringify(JSON.parse(body), null, 1);
			} catch {}
		const shown = renderResult({ content: [{ type: "text", text: escapeControls(this.redact(name, body)) }] }).text;
		return `${this.redact(name, head.join("\n"))}\n\n${shown}`;
	}
}

/**
 * Whether an answer of this status may mean a stale credential. A static secret may have been changed by `connection set`,
 * on a 401 or a 403; a token is refreshed on a 401 only: a 403 is a missing scope (RFC 6750), which a new token would not fix.
 */
function retriable(c: Connection, status: number): boolean {
	if (c.auth.kind === "none") return false;
	return status === 401 || (status === 403 && c.auth.kind !== "oauth2_client" && c.auth.kind !== "oauth2_code");
}

/** The token a credential carries, when it is a bearer one. */
const bearerOf = (cred: { headers: Record<string, string> }) => /^Bearer (.+)$/.exec(cred.headers.authorization ?? "")?.[1];

const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

async function readCapped(res: Response, cap: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let n = 0;
	const reader = res.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(Buffer.from(value));
		n += value.length;
		if (n >= cap) {
			await reader.cancel().catch(() => {});
			break;
		}
	}
	return Buffer.concat(chunks).subarray(0, cap);
}

/** The connector for the servers that are MCP connections: the SDK's transport over the broker's fetch. Any other server goes to `other`. */
export function mcpConnector(broker: Broker, other: Connector, timeoutMs = 15_000): Connector {
	return async (name, server) => {
		if (broker.get(name)?.type !== "mcp") return other(name, server);
		const client = new Client({ name: "bots", version: "1.0.0" });
		await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { fetch: broker.fetchFor(name) }), { timeout: timeoutMs });
		return client;
	};
}
