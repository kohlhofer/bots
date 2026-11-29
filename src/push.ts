// Web Push for the page: a phone or another computer that turned notifications on (Settings, System) hears that an approval is waiting,
// even with the page closed. The runtime counts approvals as GET /api/status does; when the count rises, each subscription gets one
// push that says how many wait and opens the Approvals page. Nothing of a card is in it.
//
// The push goes to the browser maker's push service (Apple, Google, Mozilla, Microsoft) named in the subscription, encrypted end to end
// for that browser (RFC 8291, aes128gcm) and signed with this house's VAPID key (RFC 8292), so the service sees only that a push went.
// The key pair and the subscriptions are in ~/.config/bots/ (mode 0600), never in the house. Only an endpoint on one of those services
// is taken: a subscription cannot make bots send a request anywhere else.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureOwnDir } from "./secret-file.ts";

export type Subscription = { endpoint: string; keys: { p256dh: string; auth: string }; added: string; label: string };
export type Vapid = { publicKey: string; privateJwk: crypto.JsonWebKey };

/** The push services a subscription may name: the endpoint's host ends with one of these. */
export const PUSH_HOSTS = ["push.apple.com", "fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com"] as const;
export const MAX_SUBSCRIPTIONS = 10;

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const fromB64u = (s: string) => Buffer.from(s, "base64url");
const dir = (env: NodeJS.ProcessEnv) => path.join(env.HOME ?? "/", ".config", "bots");
const subsFile = (env: NodeJS.ProcessEnv) => path.join(dir(env), "push-subscriptions.json");
const vapidFile = (env: NodeJS.ProcessEnv) => path.join(dir(env), "push-vapid.json");

function writeOwn(file: string, value: unknown): void {
	ensureOwnDir(path.dirname(file), () => {});
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

/** This house's VAPID key pair, made once. */
export function vapid(env: NodeJS.ProcessEnv = process.env): Vapid {
	try {
		const v = JSON.parse(fs.readFileSync(vapidFile(env), "utf8")) as Vapid;
		if (typeof v.publicKey === "string" && v.privateJwk?.d) return v;
	} catch {}
	const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const jwk = privateKey.export({ format: "jwk" });
	const v: Vapid = { publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x!), fromB64u(jwk.y!)])), privateJwk: jwk };
	writeOwn(vapidFile(env), v);
	return v;
}

export function readSubscriptions(env: NodeJS.ProcessEnv = process.env): Subscription[] {
	try {
		const list = JSON.parse(fs.readFileSync(subsFile(env), "utf8"));
		return Array.isArray(list) ? list.filter((s) => checkSubscription(s) === undefined) : [];
	} catch {
		return [];
	}
}

const writeSubscriptions = (subs: Subscription[], env: NodeJS.ProcessEnv) => writeOwn(subsFile(env), subs);

/** Why a subscription from the page is not taken, or undefined. */
export function checkSubscription(s: unknown): string | undefined {
	const x = s as Partial<Subscription> | undefined;
	if (!x || typeof x.endpoint !== "string" || !x.keys || typeof x.keys.p256dh !== "string" || typeof x.keys.auth !== "string") return "a subscription is {endpoint, keys: {p256dh, auth}}";
	let url: URL;
	try {
		url = new URL(x.endpoint);
	} catch {
		return "the endpoint is not an address";
	}
	if (url.protocol !== "https:" || url.username || url.password || x.endpoint.length > 2048) return "the endpoint must be a plain https address";
	if (!PUSH_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))) return "the endpoint is not a known push service";
	if (fromB64u(x.keys.p256dh).length !== 65 || fromB64u(x.keys.auth).length !== 16) return "the subscription's keys are not a browser's";
	return undefined;
}

/** Adds or refreshes one subscription (by endpoint), keeping at most MAX_SUBSCRIPTIONS, newest last. */
export function addSubscription(s: { endpoint: string; keys: { p256dh: string; auth: string } }, label: string, now: Date, env: NodeJS.ProcessEnv = process.env): Subscription[] {
	const rest = readSubscriptions(env).filter((x) => x.endpoint !== s.endpoint);
	const subs = [...rest, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, added: now.toISOString(), label: label.slice(0, 80) }].slice(-MAX_SUBSCRIPTIONS);
	writeSubscriptions(subs, env);
	return subs;
}

export function removeSubscription(endpoint: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const subs = readSubscriptions(env);
	const rest = subs.filter((x) => x.endpoint !== endpoint);
	if (rest.length !== subs.length) writeSubscriptions(rest, env);
	return rest.length !== subs.length;
}

/** The body of one push: the payload encrypted for the subscription (RFC 8291, aes128gcm, one record). `salt` and `local` are a test's. */
export function encrypt(payload: Buffer, keys: { p256dh: string; auth: string }, salt = crypto.randomBytes(16), local?: crypto.ECDH): Buffer {
	const uaPublic = fromB64u(keys.p256dh);
	const authSecret = fromB64u(keys.auth);
	if (!local) {
		local = crypto.createECDH("prime256v1");
		local.generateKeys();
	}
	const asPublic = local.getPublicKey();
	const shared = local.computeSecret(uaPublic);
	const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
	const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, authSecret, keyInfo, 32));
	const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
	const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
	const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
	const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
	const header = Buffer.alloc(21);
	salt.copy(header, 0);
	header.writeUInt32BE(4096, 16);
	header.writeUInt8(asPublic.length, 20);
	return Buffer.concat([header, asPublic, body]);
}

/** The VAPID Authorization header for an endpoint (RFC 8292): a 12-hour ES256 token for its origin. */
export function vapidAuth(endpoint: string, v: Vapid, now: number): string {
	const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
	const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: "https://github.com/kohlhofer/bots" })));
	const key = crypto.createPrivateKey({ key: v.privateJwk, format: "jwk" });
	const sig = crypto.sign("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
	return `vapid t=${head}.${claims}.${b64u(sig)}, k=${v.publicKey}`;
}

export type Sent = { endpoint: string; status: number | "error" };

/** Sends one notification to every subscription; one the service says is gone (404, 410) is removed. */
export async function pushAll(note: { title: string; body: string; url: string }, opts: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: number; log?: (line: string) => void } = {}): Promise<Sent[]> {
	const env = opts.env ?? process.env;
	const subs = readSubscriptions(env);
	if (!subs.length) return [];
	const v = vapid(env);
	const payload = Buffer.from(JSON.stringify(note));
	const out: Sent[] = [];
	for (const s of subs) {
		try {
			const res = await (opts.fetch ?? fetch)(s.endpoint, {
				method: "POST",
				headers: { authorization: vapidAuth(s.endpoint, v, opts.now ?? Date.now()), "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "3600", urgency: "high" },
				body: new Uint8Array(encrypt(payload, s.keys)),
				redirect: "error",
				signal: AbortSignal.timeout(10_000),
			});
			out.push({ endpoint: s.endpoint, status: res.status });
			if (res.status === 404 || res.status === 410) {
				removeSubscription(s.endpoint, env);
				opts.log?.(`INFO push: a subscription is gone (${res.status}) and was removed: ${s.label}`);
			} else if (res.status >= 400) opts.log?.(`WARN push: ${new URL(s.endpoint).hostname} answered ${res.status} for ${s.label}`);
		} catch (err) {
			out.push({ endpoint: s.endpoint, status: "error" });
			opts.log?.(`WARN push: ${new URL(s.endpoint).hostname} did not take the push: ${(err as Error).message}`);
		}
	}
	return out;
}

/** The words of a push about approvals: how many arrived, and how many wait. */
export function approvalNote(arrived: number, waiting: number): { title: string; body: string; url: string } {
	return {
		title: arrived === 1 ? "An approval is waiting" : `${arrived} approvals are waiting`,
		body: waiting === 1 ? "A persona asks before it acts. Open it to see exactly what would happen." : `${waiting} wait in all. Open them to see exactly what would happen.`,
		url: "/#/approvals",
	};
}

/**
 * Watches the approval count and pushes when it rises. The first count only sets the level, so a restart does not push what was already
 * waiting. `count` is the runtime's (Runtime.approvalCount, what GET /api/status says).
 */
export class ApprovalPush {
	private last: number | undefined;
	private timer?: NodeJS.Timeout;
	private readonly count: () => number;
	private readonly send: (note: { title: string; body: string; url: string }) => Promise<unknown>;
	constructor(count: () => number, send: (note: { title: string; body: string; url: string }) => Promise<unknown>) {
		this.count = count;
		this.send = send;
	}
	tick(): void {
		let n: number;
		try {
			n = this.count();
		} catch {
			return;
		}
		const before = this.last;
		this.last = n;
		if (before !== undefined && n > before) void this.send(approvalNote(n - before, n)).catch(() => {});
	}
	start(everyMs = 15_000): void {
		this.tick();
		this.timer = setInterval(() => this.tick(), everyMs);
		this.timer.unref();
	}
	stop(): void {
		if (this.timer) clearInterval(this.timer);
	}
}
