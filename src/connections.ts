// Connections: the credentials the runtime holds for a persona, so a persona never sees one. The owner defines them in
// ~/.config/bots/connections.json ({connections: {name: def}}), a file nothing sandboxed can write; the secrets live in
// the macOS Keychain (src/keychain.ts). An `api` connection is a REST base URL with named operations; an `mcp` connection
// is an MCP server whose requests carry the credential. One bad definition is listed as invalid and does not break the
// others. The file is read at startup, like mcp.json.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";

export const CONNECTIONS_FILE = path.join(os.homedir(), ".config", "bots", "connections.json");
export const CONN_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PARAM = /^[a-z][a-z0-9_]{0,31}$/;
const QUERY_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
/** The sign-in parameters the runtime sets itself: an extra one cannot carry them. */
const RUNTIME_AUTHORIZE_PARAMS = ["state", "code_challenge", "code_challenge_method", "client_id", "redirect_uri", "response_type", "scope"];
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
/** Headers a definition may not set: the credential, the connection's own framing and anything that routes. */
const FIXED_NOT = new Set(["authorization", "cookie", "proxy-authorization", "host", "content-length", "content-type", "transfer-encoding", "connection", "accept-encoding"]);
/** The only part of a keychain item's name a definition may use. */
const KEYCHAIN_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** What is stored for a connection, one Keychain item each. */
export type Slot = "secret" | "client_secret" | "refresh_token";

export type KeychainRef = { service: string; account: string };
export type Auth =
	| { kind: "none" }
	| { kind: "bearer"; keychain?: KeychainRef }
	| { kind: "header"; name: string; prefix?: string; keychain?: KeychainRef }
	| { kind: "basic"; username: string; keychain?: KeychainRef }
	| { kind: "query"; name: string; keychain?: KeychainRef }
	| { kind: "oauth2_client"; token_url: string; client_id: string; scopes: string[]; audience?: string; token_auth: "basic" | "post" }
	| { kind: "oauth2_code"; authorize_url: string; token_url: string; client_id: string; scopes: string[]; authorize_params: Record<string, string>; redirect_uri?: string; token_auth: "basic" | "post" | "none" };

export type Operation = { method: string; path: string; query: string[]; body: boolean; read: boolean; description?: string };
/** What a shell may reach of an api connection: the git smart-HTTP paths (`true`) or exactly these. */
export type ShellReach = { paths: string[]; methods: string[] };

export type ApiConnection = { type: "api"; name: string; base_url: string; description?: string; headers: Record<string, string>; auth: Auth; operations: Record<string, Operation>; shell?: ShellReach | true };
export type McpConnection = { type: "mcp"; name: string; url: string; description?: string; auth: Auth; reads: string[] };
export type Connection = ApiConnection | McpConnection;

export type ConnectionsConfig = { file: string; connections: Map<string, Connection>; invalid: Map<string, string>; error?: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 2000 && !/[\0-\x1f\x7f]/.test(v);

function only(o: Record<string, unknown>, keys: string[], what: string): void {
	for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`${what}: unknown field \`${k}\` (${keys.join(", ")})`);
}

export const isLoopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/**
 * A URL a connection may talk to: https, or http on this Mac; no credentials or fragment in it, and no query unless `query` (an MCP server's
 * address, which some services make per user, `?user_id=...`: requests still go only to its origin and path, which `within` compares).
 */
export function parseBase(v: unknown, what: string, opts: { query?: boolean } = {}): URL {
	if (!str(v)) throw new Error(`${what} must be a URL`);
	let u: URL;
	try {
		u = new URL(v);
	} catch {
		throw new Error(`${what} is not a URL`);
	}
	if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) throw new Error(`${what} must be https (http only for localhost or 127.0.0.1)`);
	if (u.username || u.password) throw new Error(`${what} may not hold a user name or password`);
	if ((u.search && !opts.query) || u.hash) throw new Error(`${what} may not hold a ${opts.query ? "fragment" : "query or fragment"}`);
	if (/%2e|%2f|%5c|\\/i.test(u.pathname) || u.pathname.split("/").some((s) => s === "." || s === "..")) throw new Error(`${what} has a dot segment or an encoded slash`);
	return u;
}

/** The URL as one base: origin plus path without a trailing slash. */
export const baseOf = (u: URL): string => `${u.origin}${u.pathname.replace(/\/+$/, "")}`;

function keychainRef(v: unknown): KeychainRef | undefined {
	if (v === undefined) return undefined;
	if (!isObj(v)) throw new Error("auth.keychain must be {service, account}");
	only(v, ["service", "account"], "auth.keychain");
	if (typeof v.service !== "string" || !KEYCHAIN_NAME.test(v.service) || typeof v.account !== "string" || !KEYCHAIN_NAME.test(v.account))
		throw new Error("auth.keychain: service and account are letters, digits and . _ - only");
	return { service: v.service, account: v.account };
}

function scopes(v: unknown): string[] {
	if (v === undefined) return [];
	if (!Array.isArray(v) || v.some((s) => !str(s) || /\s/.test(s as string))) throw new Error("auth.scopes must be a list of scope names");
	return v as string[];
}

function parseAuth(v: unknown, mcp: boolean): Auth {
	if (v === undefined) return { kind: "none" };
	if (!isObj(v) || typeof v.kind !== "string") throw new Error("auth must be {kind: ...}");
	const k = v.kind;
	if (k === "none") {
		only(v, ["kind"], "auth");
		return { kind: "none" };
	}
	if (k === "bearer") {
		only(v, ["kind", "keychain"], "auth");
		return { kind: "bearer", keychain: keychainRef(v.keychain) };
	}
	if (k === "header") {
		only(v, ["kind", "name", "prefix", "keychain"], "auth");
		if (typeof v.name !== "string" || !HEADER_NAME.test(v.name) || (FIXED_NOT.has(v.name.toLowerCase()) && v.name.toLowerCase() !== "authorization") || v.name.toLowerCase().startsWith("proxy-"))
			throw new Error("auth.name must be a header name such as X-Api-Key");
		if (v.prefix !== undefined && (typeof v.prefix !== "string" || v.prefix.length > 40 || /[\0-\x1f\x7f]/.test(v.prefix))) throw new Error("auth.prefix must be short text");
		return { kind: "header", name: v.name, ...(v.prefix ? { prefix: v.prefix } : {}), keychain: keychainRef(v.keychain) };
	}
	if (k === "basic") {
		only(v, ["kind", "username", "keychain"], "auth");
		if (!str(v.username) || (v.username as string).includes(":")) throw new Error("auth.username must be text without a colon");
		return { kind: "basic", username: v.username as string, keychain: keychainRef(v.keychain) };
	}
	if (k === "query") {
		if (mcp) throw new Error("auth.kind query is for api connections");
		only(v, ["kind", "name", "keychain"], "auth");
		if (typeof v.name !== "string" || !QUERY_NAME.test(v.name)) throw new Error("auth.name must be a query parameter name");
		return { kind: "query", name: v.name, keychain: keychainRef(v.keychain) };
	}
	if (k === "oauth2_client" || k === "oauth2_code") {
		const code = k === "oauth2_code";
		only(v, code ? ["kind", "authorize_url", "token_url", "client_id", "scopes", "authorize_params", "redirect_uri", "token_auth"] : ["kind", "token_url", "client_id", "scopes", "audience", "token_auth"], "auth");
		const token = baseUrlOnly(v.token_url, "auth.token_url");
		if (!str(v.client_id)) throw new Error("auth.client_id must be text");
		const ta = v.token_auth ?? "basic";
		if (ta !== "basic" && ta !== "post" && !(code && ta === "none")) throw new Error(`auth.token_auth must be ${code ? "basic, post or none" : "basic or post"}`);
		if (!code) {
			if (v.audience !== undefined && !str(v.audience)) throw new Error("auth.audience must be text");
			return { kind: "oauth2_client", token_url: token, client_id: v.client_id as string, scopes: scopes(v.scopes), ...(v.audience ? { audience: v.audience as string } : {}), token_auth: ta as "basic" | "post" };
		}
		const params = v.authorize_params ?? {};
		if (!isObj(params) || Object.entries(params).some(([a, b]) => !QUERY_NAME.test(a) || !str(b))) throw new Error("auth.authorize_params must map names to text");
		const set = Object.keys(params).find((a) => RUNTIME_AUTHORIZE_PARAMS.includes(a));
		if (set) throw new Error(`auth.authorize_params cannot hold ${set}: the runtime sets it${set === "scope" ? "; scopes go in the scopes list" : ""}`);
		let redirect: string | undefined;
		if (v.redirect_uri !== undefined) {
			const r = parseBase(v.redirect_uri, "auth.redirect_uri");
			redirect = r.href;
		}
		return {
			kind: "oauth2_code",
			authorize_url: baseUrlOnly(v.authorize_url, "auth.authorize_url"),
			token_url: token,
			client_id: v.client_id as string,
			scopes: scopes(v.scopes),
			authorize_params: params as Record<string, string>,
			...(redirect ? { redirect_uri: redirect } : {}),
			token_auth: ta as "basic" | "post" | "none",
		};
	}
	throw new Error(`auth.kind ${JSON.stringify(k)} is not none, bearer, header, basic, query, oauth2_client or oauth2_code`);
}

/** An https URL for a token or authorize endpoint (a query is allowed there: some providers want one). */
function baseUrlOnly(v: unknown, what: string): string {
	if (!str(v)) throw new Error(`${what} must be a URL`);
	let u: URL;
	try {
		u = new URL(v);
	} catch {
		throw new Error(`${what} is not a URL`);
	}
	if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) throw new Error(`${what} must be https (http only for localhost or 127.0.0.1)`);
	if (u.username || u.password || u.hash) throw new Error(`${what} may not hold a user name, password or fragment`);
	return u.href;
}

/** Whether a path template is `/a/{param}/b`: whole segments only, no dot segment, no query, no escapes. */
export function parseTemplate(v: unknown, what: string): { template: string; params: string[] } {
	if (typeof v !== "string" || !v.startsWith("/") || v.length > 300 || /[?#%\\\0-\x1f\x7f]/.test(v)) throw new Error(`${what} must be a path starting with /`);
	const params: string[] = [];
	for (const seg of v.slice(1).split("/")) {
		if (seg === "." || seg === "..") throw new Error(`${what} has a dot segment`);
		const m = /^\{([^{}]*)\}$/.exec(seg);
		if (m) {
			if (!PARAM.test(m[1])) throw new Error(`${what}: parameter {${m[1]}} must be lowercase letters, digits and _`);
			if (m[1] === "query" || m[1] === "body") throw new Error(`${what}: a parameter may not be called ${m[1]}`);
			if (params.includes(m[1])) throw new Error(`${what}: parameter {${m[1]}} twice`);
			params.push(m[1]);
		} else if (/[{}]/.test(seg)) throw new Error(`${what}: a parameter is a whole segment, {name}`);
	}
	return { template: v, params };
}

function parseOperation(name: string, v: unknown): Operation {
	const what = `operation ${name}`;
	if (!/^[a-z][a-z0-9_]{0,47}$/.test(name)) throw new Error(`${what}: the name is lowercase letters, digits and _`);
	if (!isObj(v)) throw new Error(`${what} must be a mapping`);
	only(v, ["method", "path", "query", "body", "read", "description"], what);
	const method = typeof v.method === "string" ? v.method.toUpperCase() : "";
	if (!METHODS.includes(method)) throw new Error(`${what}: method is one of ${METHODS.join(", ")}`);
	parseTemplate(v.path, `${what}.path`);
	const query = v.query ?? [];
	if (!Array.isArray(query) || query.some((q) => typeof q !== "string" || !QUERY_NAME.test(q)) || new Set(query).size !== query.length) throw new Error(`${what}.query must be a list of parameter names`);
	for (const f of ["body", "read"] as const) if (v[f] !== undefined && typeof v[f] !== "boolean") throw new Error(`${what}.${f} must be true or false`);
	if (v.body === true && (method === "GET" || method === "HEAD")) throw new Error(`${what}: ${method} takes no body`);
	if (v.description !== undefined && (!str(v.description) || (v.description as string).length > 300)) throw new Error(`${what}.description must be short text`);
	return { method, path: v.path as string, query: query as string[], body: v.body === true, read: v.read === true, ...(v.description ? { description: v.description as string } : {}) };
}

function parseShell(v: unknown): ShellReach | true | undefined {
	if (v === undefined || v === false) return undefined;
	if (v === true) return true;
	if (!isObj(v)) throw new Error("shell must be true or {paths, methods}");
	only(v, ["paths", "methods"], "shell");
	if (!Array.isArray(v.paths) || !v.paths.length || v.paths.length > 50) throw new Error("shell.paths must list the paths a shell may reach");
	const paths = v.paths.map((p, i) => parseTemplate(p, `shell.paths[${i}]`).template);
	if (!Array.isArray(v.methods) || !v.methods.length || v.methods.some((m) => typeof m !== "string" || !METHODS.includes(m))) throw new Error(`shell.methods must list some of ${METHODS.join(", ")}`);
	return { paths, methods: [...new Set(v.methods as string[])] };
}

/** One definition checked; throws a sentence that names what is wrong. */
export function parseConnection(name: string, v: unknown): Connection {
	if (!CONN_NAME.test(name)) throw new Error("the name is lowercase letters, digits, - and _, at most 32");
	if (!isObj(v)) throw new Error("a definition is a mapping");
	if (v.description !== undefined && (!str(v.description) || (v.description as string).length > 200)) throw new Error("description must be short text");
	const description = v.description as string | undefined;
	if (v.type === "api") {
		only(v, ["type", "base_url", "description", "headers", "auth", "operations", "shell"], "api connection");
		const base = baseOf(parseBase(v.base_url, "base_url"));
		const headers = v.headers ?? {};
		if (!isObj(headers) || Object.entries(headers).some(([k, h]) => !HEADER_NAME.test(k) || FIXED_NOT.has(k.toLowerCase()) || k.toLowerCase().startsWith("proxy-") || !str(h)))
			throw new Error("headers must map header names to fixed text (never the credential, Authorization, Cookie or framing headers)");
		if (!isObj(v.operations) || !Object.keys(v.operations).length) throw new Error("operations must name at least one operation");
		const operations: Record<string, Operation> = {};
		for (const [n, o] of Object.entries(v.operations)) operations[n] = parseOperation(n, o);
		return { type: "api", name, base_url: base, ...(description ? { description } : {}), headers: headers as Record<string, string>, auth: parseAuth(v.auth, false), operations, shell: parseShell(v.shell) };
	}
	if (v.type === "mcp") {
		only(v, ["type", "url", "description", "auth", "reads"], "mcp connection");
		const url = parseBase(v.url, "url", { query: true }).href;
		const reads = v.reads ?? [];
		if (!Array.isArray(reads) || reads.some((r) => typeof r !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(r))) throw new Error("reads must list tool names; every other tool asks first");
		return { type: "mcp", name, url, ...(description ? { description } : {}), auth: parseAuth(v.auth, true), reads: reads as string[] };
	}
	throw new Error('type must be "api" or "mcp"');
}

/** Every definition of a `connections` mapping that parses, and why each other did not. */
function parseMap(out: ConnectionsConfig, map: Record<string, unknown>): void {
	for (const [name, v] of Object.entries(map)) {
		try {
			out.connections.set(name, parseConnection(name, v));
		} catch (err) {
			out.invalid.set(name, (err as Error).message.slice(0, 300));
		}
	}
}

/** `connections.json`: every definition that parses, and why each other did not. `error` when the file cannot be read. */
export function readConnections(file: string = CONNECTIONS_FILE): ConnectionsConfig {
	const out: ConnectionsConfig = { file, connections: new Map(), invalid: new Map() };
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (err) {
		// No file is no connections, not a fault.
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") out.error = `${file} is unreadable: ${(err as Error).message}`;
		return out;
	}
	const map = isObj(raw) ? raw.connections : undefined;
	if (!isObj(map)) {
		out.error = `${file} has no connections mapping`;
		return out;
	}
	parseMap(out, map);
	return out;
}

/** Whether a JSON text names a key twice in one object (JSON.parse keeps the last and says nothing). */
export function hasDuplicateKeys(text: string): boolean {
	let i = 0;
	const ws = () => {
		while (i < text.length && " \t\n\r".includes(text[i])) i++;
	};
	const string = (): string => {
		const start = i++;
		while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
		i++;
		return JSON.parse(text.slice(start, i)) as string;
	};
	let dup = false;
	const value = (): void => {
		ws();
		const c = text[i];
		if (c === "{") {
			i++;
			const keys = new Set<string>();
			ws();
			if (text[i] === "}") return void i++;
			for (;;) {
				ws();
				const k = string();
				if (keys.has(k)) dup = true;
				keys.add(k);
				ws();
				i++; // the colon
				value();
				ws();
				if (text[i++] === "}") return;
			}
		} else if (c === "[") {
			i++;
			ws();
			if (text[i] === "]") return void i++;
			for (;;) {
				value();
				ws();
				if (text[i++] === "]") return;
			}
		} else if (c === '"') string();
		else while (i < text.length && !",}] \t\n\r".includes(text[i])) i++;
	};
	try {
		value();
	} catch {
		return false;
	}
	return dup;
}

/** The file as the Apps page needs it: the parsed config, the raw top level, a hash of its bytes and why it cannot be written, if so. */
export type ConnectionsFile = {
	config: ConnectionsConfig;
	/** The file's top-level object, as read (other keys and invalid entries are kept when the page writes). */
	top: Record<string, unknown>;
	/** sha256 of the file's bytes, or `absent` when there is no file. */
	hash: string;
	mode?: number;
	/** Why the page may not write the file (a link, unreadable, not valid, duplicate keys), as a sentence. */
	problem?: string;
};

export const ABSENT = "absent";

export function readConnectionsFile(file: string = CONNECTIONS_FILE): ConnectionsFile {
	const config: ConnectionsConfig = { file, connections: new Map(), invalid: new Map() };
	let st: fs.Stats;
	try {
		st = fs.lstatSync(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { config, top: {}, hash: ABSENT };
		return { config, top: {}, hash: ABSENT, problem: `${file} cannot be read` };
	}
	if (st.isSymbolicLink()) return { config, top: {}, hash: ABSENT, problem: `${file} is a link; the page does not write through a link. Edit it by hand` };
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(file);
	} catch {
		return { config, top: {}, hash: ABSENT, problem: `${file} cannot be read` };
	}
	const hash = createHash("sha256").update(bytes).digest("hex");
	const text = bytes.toString("utf8");
	const mode = st.mode & 0o777;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { config, top: {}, hash, mode, problem: `${file} is not valid JSON. Fix it by hand` };
	}
	if (!isObj(raw) || !isObj(raw.connections)) return { config, top: {}, hash, mode, problem: `${file} has no connections mapping. Fix it by hand` };
	if (hasDuplicateKeys(text)) return { config, top: raw, hash, mode, problem: `${file} names a key twice. Fix it by hand` };
	parseMap(config, raw.connections);
	return { config, top: raw, hash, mode };
}

export class ConnectionsFileError extends Error {
	kind: "stale" | "unwritable" | "exists" | "missing" | "io";
	constructor(message: string, kind: ConnectionsFileError["kind"]) {
		super(message);
		this.kind = kind;
	}
}

/**
 * Adds (`def` given) or removes (`def` undefined) one entry of connections.json, atomically: the file is re-read and its hash
 * compared with `expectHash` first and again just before the rename, the new text goes to a temp file in the same folder with
 * the old file's mode (0600 for a new one) and is synced, renamed over the file and the folder synced. Other entries (invalid
 * ones too) and other top-level keys are kept as they were; the file is re-serialized with two-space indentation. Never writes
 * through a link. Returns the new hash.
 */
export function writeConnection(file: string, expectHash: string, name: string, def: unknown | undefined, opts: { beforeRename?: () => void; log?: (line: string) => void } = {}): string {
	const now = readConnectionsFile(file);
	if (now.hash !== expectHash) throw new ConnectionsFileError("connections.json changed since the page loaded", "stale");
	if (now.problem) throw new ConnectionsFileError(now.problem, "unwritable");
	const current = isObj(now.top.connections) ? now.top.connections : {};
	const has = Object.hasOwn(current, name);
	if (def !== undefined && has) throw new ConnectionsFileError(`${name} is already defined`, "exists");
	if (def === undefined && !has) throw new ConnectionsFileError(`${name} is not in the file`, "missing");
	// Object.fromEntries, never `obj[name] =`: a name cannot reach a prototype.
	const entries = Object.entries(current).filter(([k]) => k !== name);
	const connections = Object.fromEntries(def === undefined ? entries : [...entries, [name, def]]);
	// `connections` keeps its place among the other top-level keys; a new file has only it.
	const ordered = Object.fromEntries(Object.keys(now.top).length ? Object.entries(now.top).map(([k, v]) => [k, k === "connections" ? connections : v]) : [["connections", connections]]);
	const text = `${JSON.stringify(ordered, null, 2)}\n`;
	const dir = path.dirname(file);
	const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(8).toString("hex")}.tmp`);
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const fd = fs.openSync(tmp, "wx", now.mode ?? 0o600);
		try {
			fs.writeFileSync(fd, text);
			fs.fchmodSync(fd, now.mode ?? 0o600);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		opts.beforeRename?.();
		// Once more, as close to the rename as there is: a hand edit since the first read is not overwritten.
		if (readConnectionsFile(file).hash !== expectHash) throw new ConnectionsFileError("connections.json changed since the page loaded", "stale");
		fs.renameSync(tmp, file);
		// The rename committed the write: a directory that will not sync after it is logged, never answered as a write that did not happen.
		try {
			const dfd = fs.openSync(dir, "r");
			try {
				fs.fsyncSync(dfd);
			} finally {
				fs.closeSync(dfd);
			}
		} catch (err) {
			opts.log?.(`WARN ${file} was written but its folder was not synced (${(err as NodeJS.ErrnoException).code ?? "error"})`);
		}
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		if (err instanceof ConnectionsFileError) throw err;
		throw new ConnectionsFileError(`connections.json could not be written: ${(err as NodeJS.ErrnoException).code ?? "error"}`, "io");
	}
	return createHash("sha256").update(text).digest("hex");
}

/** The names a fixed header may not have on the Apps page: anything that looks like a credential, and the ones that change the method or the path. */
const CREDENTIAL_HEADER = /key|token|secret|auth|cookie/i;
const OVERRIDE_HEADERS = new Set(["x-http-method-override", "x-http-method", "x-method-override", "x-original-url", "x-rewrite-url", "x-forwarded-prefix", "x-forwarded-host", "forwarded"]);

/**
 * The rules of the Apps page that the file parser does not have (a hand edit stays as free as it was, and a live file can never
 * turn invalid at a deploy): a sentence for the first one `raw` breaks, or undefined. `allowedHost` says whether a `host:port`
 * is one this server answers to (a redirect_uri on another host would send the sign-in code there).
 */
export function uiDefinitionProblem(name: string, raw: unknown, allowedHost: (host: string) => boolean, opts: { shell?: boolean } = {}): string | undefined {
	if (name === "constructor" || name === "prototype") return `${name} is not a name an app can have`;
	let def: Connection;
	try {
		def = parseConnection(name, raw);
	} catch (err) {
		return (err as Error).message;
	}
	if ("keychain" in def.auth && def.auth.keychain) return "Reading an item the owner made in the Keychain is set in the file by hand, not on this page";
	if (def.type === "api") {
		if (def.shell && !opts.shell) return "Letting a shell use an app is set in the file by hand or by approving a git card, not on this page";
		for (const [op, o] of Object.entries(def.operations)) if (o.read && o.method !== "GET" && o.method !== "HEAD") return `The operation ${op} is marked as only reading but uses ${o.method}. A POST, PUT, PATCH or DELETE always asks you first, so it cannot be marked as only reading`;
		for (const h of Object.keys(def.headers)) {
			const l = h.toLowerCase();
			if (OVERRIDE_HEADERS.has(l)) return `The fixed header ${h} could change what a call does or where it goes, so it is not allowed`;
			if (CREDENTIAL_HEADER.test(h)) return `The fixed header ${h} looks like a credential. Use the header kind of sign-in for a key, so it is kept in the Keychain`;
		}
	}
	if (def.auth.kind === "oauth2_code" && def.auth.redirect_uri) {
		const u = new URL(def.auth.redirect_uri);
		if (!isLoopback(u.hostname) && !allowedHost(u.host)) return "The redirect address is neither this computer nor one of the hosts this server answers to";
	}
	return undefined;
}

/**
 * The config the runtime works with: an api connection named like an mcp.json server is refused (so a card never lands on a
 * different server after a rollback), an mcp connection shadows the mcp.json server of its name. Changes `conns` and `servers`
 * in place; the sentence for each shadowing is passed to `warn`.
 */
export function applyEffective(conns: ConnectionsConfig, servers: Map<string, { url: string; headers: Record<string, string>; description?: string }>, warn: (line: string) => void = () => {}): void {
	for (const [name, c] of [...conns.connections]) {
		if (c.type === "api" && servers.has(name)) {
			conns.connections.delete(name);
			conns.invalid.set(name, `an mcp.json server has this name; rename the connection`);
		} else if (c.type === "mcp") {
			if (servers.has(name)) warn(`WARN connection ${name} shadows the mcp.json server of the same name`);
			servers.set(name, { url: c.url, headers: {}, ...(c.description ? { description: c.description } : {}) });
		}
	}
}

/** An in-memory config, for tests and for a runtime given its definitions. */
export function connectionsOf(defs: Record<string, unknown>): ConnectionsConfig {
	const out: ConnectionsConfig = { file: "(test)", connections: new Map(), invalid: new Map() };
	for (const [name, v] of Object.entries(defs)) {
		try {
			out.connections.set(name, parseConnection(name, v));
		} catch (err) {
			out.invalid.set(name, (err as Error).message);
		}
	}
	return out;
}

/** The slots a connection needs set, by name. */
export function slotsOf(c: Connection): Slot[] {
	const a = c.auth;
	if (a.kind === "oauth2_client") return ["client_secret"];
	if (a.kind === "oauth2_code") return [...(a.token_auth === "none" ? [] : (["client_secret"] as const)), "refresh_token"];
	if (a.kind === "none") return [];
	return a.keychain ? [] : ["secret"];
}

/** When the owner's own Keychain item is what a connection reads (`auth.keychain`), the sentence that says so: there is no slot of ours to set. */
export function ownItemSentence(c: Connection): string | undefined {
	const ref = "keychain" in c.auth ? c.auth.keychain : undefined;
	return ref ? `${c.name} reads the Keychain item ${ref.service}/${ref.account} as it is; change that item in Keychain Access, or drop auth.keychain from its definition` : undefined;
}

/** The path parameters of an operation, in the order its template names them. */
export const paramsOf = (op: Operation): string[] => [...op.path.matchAll(/\{([a-z0-9_]+)\}/g)].map((m) => m[1]);

/** The JSON Schema of an operation's arguments: its path parameters, a `query` object of the declared names, a `body` object. */
export function operationSchema(op: Operation): JsonObject {
	const params = paramsOf(op);
	const properties: Record<string, JsonObject> = {};
	for (const p of params) properties[p] = { type: "string", minLength: 1 };
	if (op.query.length) properties.query = { type: "object", properties: Object.fromEntries(op.query.map((q) => [q, { type: "string" }])), additionalProperties: false };
	if (op.body) properties.body = { type: "object" };
	return { type: "object", properties, required: [...params], additionalProperties: false } as JsonObject;
}

/** The git smart-HTTP requests a `shell: true` connection allows, under its base URL. */
const GIT_PATHS: [string, string][] = [
	["GET", "/info/refs"],
	["POST", "/git-upload-pack"],
	["POST", "/git-receive-pack"],
];

/** The shell reach of a connection as the proxy checks it and a proposal states it: each `METHOD path`. */
export function shellReach(c: ApiConnection): string[] {
	if (!c.shell) return [];
	if (c.shell === true) return GIT_PATHS.map(([m, p]) => `${m} ${p}`);
	return c.shell.paths.flatMap((p) => c.shell && c.shell !== true ? c.shell.methods.map((m) => `${m} ${p}`) : []);
}

/** Whether a shell may make this request: `rest` is the path under the base URL (no query), already normalised. */
export function shellAllows(c: ApiConnection, method: string, rest: string): boolean {
	if (!c.shell) return false;
	if (c.shell === true) return GIT_PATHS.some(([m, p]) => m === method && p === rest);
	if (!c.shell.methods.includes(method)) return false;
	const parts = rest.slice(1).split("/");
	return c.shell.paths.some((t) => {
		const want = t.slice(1).split("/");
		return want.length === parts.length && want.every((w, i) => (/^\{[a-z0-9_]+\}$/.test(w) ? parts[i] !== "" && !parts[i].includes("%") : w === parts[i]));
	});
}
