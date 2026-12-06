// A model sign-in (Sign in with ChatGPT, plugins/chatgpt) and the credentials of the hosted providers (src/catalog.ts), as pi-ai's
// CredentialStore. A key provider's key is its key file, read on every call as an OpenAI-compatible server's is; a sign-in is
// ~/.config/bots/signin-<kind>.json, written 0600 by the login and by each token refresh, which pi-ai runs inside `modify`: serialized per
// file across every store in this process, so two requests never refresh at once, and a sign-out wins over a refresh under way. The sign-in
// is made from the Settings page (src/settings-write.ts) and lives in this process while it waits: the owner opens OpenAI's page, and the
// answer comes back to pi-ai's callback on 127.0.0.1:1455, or as the address the owner pastes when the browser is on another computer.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createModels, type AuthPrompt, type Credential, type CredentialInfo, type CredentialStore } from "@earendil-works/pi-ai";
import { catalogProvider, type CatalogId } from "./catalog.ts";
import { ensureOwnDir, readOwnSecret } from "./secret-file.ts";
import { writeAtomic } from "./fsx.ts";

const configDir = (env: NodeJS.ProcessEnv) => path.join(env.HOME ?? "/", ".config", "bots");
export const signInFile = (kind: string, env: NodeJS.ProcessEnv = process.env) => path.join(configDir(env), `signin-${kind}.json`);

/** The sign-in on disk, or undefined when there is none. A file bots will not read (a link, another user's) throws its sentence. */
export function readSignIn(kind: string, env: NodeJS.ProcessEnv = process.env, warn: (line: string) => void = () => {}): Credential | undefined {
	const text = readOwnSecret(signInFile(kind, env), warn, 64 * 1024);
	if (!text?.trim()) return undefined;
	const c = JSON.parse(text) as Credential;
	return c && c.type === "oauth" ? c : undefined;
}

function writeSignIn(kind: string, c: Credential | undefined, env: NodeJS.ProcessEnv): void {
	const file = signInFile(kind, env);
	if (!c) {
		fs.rmSync(file, { force: true });
		return;
	}
	ensureOwnDir(configDir(env), () => {});
	writeAtomic(file, `${JSON.stringify(c)}\n`, { mode: 0o600 });
}

export type CredentialSource = { catalog: CatalogId; signIn?: string; key?: () => string | undefined };

// Process-wide, by file: every store of one sign-in (each houseModels call makes its own, and the probe and the login make theirs) shares one
// lane, so two refreshes never spend the same refresh token: the second reads what the first wrote and finds nothing to refresh. A sign-out
// does not wait in the lane (a refresh can hang on the network for its timeout); it raises the file's generation and removes the file, and a
// write whose lane turn began under an older generation is dropped.
const lanes = new Map<string, Promise<unknown>>();
const generations = new Map<string, number>();

/** Removes a sign-in, winning over any refresh or login of it already under way in this process. */
export function signOut(kind: string, env: NodeJS.ProcessEnv = process.env): void {
	const file = signInFile(kind, env);
	generations.set(file, (generations.get(file) ?? 0) + 1);
	writeSignIn(kind, undefined, env);
}

/** pi-ai's store for one model: the sign-in of `signIn` (a provider kind), or the key `key` reads. Writes are serialized per file in this process. */
export function credentialStore(src: CredentialSource, env: NodeJS.ProcessEnv = process.env): CredentialStore {
	const lane = src.signIn ? signInFile(src.signIn, env) : `key:${src.catalog}`;
	const read = async (providerId: string): Promise<Credential | undefined> => {
		if (providerId !== src.catalog) return undefined;
		if (src.signIn) return readSignIn(src.signIn, env);
		const key = src.key?.();
		return key ? { type: "api_key", key } : undefined;
	};
	return {
		read,
		async list(): Promise<readonly CredentialInfo[]> {
			const c = await read(src.catalog).catch(() => undefined);
			return c ? [{ providerId: src.catalog, type: c.type }] : [];
		},
		modify(providerId, fn) {
			const next = (lanes.get(lane) ?? Promise.resolve()).then(async () => {
				const gen = generations.get(lane) ?? 0;
				// Read after the lane is ours: a refresh that went before may have written a new token.
				const now = await read(providerId);
				const out = await fn(now);
				// pi-ai's contract: undefined leaves the entry as it is (a refresh another request made already, or a sign-out meanwhile).
				if (out === undefined) return now;
				if (src.signIn && providerId === src.catalog && out.type === "oauth") {
					// Signed out while this ran: the sign-out wins, and nothing is written back.
					if ((generations.get(lane) ?? 0) !== gen) return undefined;
					// Only a sign-in is written: a key belongs to its key file, which the owner (or the Model form) writes.
					writeSignIn(src.signIn, out, env);
				}
				return out;
			});
			const tail = next.catch(() => {});
			lanes.set(lane, tail);
			void tail.then(() => {
				if (lanes.get(lane) === tail) lanes.delete(lane);
			});
			return next;
		},
		async delete(providerId) {
			if (src.signIn && providerId === src.catalog) signOut(src.signIn, env);
		},
	};
}

/** This installation's id, made once: OpenAI's sign-in names the app's installation with it. */
export function deviceId(env: NodeJS.ProcessEnv = process.env): string {
	const file = path.join(configDir(env), "device-id");
	try {
		const id = fs.readFileSync(file, "utf8").trim();
		if (/^[0-9a-f-]{36}$/i.test(id)) return id;
	} catch {}
	ensureOwnDir(configDir(env), () => {});
	const id = crypto.randomUUID();
	fs.writeFileSync(file, `${id}\n`, { mode: 0o600 });
	return id;
}

/** Where a sign-in stands, as the Model form shows it. */
export type SignInState =
	| { state: "idle"; signed_in: boolean }
	| { state: "waiting"; url: string; said: string }
	| { state: "done"; signed_in: true; said: string }
	| { state: "failed"; signed_in: boolean; said: string };

export type LoginRunner = (interaction: { prompt(p: AuthPrompt): Promise<string>; notify(e: { type: string; url?: string; message?: string }): void; signal: AbortSignal }) => Promise<unknown>;

/** The real login: pi-ai's provider drives it and the store above keeps what it returns. */
export const realLogin = (catalog: CatalogId, kind: string, env: NodeJS.ProcessEnv): LoginRunner => (interaction) => {
	const models = createModels({ credentials: credentialStore({ catalog, signIn: kind }, env) });
	models.setProvider(catalogProvider(catalog));
	return models.login(catalog, "oauth", interaction, { getDeviceId: () => deviceId(env), agentName: "bots" });
};

/**
 * One sign-in at a time, for one provider kind: start opens it and resolves with OpenAI's address once the flow names it; `code` answers it
 * with the address the browser ended on (when the callback on this computer is out of the browser's reach); cancel ends it. Ten minutes and
 * it is given up.
 */
export class SignIns {
	private cur?: { kind: string; abort: AbortController; url?: string; code?: (v: string) => void; codeFail?: (e: Error) => void; state: SignInState };
	private last = new Map<string, SignInState>();
	private readonly login: (kind: string) => LoginRunner;
	private readonly signedIn: (kind: string) => boolean;
	private readonly log: (line: string) => void;
	private readonly timeoutMs: number;
	constructor(login: (kind: string) => LoginRunner, signedIn: (kind: string) => boolean, log: (line: string) => void = () => {}, timeoutMs = 10 * 60_000) {
		this.login = login;
		this.signedIn = signedIn;
		this.log = log;
		this.timeoutMs = timeoutMs;
	}

	view(kind: string): SignInState {
		if (this.cur?.kind === kind) return this.cur.state;
		const last = this.last.get(kind);
		if (last && last.state !== "idle") return { ...last, signed_in: this.signedIn(kind) } as SignInState;
		return { state: "idle", signed_in: this.signedIn(kind) };
	}

	async start(kind: string): Promise<SignInState> {
		if (this.cur) this.cancel(this.cur.kind);
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), this.timeoutMs);
		timer.unref?.();
		const cur: NonNullable<SignIns["cur"]> = { kind, abort, state: { state: "waiting", url: "", said: "" } };
		this.cur = cur;
		let named: (v: void) => void = () => {};
		const urlNamed = new Promise<void>((r) => (named = r));
		const run = this.login(kind)({
			signal: abort.signal,
			notify: (e) => {
				if (e.type === "auth_url" && e.url) {
					cur.url = e.url;
					cur.state = { state: "waiting", url: e.url, said: "Open OpenAI's sign-in page and sign in. If the page it ends on says it cannot be reached, copy that whole address and paste it here." };
					named();
				}
			},
			prompt: (p) =>
				new Promise<string>((resolve, reject) => {
					cur.code = resolve;
					cur.codeFail = reject;
					p.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
		});
		const ended = run.then(
			() => {
				const s: SignInState = { state: "done", signed_in: true, said: "Signed in. bots uses your plan from the next run." };
				this.log(`EVENT model sign-in ${kind} done`);
				return s;
			},
			(err: Error) => {
				const said = abort.signal.aborted ? "The sign-in was cancelled or took longer than ten minutes. Start it again." : `The sign-in did not work: ${String(err?.message ?? err).slice(0, 300)}`;
				this.log(`WARN model sign-in ${kind} failed: ${String(err?.message ?? err).slice(0, 300)}`);
				return { state: "failed", signed_in: this.signedIn(kind), said } as SignInState;
			},
		);
		void ended.then((s) => {
			clearTimeout(timer);
			if (this.cur === cur) this.cur = undefined;
			this.last.set(kind, s);
		});
		const first = await Promise.race([urlNamed.then(() => cur.state), ended]);
		return first;
	}

	/** The address the browser ended on, pasted by the owner. */
	code(kind: string, value: string): SignInState {
		const c = this.cur;
		if (!c || c.kind !== kind || !c.code || c.abort.signal.aborted) return { state: "failed", signed_in: this.signedIn(kind), said: "No sign-in is waiting. Start it again." };
		c.code(value);
		c.state = { state: "waiting", url: c.url ?? "", said: "Checking the address…" };
		return c.state;
	}

	cancel(kind: string): void {
		if (this.cur?.kind !== kind) return;
		this.cur.state = { state: "failed", signed_in: this.signedIn(kind), said: "The sign-in was cancelled or took longer than ten minutes. Start it again." };
		this.cur.abort.abort();
		this.cur.codeFail?.(new Error("cancelled"));
	}
}
