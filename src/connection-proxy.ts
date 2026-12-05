// The loopback reverse proxy a shell command reaches its connections through. A shell gets no credential, only a
// capability for that one command: 32 random bytes minted per command for {persona, connections, run}, written to a file
// in the command's scratch (never into argv or the environment, which any sandboxed process can read), compared in
// constant time and revoked when the command ends, which also aborts what it still has in flight. A request is
// `/<connection>/<rest>`; the proxy forwards it to the connection's base URL plus `rest`, adds the credential, and
// forwards only what the connection's `shell` field names (git's smart-HTTP paths, or exactly the listed methods and
// paths). It is a reverse proxy because a forward proxy cannot add a credential to https (git's CONNECT is end-to-end TLS);
// it uses http(s).request, not fetch, because fetch would decompress a response body and break git's content-encoding.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { DecisionInput } from "./decisions.ts";
import type { Broker } from "./broker.ts";
import { within } from "./broker.ts";
import { shellAllows } from "./connections.ts";

const REQ_HEADERS = ["content-type", "content-length", "content-encoding", "accept", "git-protocol", "user-agent"];
const RES_HEADERS = ["content-type", "content-length", "content-encoding", "cache-control", "etag", "last-modified", "expires", "pragma", "vary"];
/** A response of these types is buffered (up to the cap) and redacted; everything else, pack streams included, passes through. */
const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded)|[^;]*\+(json|xml))/i;
const MAX_REDACT = 1024 * 1024;
const MAX_REDIRECTS = 3;
const UPSTREAM_MS = 15 * 60_000;

type Cap = { persona: string; connections: ReadonlySet<string>; run?: string; hash: Buffer; flights: Set<() => void>; revoked: boolean; served: boolean };
/** `served()`: whether a request of this command reached its connection and got an answer, which is outside text. */
export type Capability = { token: string; revoke(): void; served(): boolean };

const sha = (s: string) => createHash("sha256").update(s).digest();

export class ConnectionProxy {
	private broker: Broker;
	private log: (line: string) => void;
	private server?: http.Server;
	private starting?: Promise<string>;
	private caps = new Set<Cap>();
	/** The decision log (src/decisions.ts): a write a shell sends gets its line here, before the send. */
	private decide: (d: DecisionInput) => void;

	constructor(broker: Broker, log: (line: string) => void = () => {}, decide: (d: DecisionInput) => void = () => {}) {
		this.broker = broker;
		this.log = log;
		this.decide = decide;
	}

	/** Listens on 127.0.0.1 and an ephemeral port, once; returns `127.0.0.1:<port>`. */
	start(): Promise<string> {
		this.starting ??= new Promise((resolve, reject) => {
			const s = http.createServer((req, res) => {
				this.handle(req, res).catch((err) => {
					this.log(`WARN connection proxy: ${(err as Error).message.slice(0, 200)}`);
					if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
					res.end("the proxy failed\n");
				});
			});
			s.on("error", reject);
			s.listen(0, "127.0.0.1", () => {
				this.server = s;
				resolve(`127.0.0.1:${(s.address() as { port: number }).port}`);
			});
		});
		return this.starting;
	}

	/** A capability for one command: the connections it may use, the persona and run it is for. */
	mint(grant: { persona: string; connections: readonly string[]; run?: string }): Capability {
		const token = randomBytes(32).toString("hex");
		const cap: Cap = { persona: grant.persona, connections: new Set(grant.connections), ...(grant.run ? { run: grant.run } : {}), hash: sha(token), flights: new Set(), revoked: false, served: false };
		this.caps.add(cap);
		return {
			token,
			served: () => cap.served,
			revoke: () => {
				cap.revoked = true;
				this.caps.delete(cap);
				for (const abort of [...cap.flights]) abort();
			},
		};
	}

	/** A connection was removed: every capability that names one of `names` is revoked and its requests in flight are aborted. */
	revokeFor(names: readonly string[]): void {
		for (const c of [...this.caps]) {
			if (!names.some((n) => c.connections.has(n))) continue;
			c.revoked = true;
			this.caps.delete(c);
			for (const abort of [...c.flights]) abort();
		}
	}

	async close(): Promise<void> {
		for (const c of [...this.caps]) {
			c.revoked = true;
			for (const abort of [...c.flights]) abort();
		}
		this.caps.clear();
		// A start in flight finishes first, or its listener would be created after the close and stay up.
		await this.starting?.catch(() => {});
		const s = this.server;
		if (s) await new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));
	}

	/** The capability a request presents, as Basic `bots:<token>` or Bearer; compared against every live one in constant time. */
	private authenticate(header: string | undefined): Cap | undefined {
		let given: string | undefined;
		const basic = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? "");
		if (basic) given = /^bots:(.*)$/s.exec(Buffer.from(basic[1], "base64").toString("utf8"))?.[1];
		else given = /^Bearer (.+)$/.exec(header ?? "")?.[1];
		if (!given) return undefined;
		const h = sha(given);
		let found: Cap | undefined;
		for (const c of this.caps) if (timingSafeEqual(c.hash, h) && !c.revoked) found = c;
		return found;
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const t0 = Date.now();
		const fail = (status: number, text: string, extra: Record<string, string> = {}) => {
			res.writeHead(status, { "content-type": "text/plain", "content-length": Buffer.byteLength(text) + 1, ...extra });
			res.end(`${text}\n`);
		};
		const cap = this.authenticate(req.headers.authorization);
		// A request with no credential yet gets the challenge git and curl answer with the one they were given.
		if (!cap) {
			await drain(req);
			return fail(401, "a capability is needed", { "www-authenticate": 'Basic realm="bots"' });
		}
		const raw = req.url ?? "";
		const q = raw.indexOf("?");
		const pathPart = q < 0 ? raw : raw.slice(0, q);
		const query = q < 0 ? "" : raw.slice(q);
		const method = req.method ?? "GET";
		const m = /^\/([a-z0-9][a-z0-9_-]{0,31})(\/.*)?$/.exec(pathPart);
		// No fragment (node keeps a `#` in the target and URL cuts it, so the two would name different paths), no `;`, no
		// `%` at all (an encoded delimiter, dot or slash, a double or overlong encoding would be decoded upstream), no backslash, no dot segment, no empty segment: what is forwarded is what was checked.
		if (!m || /[\\\0-\x1f\x7f;#%]|\/\//.test(pathPart) || pathPart.split("/").some((s) => s === "." || s === "..") || /[\0-\x1f\x7f#]/.test(query)) {
			await drain(req);
			return fail(400, "not a request this proxy forwards");
		}
		// The one path from here on is the parsed URL's: it is what the allow-list reads, the audit records and upstream gets.
		const parsed = new URL(raw, "http://proxy");
		const [, name, rest = ""] = /^\/([a-z0-9][a-z0-9_-]{0,31})(\/.*)?$/.exec(parsed.pathname) ?? [];
		if (!name || parsed.pathname !== pathPart) {
			await drain(req);
			return fail(400, "not a request this proxy forwards");
		}
		const def = this.broker.get(name);
		// An ungranted and a missing connection answer alike; so does a path outside what the definition opens to a shell.
		if (!cap.connections.has(name) || def?.type !== "api" || !def.shell) {
			await drain(req);
			return fail(404, "no such connection for this command");
		}
		if (!shellAllows(def, method, rest)) {
			await drain(req);
			return fail(403, `${method} ${rest || "/"} is not open to a shell on ${name}`);
		}
		const write = method !== "GET" && method !== "HEAD";
		// `outcome` is a write's only: `failed` never reached the server's work, `unknown` may have run (as the broker reads a call).
		const audit = (status: number | undefined, ok: boolean, error?: string, outcome?: "failed" | "unknown") =>
			this.broker.auditShell({ persona: cap.persona, ...(cap.run ? { run: cap.run } : {}), connection: name, method, path_template: rest || "/", write, ...(status ? { status } : {}), ok, ms: Date.now() - t0, ...(error ? { error } : {}), ...(write && outcome ? { outcome } : {}) });
		let answered = false;
		const base = new URL(def.base_url);
		const abort = new AbortController();
		const stop = () => {
			abort.abort();
			req.destroy();
			res.destroy();
		};
		cap.flights.add(stop);
		try {
			let url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, "")}${rest}${parsed.search}`);
			if (!within(base, url)) {
				await drain(req);
				return fail(400, "the URL leaves the connection's base URL");
			}
			let cred: Awaited<ReturnType<Broker["credential"]>>;
			try {
				cred = await this.broker.credential(def);
			} catch (err) {
				await drain(req);
				audit(undefined, false, this.broker.redact(name, (err as Error).message), "failed");
				return fail(502, `the connection has no usable credential; tell ${this.broker.ownerName}`);
			}
			// A write's intent, before anything is sent: the audit line above comes only with the answer, and a crash before it leaves none.
			// The path under the base URL, as the audit has it, never the query or a body.
			if (write) this.decide({ kind: "allowed", source: "shell", persona: cap.persona, run: cap.run ?? "", op: `${name} ${method} ${rest || "/"}`, reason: "shell-path" });
			for (let hops = 0; ; hops++) {
				const target = new URL(url);
				// The client's own value of a query credential never stands in for the connection's.
				for (const [k, v] of cred.query) target.searchParams.set(k, v);
				const headers: Record<string, string> = {};
				for (const h of REQ_HEADERS) {
					const v = req.headers[h];
					if (typeof v === "string") headers[h] = v;
				}
				Object.assign(headers, lower(def.headers), cred.headers);
				const up = await upstream(target, method, headers, hops === 0 ? req : undefined, abort.signal);
				const status = up.statusCode ?? 502;
				cap.served = true;
				answered = true;
				// A write's 303 says the server acted and points at the result: it passes through as its status.
				if (status >= 300 && status < 400 && status !== 304 && !(write && status === 303)) {
					up.resume();
					const loc = up.headers.location;
					let next: URL | undefined;
					try {
						next = loc ? new URL(loc, target) : undefined;
					} catch {}
					// A redirect leads only where the definition opens the shell anyway: under the prefix is not enough.
					const nextRest = next ? next.pathname.slice(base.pathname.replace(/\/+$/, "").length) : "";
					if ((method === "GET" || method === "HEAD") && next && within(base, next) && hops < MAX_REDIRECTS && shellAllows(def, method, nextRest)) {
						url = next;
						continue;
					}
					// A write is never followed: 307 and 308 repeat the method elsewhere, so nothing ran here; 301 and 302 say nothing.
					const ran = write && status !== 307 && status !== 308;
					audit(status, false, "redirect not followed", write ? (ran ? "unknown" : "failed") : undefined);
					return fail(502, `redirect to ${next ? next.origin : "an unreadable address"} not followed: credentials stay on ${base.host}${write ? (ran ? ". The request may have run. Do not repeat it." : ". The request did not run.") : ""}`);
				}
				if (status === 401) {
					up.resume();
					audit(status, false, "credentials refused", "failed");
					return fail(502, "the connection's credentials were refused");
				}
				const out: Record<string, string> = {};
				for (const h of RES_HEADERS) {
					const v = up.headers[h];
					if (typeof v === "string") out[h] = v;
				}
				const type = String(up.headers["content-type"] ?? "");
				if (TEXTUAL.test(type) && !up.headers["content-encoding"]) {
					const chunks: Buffer[] = [];
					let n = 0;
					for await (const c of up) {
						n += (c as Buffer).length;
						if (n > MAX_REDACT) {
							up.destroy();
							audit(status, false, "response too large to redact", "unknown");
							return fail(502, "the response is too large to pass through redaction");
						}
						chunks.push(c as Buffer);
					}
					const body = Buffer.from(this.broker.redact(name, Buffer.concat(chunks).toString("utf8")));
					out["content-length"] = String(body.length);
					res.writeHead(status, out);
					res.end(body);
				} else {
					// A pack or an encoded body goes through untouched (docs/known-issues.md: not redacted).
					res.writeHead(status, out);
					await pipe(up, res);
				}
				audit(status, status < 400);
				return;
			}
		} catch (err) {
			if (!abort.signal.aborted) {
				const code = (err as { code?: string }).code ?? "error";
				audit(undefined, false, code, answered || !["ECONNREFUSED", "ENOTFOUND"].includes(code) ? "unknown" : "failed");
				if (!res.headersSent) fail(502, `the connection could not be reached (${code})`);
				else res.destroy();
			} else audit(undefined, false, "command ended", "unknown");
		} finally {
			cap.flights.delete(stop);
		}
	}
}

const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

function drain(req: http.IncomingMessage): Promise<void> {
	return new Promise((resolve) => {
		req.on("end", resolve).on("close", resolve).on("error", () => resolve());
		req.resume();
	});
}

function pipe(from: http.IncomingMessage, to: http.ServerResponse): Promise<void> {
	return new Promise((resolve, reject) => {
		from.on("error", reject);
		to.on("close", resolve);
		from.pipe(to);
		from.on("end", resolve);
	});
}

/** One request upstream, the body piped from `body` when given; resolves with the response, untouched and undecoded. */
function upstream(url: URL, method: string, headers: Record<string, string>, body: http.IncomingMessage | undefined, signal: AbortSignal): Promise<http.IncomingMessage> {
	return new Promise((resolve, reject) => {
		const mod = url.protocol === "https:" ? https : http;
		const r = mod.request(url, { method, headers, timeout: UPSTREAM_MS, signal }, resolve);
		r.on("timeout", () => r.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
		r.on("error", reject);
		if (body) body.pipe(r);
		else r.end();
	});
}
