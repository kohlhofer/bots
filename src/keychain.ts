// The secret store behind connections: one generic-password item per secret in the owner's login Keychain, through
// /usr/bin/security (no native dependency). Items are service `bots-connection`, account `<connection>.<slot>`; both
// come from a fixed character set, so no quoting rule matters. A value is never in argv, which any sandboxed process
// can read (KERN_PROCARGS2): a write goes to `security -i` on stdin as `-X <hex>` of an envelope `b64:<base64>`, which is
// printable, so `find-generic-password -w` returns it verbatim. A line to `security -i` is cut at about 4 KB (measured:
// 4094 characters pass, 4095 do not, and the cut line is half-run), which limits a value to about 1.4 KB; the item an
// over-long line would have half-written is the failure to avoid, so such a value is refused before anything runs.
// The item's ACL trusts `security`, so any unsandboxed process running as the owner can read it: the runtime is the only
// intended reader, not an enforced one (docs/known-issues.md).
import { spawn } from "node:child_process";
import os from "node:os";
import { CMD } from "./cmd-name.ts";
import { CONN_NAME, type KeychainRef, type Slot } from "./connections.ts";

export const SERVICE = "bots-connection";
export const SECURITY = "/usr/bin/security";
const SLOTS: Slot[] = ["secret", "client_secret", "refresh_token"];
/** The longest `security -i` line used: the measured cut is 4094 characters. */
const MAX_LINE = 4000;
const READ_MS = 10_000;

export type SecretStore = {
	/** Which store this is: the Apps page names the file store, whose protection is not the Keychain's. Absent in a test's own. */
	kind?: "keychain" | "file" | "memory";
	get(connection: string, slot: Slot): Promise<string | undefined>;
	has(connection: string, slot: Slot): Promise<boolean>;
	set(connection: string, slot: Slot, value: string): Promise<void>;
	/** Whether an item was there. */
	delete(connection: string, slot: Slot): Promise<boolean>;
	/** An item the owner made elsewhere (a definition's `auth.keychain`), read as it is, with no envelope. */
	getRaw(ref: KeychainRef): Promise<string | undefined>;
};

export class KeychainError extends Error {
	kind: "locked" | "timeout" | "failed" | "too_long" | "mismatch";
	constructor(message: string, kind: KeychainError["kind"]) {
		super(message);
		this.kind = kind;
	}
}

const account = (connection: string, slot: Slot): string => {
	if (!CONN_NAME.test(connection) || !SLOTS.includes(slot)) throw new KeychainError(`bad connection or slot ${JSON.stringify(`${connection}.${slot}`)}`, "failed");
	return `${connection}.${slot}`;
};

/** Exactly what this process writes to `security -i` for a value: the hex of its envelope. */
export const envelope = (value: string): string => `b64:${Buffer.from(value).toString("base64")}`;
export const addLine = (acct: string, value: string, service: string = SERVICE): string => `add-generic-password -U -s ${service} -a ${acct} -X ${Buffer.from(envelope(value)).toString("hex")}\n`;

type Ran = { code: number | null; out: string; err: string; timedOut: boolean };

function run(bin: string, args: string[], stdin: string | undefined, ms: number): Promise<Ran> {
	return new Promise((resolve) => {
		// Nothing of the runtime's environment: HOME for the keychain search list, PATH for nothing else.
		const child = spawn(bin, args, { env: { HOME: os.homedir(), PATH: "/usr/bin:/bin" }, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, ms);
		child.stdout!.setEncoding("utf8").on("data", (c: string) => (out += out.length < 100_000 ? c : ""));
		child.stderr!.setEncoding("utf8").on("data", (c: string) => (err += err.length < 100_000 ? c : ""));
		if (stdin !== undefined) {
			child.stdin!.on("error", () => {});
			child.stdin!.end(stdin);
		}
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ code: null, out, err: e.message, timedOut });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, out, err, timedOut });
		});
	});
}

/** Why a `security` call failed, in a sentence that says what the owner does next; never the value. */
function failure(what: string, r: Ran, ms: number): KeychainError {
	if (r.timedOut)
		return new KeychainError(
			`the Keychain did not answer for ${what} in ${ms / 1000} s: a prompt asking for access may be waiting on the screen of the computer bots runs on. Re-create the item with \`${CMD} connection set\` so \`security\` is trusted to read it`,
			"timeout",
		);
	if (/interaction is not allowed|keychain.*locked|locked/i.test(r.err)) return new KeychainError(`the login Keychain is locked, so ${what} could not be read: unlock it (log in at the computer bots runs on) and try again`, "locked");
	const first = r.err.split("\n")[0].replace(/[^\x20-\x7e]/g, "?").slice(0, 160);
	return new KeychainError(`the Keychain failed for ${what} (exit ${r.code ?? "none"}): ${first}`, "failed");
}

/** The real store. `bin` is the `security` program; a test points it at a stand-in, and nothing under node:test runs the real one. */
export function keychainStore(opts: { bin?: string; timeoutMs?: number; service?: string } = {}): SecretStore {
	// BOTS_KEYCHAIN_SERVICE points a scratch run at its own items, so it can never read or delete the live ones.
	const service = opts.service ?? process.env.BOTS_KEYCHAIN_SERVICE ?? SERVICE;
	if (!/^[A-Za-z0-9_.-]{1,64}$/.test(service)) throw new Error("BOTS_KEYCHAIN_SERVICE is letters, digits and . _ - only");
	if (process.env.NODE_TEST_CONTEXT && !opts.bin) throw new Error("keychainStore: a test must give a stand-in for security");
	const bin = opts.bin ?? SECURITY;
	const ms = opts.timeoutMs ?? READ_MS;
	const read = async (service: string, acct: string): Promise<string | undefined> => {
		const r = await run(bin, ["find-generic-password", "-s", service, "-a", acct, "-w"], undefined, ms);
		if (r.code === 44) return undefined;
		if (r.code !== 0) throw failure(`item ${acct}`, r, ms);
		return r.out.replace(/\n$/, "");
	};
	const get = async (connection: string, slot: Slot) => {
		const raw = await read(service, account(connection, slot));
		if (raw === undefined) return undefined;
		if (!raw.startsWith("b64:")) throw new KeychainError(`item ${account(connection, slot)} is not one this runtime wrote; re-create it with \`connection set\``, "failed");
		return Buffer.from(raw.slice(4), "base64").toString("utf8");
	};
	return {
		kind: "keychain",
		get,
		async getRaw(ref) {
			return read(ref.service, ref.account);
		},
		async has(connection, slot) {
			const acct = account(connection, slot);
			// No -w: the attributes only, so no value is read and no ACL asked.
			const r = await run(bin, ["find-generic-password", "-s", service, "-a", acct], undefined, ms);
			if (r.code === 44) return false;
			if (r.code !== 0) throw failure(`item ${acct}`, r, ms);
			return true;
		},
		async set(connection, slot, value) {
			const acct = account(connection, slot);
			if (!value || /\0/.test(value)) throw new KeychainError("the value is empty or holds a NUL", "failed");
			const line = addLine(acct, value, service);
			if (line.length > MAX_LINE) throw new KeychainError(`the value is too long for the Keychain store (about 1.4 KB at most; \`security -i\` cuts a line at 4 KB)`, "too_long");
			const r = await run(bin, ["-i"], line, ms);
			// -i's exit status is not trusted: what a later read returns is.
			const back = r.timedOut ? undefined : await get(connection, slot).catch(() => undefined);
			if (back === value) return;
			if (r.timedOut || r.code !== 0) throw failure(`item ${acct}`, r, ms);
			throw new KeychainError(`item ${acct} did not read back as written; set it again`, "mismatch");
		},
		async delete(connection, slot) {
			const acct = account(connection, slot);
			const r = await run(bin, ["delete-generic-password", "-s", service, "-a", acct], undefined, ms);
			if (r.code === 44) return false;
			if (r.code !== 0) throw failure(`item ${acct}`, r, ms);
			return true;
		},
	};
}

/** A store in memory, for tests and for a runtime that is given its secrets. */
export function memoryStore(initial: Record<string, string> = {}): SecretStore & { items: Map<string, string> } {
	const items = new Map(Object.entries(initial));
	const key = (c: string, s: Slot) => `${c}.${s}`;
	return {
		kind: "memory",
		items,
		async get(c, s) {
			return items.get(key(c, s));
		},
		async has(c, s) {
			return items.has(key(c, s));
		},
		async set(c, s, v) {
			items.set(key(c, s), v);
		},
		async delete(c, s) {
			return items.delete(key(c, s));
		},
		async getRaw(ref) {
			return items.get(`raw:${ref.service}/${ref.account}`);
		},
	};
}
