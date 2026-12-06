// What every route module of the web API shares (src/web.ts and the web-*.ts modules it dispatches to): the JSON answer, the one body
// reader with its size limit and its sentences, and the tests of where a request comes from. A leaf: it imports no route module.
import { timingSafeEqual } from "node:crypto";
import type http from "node:http";
import type { Config } from "./config.ts";
import { isLoopback } from "./connections.ts";

export type Req = http.IncomingMessage;
export type Res = http.ServerResponse;

export function json(res: Res, status: number, body: unknown, headers: Record<string, string> = {}): void {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
	res.end(text);
}
export const error = (res: Res, status: number, message: string) => json(res, status, { error: message });

/** A raw body of at most `max` bytes; throws a 413 error past it, and a 408 when `timeoutMs` passes before it is all there. */
export async function readRaw(req: Req, max: number, timeoutMs?: number): Promise<Buffer> {
	const read = readAll(req, max);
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

async function readAll(req: Req, max: number): Promise<Buffer> {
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

/** A body read, or why not: the status and the sentence to answer with. */
export type Got<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** The sentences a refused body gets; a route that says it differently gives its own. */
const SAYS = {
	type: "The request must be JSON.",
	slow: "The request body did not arrive in time.",
	large: "The request is too large.",
	json: "The body is not valid JSON.",
	object: "The body must be a JSON object.",
};
type Says = Partial<typeof SAYS>;

/**
 * A body of at most `max` bytes that arrives within `ms`: 415 unless its type is JSON (with `type`), 408 when it is slow, 413 past `max`
 * (or when the read fails otherwise).
 */
export async function bodyOf(req: Req, o: { max: number; ms: number; type?: boolean; says?: Says }): Promise<Got<Buffer>> {
	const say = { ...SAYS, ...o.says };
	if (o.type && (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return { ok: false, status: 415, error: say.type };
	try {
		return { ok: true, value: await readRaw(req, o.max, o.ms) };
	} catch (err) {
		return (err as { status?: number }).status === 408 ? { ok: false, status: 408, error: say.slow } : { ok: false, status: 413, error: say.large };
	}
}

/**
 * A JSON body, as bodyOf reads it, then 400 when it does not parse and, with `object`, when it is not an object. With `empty`, no
 * bytes at all are undefined rather than a refusal.
 */
export async function jsonOf(req: Req, o: { max: number; ms: number; type?: boolean; object?: boolean; empty?: boolean; says?: Says }): Promise<Got<unknown>> {
	const raw = await bodyOf(req, o);
	if (!raw.ok) return raw;
	if (o.empty && !raw.value.length) return { ok: true, value: undefined };
	const say = { ...SAYS, ...o.says };
	let value: unknown;
	try {
		value = JSON.parse(raw.value.toString("utf8"));
	} catch {
		return { ok: false, status: 400, error: say.json };
	}
	if (o.object && (!value || typeof value !== "object" || Array.isArray(value))) return { ok: false, status: 400, error: say.object };
	return { ok: true, value };
}

/** The lenient body of the owner's plain routes: JSON of at most 1 MB, undefined when it does not parse or is not an object. Past 1 MB it throws (a 500). */
export async function readJson(req: Req): Promise<Record<string, unknown> | undefined> {
	const raw = await readRaw(req, 1 << 20);
	try {
		const v = JSON.parse(raw.toString("utf8"));
		return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

/** Compares in time independent of where the inputs differ. */
export function ctEq(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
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
export function fromThisMac(config: Config, req: Pick<Req, "headers" | "socket">): boolean {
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
export function fromOwnerDevice(config: Config, req: Pick<Req, "headers" | "socket">): boolean {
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
export function callbackFor(config: Config, req: Pick<Req, "headers" | "socket">): string | undefined {
	if (fromThisMac(config, req)) return `http://127.0.0.1:${req.socket.localPort}/oauth/callback`;
	if (fromOwnerDevice(config, req)) return `https://${req.headers.host}/oauth/callback`;
	return undefined;
}
