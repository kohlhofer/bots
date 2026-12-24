// The secret store where there is no Keychain (Linux): one file per secret under ~/.config/bots/store/<service>/<connection>.<slot>,
// each AES-256-GCM, with the key in one 32-byte file. What the encryption does is small and is said plainly (docs/linux.md): with the
// key kept beside the data (the default) it guards against a corrupted or altered file and against a copy of the data files alone; it
// does not guard against anything that can read both, which is any process running as the owner, root, and a backup that copies
// ~/.config/bots. With BOTS_STORE_KEY naming a key file elsewhere (a systemd credential, a volume that is not always mounted) it also
// guards a copy of ~/.config/bots. There is no login password and no lock: this is weaker at rest than the Keychain, and the page says so.
//
// Format: `v1:` + base64(iv 12 | tag 16 | ciphertext), the AAD being `<service>/<connection>.<slot>`, so a file renamed to another slot does
// not decrypt. A secret is never in an error, a log line or argv. Every read opens with O_NOFOLLOW and checks the open file (a regular
// file, the owner's, no group or other bits), as `readSecret` does for bots.shell.secrets. A key is made once, atomically with its content
// (a temp file linked into place), and never while items exist that it would not open.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CMD } from "./cmd-name.ts";
import { CONN_NAME, type Slot } from "./connections.ts";
import { KeychainError, keychainStore, SERVICE, type SecretStore } from "./keychain.ts";
import type { Host } from "./platform.ts";

const SLOTS: Slot[] = ["secret", "client_secret", "refresh_token"];
export const MAX_VALUE = 64 * 1024;
/** An item file is at most 12 + 16 bytes and a value of MAX_VALUE, in base64: anything much larger is not one of ours. */
const MAX_FILE = 128 * 1024;
const KEY_BYTES = 32;
const STALE_TMP_MS = 60_000;
const SERVICE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/;

const failed = (message: string) => new KeychainError(message, "failed");
const myUid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined);

export type FileStoreOptions = { dir?: string; keyFile?: string; service?: string };

/** The default places: `~/.config/bots/store` and its key beside it, or BOTS_STORE_KEY (an absolute path) for the key. */
export function places(opts: FileStoreOptions, env: NodeJS.ProcessEnv = process.env): { dir: string; keyFile: string; service: string } {
	const service = opts.service ?? env.BOTS_KEYCHAIN_SERVICE ?? SERVICE;
	if (!SERVICE_NAME.test(service)) throw new Error("the secret store's service name is letters, digits and . _ - only, and does not start with a dot");
	const dir = opts.dir ?? path.join(os.homedir(), ".config", "bots", "store");
	let keyFile = opts.keyFile;
	if (!keyFile && !opts.dir && env.BOTS_STORE_KEY) {
		if (!path.isAbsolute(env.BOTS_STORE_KEY)) throw new Error("BOTS_STORE_KEY must be the absolute path of the key file");
		keyFile = env.BOTS_STORE_KEY;
	}
	return { dir, keyFile: keyFile ?? path.join(path.dirname(dir), "store.key"), service };
}

const chmodSentence = (p: string, mode: string) => `${p} must belong to you and not be readable by others: run \`chmod ${mode} ${p}\``;

/** The open file's checks: a regular file, the owner's, no group or other bits. */
function checkFile(fd: number, p: string): fs.Stats {
	const st = fs.fstatSync(fd);
	if (!st.isFile()) throw failed(`${p} is not a regular file`);
	const uid = myUid();
	if (uid !== undefined && st.uid !== uid) throw failed(chmodSentence(p, "600"));
	if ((st.mode & 0o077) !== 0) throw failed(chmodSentence(p, "600"));
	return st;
}

/** The file's bytes through O_NOFOLLOW and the checks above, or undefined when it is not there. */
function readChecked(p: string, max: number): Buffer | undefined {
	let fd: number;
	try {
		fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw failed(`${p} is a symbolic link; the secret store does not follow those`);
		throw failed(`${p} could not be opened (${code ?? "error"})`);
	}
	try {
		const st = checkFile(fd, p);
		if (st.size > max) throw failed(`${p} is larger than the secret store writes`);
		const buf = Buffer.alloc(st.size);
		let at = 0;
		while (at < st.size) {
			const n = fs.readSync(fd, buf, at, st.size - at, at);
			if (n === 0) break;
			at += n;
		}
		return buf.subarray(0, at);
	} finally {
		fs.closeSync(fd);
	}
}

/** The directory a secret sits in must be the owner's and closed to others, and not a link: a link would let a file sit elsewhere. */
function checkDir(p: string, absentOk: boolean): boolean {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(p);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT" && absentOk) return false;
		throw failed(`${p} could not be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
	}
	const uid = myUid();
	if (st.isSymbolicLink()) throw failed(`${p} is a symbolic link: the folder must be a real folder that belongs to you, with mode 700 (a link to one is not accepted)`);
	if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) throw failed(chmodSentence(p, "700"));
	return true;
}

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(4, "0");
const foreign = (p: string, uid: number) => `${p} belongs to another user (uid ${uid}): bots reads it only from a file of yours; make it yours, or remove it and start bots again`;

/**
 * A secret of the owner's that is not in the store, read as the store reads its files (O_NOFOLLOW, then the open file checked): the API
 * token and the model's key files. Undefined when it is not there. A link, something other than a regular file, a file of another user
 * or one larger than `max` throws a sentence that says what to do. A file of the owner's that others may read is the one old installs
 * left (written before the mode was set): its mode is set to 0600 on the open file, and `warn` says so.
 */
export function readOwnSecret(p: string, warn: (line: string) => void, max = MAX_VALUE): string | undefined {
	let fd: number;
	try {
		fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw new Error(`${p} is a symbolic link: bots reads it only from a real file of yours, so put the file itself there`);
		throw new Error(`${p} could not be opened (${code ?? "error"})`);
	}
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile()) throw new Error(`${p} is not a regular file`);
		const uid = myUid();
		if (uid !== undefined && st.uid !== uid) throw new Error(foreign(p, st.uid));
		if (st.mode & 0o077) {
			fs.fchmodSync(fd, 0o600);
			warn(`WARN ${p} could be read by others (mode ${octal(st.mode)}); it is now 0600`);
		}
		if (st.size > max) throw new Error(`${p} is larger than ${max} bytes, which no key or token is`);
		const buf = Buffer.alloc(st.size);
		let at = 0;
		while (at < st.size) {
			const n = fs.readSync(fd, buf, at, st.size - at, at);
			if (n === 0) break;
			at += n;
		}
		return buf.subarray(0, at).toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

/** The files and folders bots itself keeps in ~/.config/bots that are not JSON: never a key file. Every JSON file there is bots's too. */
const OWN_FILES: ReadonlySet<string> = new Set(["token", "store.key", "store", "secrets", "device-id"]);

/**
 * Whether `name` may be a key file's name (a model's, a plugin's server's): a plain file name in ~/.config/bots, no folder, never a `.json`
 * file (the sign-ins, connections, push keys and plugin state are JSON) and never one of bots's own files there. Case does not matter: a Mac's
 * disk ignores it.
 */
export function isKeyFileName(name: string): boolean {
	const n = name.toLowerCase();
	return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && !n.endsWith(".json") && !n.endsWith(".tmp") && !OWN_FILES.has(n);
}

/** What a refused key file name is told. */
export const KEY_FILE_RULE = "a plain file name in ~/.config/bots/ (letters, digits, dots, dashes and underscores, no folder), not a .json file and not token, store.key, store, secrets or device-id";

/** Each line said once per process: a key is read on every call, and a refused file would otherwise fill the log. */
const said = new Set<string>();
export const sayOnce = (line: string): void => {
	if (said.has(line)) return;
	said.add(line);
	console.error(line);
};

/** A key file's key, read through readOwnSecret's checks and trimmed; undefined when there is none. A name isKeyFileName refuses throws. */
export function readKeyFile(name: string, env: NodeJS.ProcessEnv, warn: (line: string) => void): string | undefined {
	if (!isKeyFileName(name)) throw new Error(`${name} is not a key file's name: it must be ${KEY_FILE_RULE}`);
	return readOwnSecret(path.join(env.HOME ?? "/", ".config", "bots", name), warn)?.trim() || undefined;
}

/**
 * The folder the owner's secrets sit in (`~/.config/bots`): made with mode 0700 when missing; a link or a folder of another user throws;
 * one of the owner's that others may open is set to 0700, and `warn` says so.
 */
export function ensureOwnDir(p: string, warn: (line: string) => void): void {
	fs.mkdirSync(p, { recursive: true, mode: 0o700 });
	const st = fs.lstatSync(p);
	if (st.isSymbolicLink()) throw new Error(`${p} is a symbolic link: the folder must be a real folder that belongs to you, with mode 700 (a link to one is not accepted)`);
	if (!st.isDirectory()) throw new Error(`${p} is not a folder`);
	const uid = myUid();
	if (uid !== undefined && st.uid !== uid) throw new Error(foreign(p, st.uid));
	if (st.mode & 0o077) {
		fs.chmodSync(p, 0o700);
		warn(`WARN ${p} could be opened by others (mode ${octal(st.mode)}); it is now 0700`);
	}
}

const fsyncDir = (p: string) => {
	const fd = fs.openSync(p, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
};

/** Whether any secret file is in the store: a key made now could not open it. Only a folder that is not there counts as empty: one that cannot be listed may hold items, so no key is made over it. */
function itemsExist(dir: string): boolean {
	const unreadable = (p: string, err: unknown) => failed(`${p} could not be listed (${(err as NodeJS.ErrnoException).code ?? "error"}), so no new key is made over secrets that may be there: run \`chmod -R u+rwX ${p}\` if it is yours`);
	let services: fs.Dirent[];
	try {
		services = fs.readdirSync(dir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw unreadable(dir, err);
	}
	for (const s of services) {
		if (s.name.startsWith(".") || !s.isDirectory()) continue;
		try {
			if (fs.readdirSync(path.join(dir, s.name)).some((n) => !n.startsWith("."))) return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw unreadable(path.join(dir, s.name), err);
		}
	}
	return false;
}

export function fileStore(opts: FileStoreOptions = {}): SecretStore {
	if (process.env.NODE_TEST_CONTEXT && !opts.dir) throw new Error("fileStore: a test must give a directory");
	const { dir, keyFile, service } = places(opts);
	const serviceDir = path.join(dir, service);
	let swept = false;
	let keySwept = false;
	// The key lives beside the data unless the owner put it elsewhere (a volume, a credential): a folder they chose is never made here.
	const keyDir = path.dirname(keyFile);
	const keyAtDefault = keyFile === path.join(path.dirname(dir), "store.key");
	const viaEnv = !!process.env.BOTS_STORE_KEY && keyFile === process.env.BOTS_STORE_KEY;
	// The CLI is a second process: it must be given the same variable as the one that runs bots, or it looks for the key in the wrong place.
	const byHand = `To make a key by hand: head -c 32 /dev/urandom > ${keyFile}; chmod 600 ${keyFile}`;

	const account = (connection: string, slot: Slot): string => {
		if (!CONN_NAME.test(connection) || !SLOTS.includes(slot)) throw failed(`bad connection or slot ${JSON.stringify(`${connection}.${slot}`)}`);
		return `${connection}.${slot}`;
	};
	const aad = (acct: string) => Buffer.from(`${service}/${acct}`);

	/** The key, or undefined when there is none. A key that is not exactly 32 bytes is refused. */
	const readKey = (): Buffer | undefined => {
		const k = readChecked(keyFile, 4 * KEY_BYTES);
		if (k === undefined) return undefined;
		sweepKeyTmp();
		if (k.length !== KEY_BYTES) throw failed(`${keyFile} is not a key this store wrote (it must be exactly ${KEY_BYTES} bytes); the secrets already stored can no longer be read${viaEnv ? " until it is the key they were made with" : `, so set them again after removing ${dir}`}`);
		return k;
	};
	const keyMissing = () =>
		failed(
			viaEnv
				? `the key ${keyFile} is not there, so the secrets stored under ${dir} cannot be read now: check first that its folder's volume or credential is present`
				: `the key ${keyFile} is missing, so the secrets stored under ${dir} can no longer be read. If bots runs with BOTS_STORE_KEY, set the same here and retry; if it does not, remove ${dir} and set them again.`,
		);
	/** A key made but not linked, or linked and not yet unlinked, is a second name for the key: older than a minute, it is removed. */
	const sweepKeyTmp = () => {
		if (keySwept) return;
		keySwept = true;
		try {
			const prefix = `.${path.basename(keyFile)}.`;
			const now = Date.now();
			for (const n of fs.readdirSync(keyDir))
				if (n.startsWith(prefix) && n.endsWith(".tmp"))
					try {
						const p = path.join(keyDir, n);
						const st = fs.lstatSync(p);
						if (st.isFile() && now - st.mtimeMs > STALE_TMP_MS) fs.rmSync(p, { force: true });
					} catch {}
		} catch {}
	};

	/** The key for a write: the one there, else a new one made atomically with its content, and not while items exist that it could not open. */
	const keyForSet = (): Buffer => {
		const have = readKey();
		if (have) return have;
		if (itemsExist(dir)) {
			// Another process may have made the key between the read above and the scan: its items are then ours to open too.
			const raced = readKey();
			if (raced) return raced;
			throw keyMissing();
		}
		if (keyAtDefault) fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
		else {
			// A folder the owner chose is made by them: never here, where a volume that is not mounted would leave the key on the wrong disk.
			let there: boolean;
			try {
				there = checkDir(keyDir, true);
			} catch (err) {
				throw failed(`${(err as Error).message}. ${byHand}`);
			}
			if (!there) throw failed(`the key file's folder ${keyDir} is not there: is its volume or credential present? ${byHand}`);
		}
		sweepKeyTmp();
		const tmp = path.join(keyDir, `.${path.basename(keyFile)}.${randomBytes(6).toString("hex")}.tmp`);
		const key = randomBytes(KEY_BYTES);
		let fd: number | undefined;
		try {
			fd = fs.openSync(tmp, "wx", 0o600);
			fs.writeSync(fd, key);
			fs.fsyncSync(fd);
			fs.closeSync(fd);
			fd = undefined;
			try {
				fs.linkSync(tmp, keyFile);
			} catch (err) {
				// Someone else made it first: theirs is the key.
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw failed(`the key ${keyFile} could not be created (${(err as NodeJS.ErrnoException).code ?? "error"})`);
				const theirs = readKey();
				if (!theirs) throw keyMissing();
				return theirs;
			}
			// The key has its name now: the temp name is a second link to it and goes at once, not at the end.
			fs.rmSync(tmp, { force: true });
			try {
				fsyncDir(keyDir);
			} catch {}
			return key;
		} catch (err) {
			if (err instanceof KeychainError) throw err;
			throw failed(`the key ${keyFile} could not be created (${(err as NodeJS.ErrnoException).code ?? "error"})`);
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
			fs.rmSync(tmp, { force: true });
		}
	};

	const ensureDirs = () => {
		fs.mkdirSync(serviceDir, { recursive: true, mode: 0o700 });
		checkDir(dir, false);
		checkDir(serviceDir, false);
		if (!swept) {
			swept = true;
			// A write cut off between its temp file and its rename leaves one; a live write's is younger than a minute.
			const now = Date.now();
			for (const n of fs.readdirSync(serviceDir))
				if (/^\..*\.tmp$/.test(n))
					try {
						const p = path.join(serviceDir, n);
						const st = fs.lstatSync(p);
						if (st.isFile() && now - st.mtimeMs > STALE_TMP_MS) fs.rmSync(p, { force: true });
					} catch {}
		}
	};

	return {
		kind: "file",
		async get(connection, slot) {
			const acct = account(connection, slot);
			if (!checkDir(dir, true) || !checkDir(serviceDir, true)) return undefined;
			const file = readChecked(path.join(serviceDir, acct), MAX_FILE);
			if (file === undefined) return undefined;
			const text = file.toString("utf8");
			const bad = () => failed(`item ${acct} did not decrypt: the key changed or the file was altered; set it again`);
			if (!text.startsWith("v1:")) throw bad();
			const raw = Buffer.from(text.slice(3).trim(), "base64");
			if (raw.length < 12 + 16 + 1) throw bad();
			const key = readKey();
			if (!key) throw keyMissing();
			try {
				const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
				d.setAAD(aad(acct));
				d.setAuthTag(raw.subarray(12, 28));
				return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
			} catch {
				throw bad();
			}
		},
		async getRaw() {
			throw failed(`auth.keychain names a macOS Keychain item; on this computer set the secret with \`${CMD} connection set <name>\` and remove auth.keychain`);
		},
		async has(connection, slot) {
			const acct = account(connection, slot);
			if (!checkDir(dir, true) || !checkDir(serviceDir, true)) return false;
			// The same checks as a read, with no decryption, and the key that would open it must be there: a slot shown as set is one `get` can read.
			if (readChecked(path.join(serviceDir, acct), MAX_FILE) === undefined) return false;
			// An item with no key is a store that cannot be read, not an unset slot: Setup shows the problem (an unmounted key volume, a key removed).
			if (readKey() === undefined) throw keyMissing();
			return true;
		},
		async set(connection, slot, value) {
			const acct = account(connection, slot);
			if (!value || value.includes("\0")) throw failed("the value is empty or holds a NUL");
			if (Buffer.byteLength(value) > MAX_VALUE) throw new KeychainError("the value is too long for the secret store (64 KB at most)", "too_long");
			ensureDirs();
			const key = keyForSet();
			const iv = randomBytes(12);
			const c = createCipheriv("aes-256-gcm", key, iv);
			c.setAAD(aad(acct));
			const ct = Buffer.concat([c.update(value, "utf8"), c.final()]);
			const body = `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")}\n`;
			const tmp = path.join(serviceDir, `.${acct}.${randomBytes(6).toString("hex")}.tmp`);
			let fd: number | undefined;
			try {
				fd = fs.openSync(tmp, "wx", 0o600);
				fs.writeSync(fd, body);
				fs.fsyncSync(fd);
				fs.closeSync(fd);
				fd = undefined;
				fs.renameSync(tmp, path.join(serviceDir, acct));
				fsyncDir(serviceDir);
			} catch (err) {
				throw failed(`item ${acct} could not be written (${(err as NodeJS.ErrnoException).code ?? "error"})`);
			} finally {
				if (fd !== undefined) fs.closeSync(fd);
				fs.rmSync(tmp, { force: true });
			}
		},
		async delete(connection, slot) {
			const acct = account(connection, slot);
			if (!checkDir(dir, true) || !checkDir(serviceDir, true)) return false;
			try {
				fs.unlinkSync(path.join(serviceDir, acct));
				return true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
				throw failed(`item ${acct} could not be deleted (${(err as NodeJS.ErrnoException).code ?? "error"})`);
			}
		},
	};
}

/** The store for this computer: the Keychain on a Mac, encrypted files on Linux, and a store that refuses on anything else. */
export function secretStore(h: Host, opts: { keychain?: Parameters<typeof keychainStore>[0]; file?: FileStoreOptions } = {}): SecretStore {
	if (h.os === "darwin") return keychainStore(opts.keychain);
	if (h.os === "linux") return fileStore(opts.file);
	const no = async (): Promise<never> => {
		throw new KeychainError("secrets need macOS or Linux", "failed");
	};
	return { get: no, has: no, set: no, delete: no, getRaw: no };
}
