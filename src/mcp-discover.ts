// What an MCP server at a URL asks of a client, found the way the MCP authorization spec says a client finds it, so the owner adds a server by its
// address alone. One `initialize` without credentials: an answer means no sign-in; a 401 points to the server's protected-resource metadata
// (RFC 9728: the WWW-Authenticate `resource_metadata`, else the well-known address), which names its authorization server, whose metadata
// (RFC 8414, else OpenID discovery) names the endpoints; with a registration endpoint the client registers itself (RFC 7591) as a public client
// with PKCE, and the sign-in names the resource (RFC 8707). A resource that is not the server's own address and metadata that names another issuer
// than the one asked are refused: either would have the owner sign in for one server and hand the token to another. A 401 with none of that is a server that takes a token. `look` asks and changes
// nothing; `register` is the one step that makes something at the provider, run when the owner adds the app. Nothing here follows a redirect,
// reads more than 256 KB of an answer or waits more than 10 seconds on one.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isLoopback, parseBase } from "./connections.ts";

export type Fetch = typeof fetch;

/** The sign-in an MCP server's authorization server offers, as discovery found it. */
export type OAuthPlan = {
	/** The protected resource the token is for (RFC 8707), the server's own URL when its metadata names none. */
	resource: string;
	issuer: string;
	authorize_url: string;
	token_url: string;
	registration_url?: string;
	scopes: string[];
	/** The authorization server says it supports PKCE S256, or says nothing (an older server). */
	pkce: "s256" | "unsaid";
};

export type Look =
	| { kind: "none"; url: string; server?: { name?: string; title?: string; version?: string } }
	| { kind: "oauth"; url: string; oauth: OAuthPlan; /** It can register a client by itself; without, the owner registers one and types its client id. */ register: boolean }
	| { kind: "token"; url: string; /** What the server's 401 said of the scheme: `Bearer` mostly. */ scheme?: string }
	| { kind: "failed"; url: string; why: string };

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 256 * 1024;

async function body(res: Response): Promise<string> {
	const reader = res.body?.getReader();
	if (!reader) return "";
	const parts: Uint8Array[] = [];
	let n = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		n += value.length;
		if (n > MAX_BYTES) {
			await reader.cancel().catch(() => {});
			throw new Error("its answer is larger than 256 KB");
		}
		parts.push(value);
	}
	return Buffer.concat(parts).toString("utf8");
}

/** A host that names this computer: the loopback names connections take, any 127/8 address, `*.localhost`, `0.0.0.0` and `::`. */
export function onThisComputer(host: string): boolean {
	const h = host.toLowerCase().replace(/\.$/, "");
	return isLoopback(h) || h.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(h) || h === "0.0.0.0" || h === "[::]" || /^\[::ffff:(127\.|7f)/.test(h);
}

/**
 * An https address, or http to this computer: what the Apps page accepts for a server, and the one kind of address discovery follows.
 * An address on this computer (http or https) is followed only for a server that is itself on this computer (`local`): a remote server's
 * metadata must not point the sign-in, the registration or the token exchange at a port here.
 */
function safeUrl(raw: unknown, local: boolean): URL | undefined {
	if (typeof raw !== "string") return undefined;
	try {
		const u = new URL(raw);
		if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) return undefined;
		if (!local && onThisComputer(u.hostname)) return undefined;
		if (u.username || u.password || u.hash) return undefined;
		return u;
	} catch {
		return undefined;
	}
}

async function getJson(f: Fetch, url: string): Promise<Record<string, unknown> | undefined> {
	try {
		const res = await f(url, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (res.status !== 200) return undefined;
		const v = JSON.parse(await body(res));
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** The parameters of a WWW-Authenticate challenge: its scheme, and `name="value"` pairs (quoted or not). */
export function challenge(h: string | null): { scheme?: string; params: Record<string, string> } {
	if (!h) return { params: {} };
	const scheme = /^\s*([A-Za-z][\w-]*)/.exec(h)?.[1];
	const params: Record<string, string> = {};
	for (const m of h.matchAll(/([A-Za-z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) params[m[1].toLowerCase()] = (m[2] ?? m[3]).replace(/\\(.)/g, "$1");
	return { ...(scheme ? { scheme } : {}), params };
}

/** The well-known addresses of a URL's metadata, path-aware first (RFC 8414 section 3, RFC 9728 section 3.1), then at the root. */
export function wellKnown(u: URL, suffix: string): string[] {
	const path = u.pathname.replace(/\/+$/, "");
	return [...new Set([...(path ? [`${u.origin}/.well-known/${suffix}${path}`] : []), `${u.origin}/.well-known/${suffix}`])];
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x && !/\s/.test(x)) : []);

/** An address with no slash at the end, for comparing two spellings of one (`https://auth.example` and `https://auth.example/`). */
const bare = (u: URL) => `${u.origin}${u.pathname.replace(/\/+$/, "")}${u.search}`;

/** Whether a protected resource's name covers a server's URL (RFC 9728 section 3.3, RFC 8707): the same origin, and its path the URL's or one above it. */
export function covers(resource: URL, url: URL): boolean {
	const at = (u: URL) => `${u.pathname.replace(/\/+$/, "")}/`;
	return resource.origin === url.origin && at(url).startsWith(at(resource));
}

/** Suffixes many owners share a name under, so two hosts there are two sites: country second levels (co.uk) and hosting services. */
const SECOND_LEVEL = new Set(["ac", "co", "com", "edu", "gob", "gov", "gouv", "ltd", "me", "ne", "net", "nom", "or", "org", "plc", "sch"]);
const HOSTING = ["amazonaws.com", "azurefd.net", "azurewebsites.net", "cloudfront.net", "cloudfunctions.net", "deno.dev", "deno.net", "firebaseapp.com", "fly.dev", "github.io", "gitlab.io", "herokuapp.com", "hf.space", "koyeb.app", "modal.run", "netlify.app", "ngrok.app", "ngrok.dev", "ngrok.io", "ngrok-free.app", "ngrok-free.dev", "on.aws", "ondigitalocean.app", "onrender.com", "pages.dev", "railway.app", "repl.co", "replit.app", "replit.dev", "run.app", "supabase.co", "trycloudflare.com", "ts.net", "vercel.app", "web.app", "workers.dev", "azurecontainerapps.io", "azure-api.net", "lhr.life", "loca.lt"];

/** The site a host belongs to: its last two labels, three under a country's second level, and the whole host on a hosting service or for a number. */
export function siteOf(host: string): string {
	const h = host.toLowerCase().replace(/\.$/, "");
	if (h.startsWith("[") || /^[\d.]+$/.test(h) || HOSTING.some((s) => h === s || h.endsWith(`.${s}`))) return h;
	const parts = h.split(".");
	const n = parts.length > 2 && parts.at(-1)!.length === 2 && SECOND_LEVEL.has(parts.at(-2)!) ? 3 : 2;
	return parts.slice(-n).join(".");
}

/** The server and the provider whose account it will reach, when they are different sites: what the owner confirms by name before the app is added. */
export function crossing(url: string, plan: Pick<OAuthPlan, "authorize_url">): { server: string; provider: string } | undefined {
	const [server, provider] = [new URL(url), new URL(plan.authorize_url)];
	return siteOf(server.hostname) === siteOf(provider.hostname) ? undefined : { server: server.host, provider: provider.host };
}

/**
 * The authorization server's metadata: RFC 8414, then OpenID discovery, path-aware first, and only one whose issuer is the one asked for
 * (RFC 8414 section 3.3; a slash at the end aside). `other` is the issuer the first refused one named, empty when it named none.
 */
async function serverMeta(f: Fetch, issuer: URL): Promise<{ meta?: Record<string, unknown>; other?: string }> {
	let other: string | undefined;
	const tries = [...wellKnown(issuer, "oauth-authorization-server"), ...wellKnown(issuer, "openid-configuration")];
	// OpenID's own form appends the suffix to the issuer's path.
	if (issuer.pathname.replace(/\/+$/, "")) tries.push(`${issuer.href.replace(/\/+$/, "")}/.well-known/openid-configuration`);
	for (const t of tries) {
		const m = await getJson(f, t);
		if (!m || typeof m.authorization_endpoint !== "string" || typeof m.token_endpoint !== "string") continue;
		let named: URL | undefined;
		try {
			named = new URL(String(m.issuer));
		} catch {}
		if (named && bare(named) === bare(issuer)) return { meta: m };
		other ??= named?.href ?? "";
	}
	return other === undefined ? {} : { other };
}

/** Asks the server at `raw` what it needs. Never throws; makes nothing anywhere. */
export async function look(raw: string, f: Fetch = fetch): Promise<Look> {
	let u: URL;
	try {
		u = parseBase(raw.trim(), "The address", { query: true });
	} catch (err) {
		return { kind: "failed", url: raw, why: `${(err as Error).message}.` };
	}
	const url = u.href;
	// Only a server on this computer may name endpoints on this computer.
	const local = onThisComputer(u.hostname);
	let res: Response;
	try {
		res = await f(url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bots", version: "1" } } }),
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch (err) {
		const e = err as { name?: string; cause?: { code?: string } };
		return { kind: "failed", url, why: e.name === "TimeoutError" ? "The server did not answer in 10 seconds." : `The server could not be reached (${e.cause?.code ?? "no answer"}).` };
	}
	if (res.status >= 300 && res.status < 400) return { kind: "failed", url, why: `The server answered with a redirect (${res.status}), which is not followed: use the address it redirects to.` };
	if (res.status === 200 || res.status === 202) {
		let server: { name?: string; title?: string; version?: string } | undefined;
		try {
			const text = await body(res);
			// A streamable server may answer as an event stream: the JSON is on a data: line.
			const line = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? text.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5) : text;
			const info = (JSON.parse(line ?? "") as { result?: { serverInfo?: Record<string, unknown> } }).result?.serverInfo;
			if (info) server = Object.fromEntries(["name", "title", "version"].filter((k) => typeof info[k] === "string").map((k) => [k, (info[k] as string).slice(0, 100)]));
		} catch {}
		return { kind: "none", url, ...(server ? { server } : {}) };
	}
	if (res.status !== 401 && res.status !== 403) return { kind: "failed", url, why: `The server answered ${res.status} to an MCP initialize: check the address (it is often the one ending in /mcp).` };
	await res.body?.cancel().catch(() => {});
	const ch = challenge(res.headers.get("www-authenticate"));
	// The resource's metadata: the challenge's own address first, then the well-known ones.
	let prm: Record<string, unknown> | undefined;
	const named = safeUrl(ch.params.resource_metadata, local);
	for (const t of [...(named ? [named.href] : []), ...wellKnown(u, "oauth-protected-resource")]) {
		prm = await getJson(f, t);
		if (prm) break;
	}
	// The metadata must be about this server (RFC 9728 section 3.3): one that names another would have the owner sign in there for this one.
	if (prm && prm.resource !== undefined) {
		const names = safeUrl(prm.resource, local);
		if (!names || !covers(names, u)) return { kind: "failed", url, why: `The server's sign-in is for another address${names ? ` (${names.href.slice(0, 200)})` : ""}, not for this one, so bots does not use it. If that is the server you mean, use its address.` };
	}
	const issuers = strs(prm?.authorization_servers).map((x) => safeUrl(x, local)).filter((x): x is URL => !!x);
	// A server from before RFC 9728 was its own authorization server (the 2025-03-26 spec).
	const candidates = issuers.length ? issuers : [new URL(u.origin)];
	let mismatch: { asked: string; other: string } | undefined;
	for (let i = 0; i < candidates.length; i++) {
		const issuer = candidates[i];
		const { meta, other } = await serverMeta(f, issuer);
		if (other !== undefined) {
			mismatch ??= { asked: issuer.href, other };
			// An older server that hands out a copy of its provider's metadata: the provider itself is asked, and its own answer counts.
			const real = !issuers.length && i === 0 ? safeUrl(other, local) : undefined;
			if (real) candidates.push(real);
			continue;
		}
		const authorize = safeUrl(meta?.authorization_endpoint, local);
		const token = safeUrl(meta?.token_endpoint, local);
		if (!meta || !authorize || !token) continue;
		const registration = safeUrl(meta.registration_endpoint, local);
		const methods = strs(meta.code_challenge_methods_supported);
		const supported = strs(meta.scopes_supported);
		// The challenge's scope, else what the resource says it takes, else nothing; offline access where the server has it, for a refresh token.
		const asked = ch.params.scope ? ch.params.scope.split(/\s+/).filter(Boolean) : strs(prm?.scopes_supported);
		const scopes = [...new Set([...asked, ...(supported.includes("offline_access") ? ["offline_access"] : [])])];
		const resource = safeUrl(prm?.resource, local)?.href ?? url;
		return {
			kind: "oauth",
			url,
			oauth: {
				resource,
				issuer: issuer.href,
				authorize_url: `${authorize.origin}${authorize.pathname}`,
				token_url: `${token.origin}${token.pathname}`,
				...(registration ? { registration_url: registration.href } : {}),
				scopes,
				pkce: methods.includes("S256") ? "s256" : "unsaid",
			},
			register: !!registration,
		};
	}
	if (mismatch) return { kind: "failed", url, why: `The sign-in this server names (${mismatch.asked.slice(0, 200)}) says it is ${mismatch.other ? mismatch.other.slice(0, 200) : "nobody in particular"}, so bots does not use it. The server's maker has to fix that.` };
	return { kind: "token", url, ...(ch.scheme ? { scheme: ch.scheme } : {}) };
}

/** A provider that will not take one of the addresses: registration is tried again with fewer (see mcpAdd in src/web-connections.ts). */
export const refusedRedirect = (err: unknown) => (err as { code?: string }).code === "invalid_redirect_uri";

export type Registered = { client_id: string; client_secret?: string; token_auth: "none" | "post" | "basic" };

/** Registers bots as a client of the authorization server (RFC 7591), public with PKCE where the server allows. Throws a sentence. */
export async function register(plan: OAuthPlan, redirects: string[], name: string, f: Fetch = fetch): Promise<Registered> {
	if (!plan.registration_url) throw new Error("This server does not let a client register itself: register one with the provider and type its client id.");
	let res: Response;
	try {
		res = await f(plan.registration_url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({
				client_name: `bots (${name})`,
				redirect_uris: redirects,
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
				...(plan.scopes.length ? { scope: plan.scopes.join(" ") } : {}),
			}),
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch {
		throw new Error("The provider's registration did not answer.");
	}
	let j: Record<string, unknown> = {};
	try {
		j = JSON.parse(await body(res)) as Record<string, unknown>;
	} catch {}
	const code = typeof j.error === "string" ? j.error.replace(/[^\w .-]/g, "").slice(0, 60) : "";
	if (res.status !== 200 && res.status !== 201) throw Object.assign(new Error(`The provider refused to register bots (${res.status}${code ? `: ${code}` : ""}).`), { code });
	if (typeof j.client_id !== "string" || !j.client_id || j.client_id.length > 500 || /[\0-\x1f\x7f]/.test(j.client_id)) throw new Error("The provider's registration sent no client id.");
	const secret = typeof j.client_secret === "string" && j.client_secret ? j.client_secret : undefined;
	const method = j.token_endpoint_auth_method;
	const token_auth = !secret ? "none" : method === "client_secret_basic" ? "basic" : "post";
	return { client_id: j.client_id, ...(secret ? { client_secret: secret } : {}), token_auth };
}

/** The connections.json definition for a server discovery read, and a client the provider registered (or one the owner typed). */
export function mcpDefinition(found: Exclude<Look, { kind: "failed" }>, description: string, client?: Registered): Record<string, unknown> {
	const base = { type: "mcp", url: found.url, ...(description ? { description } : {}) };
	if (found.kind === "none") return { ...base, auth: { kind: "none" } };
	if (found.kind === "token") return { ...base, auth: { kind: "bearer" } };
	if (!client) throw new Error("a sign-in needs a client");
	const o = found.oauth;
	return {
		...base,
		auth: {
			kind: "oauth2_code",
			authorize_url: o.authorize_url,
			token_url: o.token_url,
			client_id: client.client_id,
			scopes: o.scopes,
			authorize_params: { resource: o.resource },
			token_auth: client.token_auth,
		},
	};
}

/** What a handshake with a server found: how many tools it lists, or why it failed (`status` the HTTP status that ended it, if one did). */
export type Probe = { ok: true; tools: number } | { ok: false; status?: number; why: string };

/**
 * A full MCP handshake with the headers a server will be sent (`initialize`, then `tools/list` through every page), before anything is
 * written: what the paste route checks before it adds a server. No redirect is followed, each request waits at most 10 seconds, and the
 * sentence for a failure is our own, never the server's text (which could quote the key back).
 */
export async function probe(url: string, headers: Record<string, string>, f: Fetch = fetch): Promise<Probe> {
	let status: number | undefined;
	let redirect: number | undefined;
	const guarded: Fetch = async (input, init) => {
		const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
		const res = await f(input, { ...init, redirect: "manual", signal });
		if (res.status >= 300 && res.status < 400) {
			redirect = res.status;
			await res.body?.cancel().catch(() => {});
			throw new Error("redirect");
		}
		if (res.status >= 400) status = res.status;
		return res;
	};
	const client = new Client({ name: "bots", version: "1" });
	try {
		await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers }, fetch: guarded }), { timeout: TIMEOUT_MS });
		let tools = 0;
		let cursor: string | undefined;
		for (let page = 0; page < 50; page++) {
			const r = await client.listTools(cursor ? { cursor } : undefined, { timeout: TIMEOUT_MS });
			tools += r.tools.length;
			cursor = r.nextCursor;
			if (!cursor) break;
		}
		return { ok: true, tools };
	} catch (err) {
		const e = err as { name?: string; code?: unknown; cause?: { code?: string } };
		if (redirect) return { ok: false, status: redirect, why: `The server answered with a redirect (${redirect}), which is not followed: use the address it redirects to.` };
		if (status === 401 || status === 403) return { ok: false, status, why: `The server refused the key (HTTP ${status}). Check it, then type or paste it again.` };
		if (status) return { ok: false, status, why: `The server answered ${status} to an MCP handshake: check the address (it is often the one ending in /mcp).` };
		if (e.name === "TimeoutError" || e.code === -32001) return { ok: false, why: "The server did not answer in 10 seconds." };
		if (e.cause?.code || e.name === "TypeError") return { ok: false, why: `The server could not be reached (${e.cause?.code ?? "no answer"}).` };
		return { ok: false, why: "The server answered, but not as an MCP server: check the address (it is often the one ending in /mcp)." };
	} finally {
		await client.close().catch(() => {});
	}
}
