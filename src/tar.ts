// The little of tar that `bots backup` writes and `bots restore` reads (src/backup.ts): ustar entries for files and folders, with a pax header
// where a path or a size does not fit. Any tar program opens what this writes. The reader takes only what the writer makes: a link, a device
// or any other kind of entry is an error, so a file made to do harm with one never gets as far as a path.
const BLOCK = 512;
const PAX_MAX = 64 * 1024;

export type Entry = { path: string; dir: boolean; mode: number; mtime: number; size: number };
export class TarError extends Error {}

const octal = (n: number, width: number) => `${Math.floor(n).toString(8).padStart(width - 1, "0")}\0`;

function block(name: Buffer, type: string, mode: number, size: number, mtime: number): Buffer {
	const b = Buffer.alloc(BLOCK);
	name.copy(b, 0, 0, 100);
	b.write(octal(mode, 8), 100, "latin1");
	b.write(octal(0, 8), 108, "latin1");
	b.write(octal(0, 8), 116, "latin1");
	b.write(octal(size, 12), 124, "latin1");
	b.write(octal(mtime, 12), 136, "latin1");
	b.write("        ", 148, "latin1");
	b.write(type, 156, "latin1");
	b.write("ustar\x0000", 257, "latin1");
	let sum = 0;
	for (const x of b) sum += x;
	b.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
	return b;
}

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** One pax record: "<its own length> key=value\n". */
function record(key: string, value: string): Buffer {
	const rest = Buffer.byteLength(` ${key}=${value}\n`);
	let len = rest + 1;
	while (String(len).length + rest !== len) len = String(len).length + rest;
	return Buffer.from(`${len} ${key}=${value}\n`);
}

/** What goes before an entry's bytes. */
export function header(e: Entry): Buffer {
	const name = Buffer.from(e.dir ? `${e.path}/` : e.path);
	const mtime = Math.max(0, e.mtime);
	const pax: Buffer[] = [];
	if (name.length > 100 || name.some((x) => x > 126)) pax.push(record("path", name.toString("utf8")));
	const big = e.size >= 8 ** 11;
	if (big) pax.push(record("size", String(e.size)));
	const own = block(name, e.dir ? "5" : "0", e.mode & 0o777, big ? 0 : e.size, mtime);
	if (!pax.length) return own;
	const body = Buffer.concat(pax);
	return Buffer.concat([block(Buffer.from("pax"), "x", 0o600, body.length, mtime), body, padding(body.length), own]);
}

/** What goes after an entry's bytes. */
export const trailer = (size: number): Buffer => padding(size);
/** What ends an archive. */
export const END: Buffer = Buffer.alloc(BLOCK * 2);

/** Reads exact lengths off a stream of chunks. */
class Source {
	private readonly it: AsyncIterator<Buffer>;
	private left: Buffer = Buffer.alloc(0);
	constructor(from: AsyncIterable<Buffer>) {
		this.it = from[Symbol.asyncIterator]();
	}
	/** At most `max` bytes, at least one; undefined at the end. */
	async some(max: number): Promise<Buffer | undefined> {
		while (!this.left.length) {
			const n = await this.it.next();
			if (n.done) return undefined;
			this.left = n.value;
		}
		const out = this.left.subarray(0, max);
		this.left = this.left.subarray(out.length);
		return out;
	}
	async exactly(n: number): Promise<Buffer> {
		const parts: Buffer[] = [];
		for (let need = n; need > 0; ) {
			const got = await this.some(need);
			if (!got) throw new TarError("the file ends too early: it is not complete");
			parts.push(got);
			need -= got.length;
		}
		return Buffer.concat(parts);
	}
}

const number = (b: Buffer, at: number, len: number): number => {
	const t = b.toString("latin1", at, at + len).replace(/[\0 ]+$/, "").trim();
	if (!/^[0-7]*$/.test(t)) throw new TarError("a number in it cannot be read");
	return t ? Number.parseInt(t, 8) : 0;
};

function paxOf(b: Buffer): { path?: string; size?: number } {
	const out: { path?: string; size?: number } = {};
	for (let at = 0; at < b.length; ) {
		const space = b.indexOf(32, at);
		const len = Number(b.toString("latin1", at, Math.max(at, space)));
		if (space < 0 || !Number.isInteger(len) || len < 5 || at + len > b.length || b[at + len - 1] !== 10) throw new TarError("a header in it cannot be read");
		const text = b.toString("utf8", space + 1, at + len - 1);
		const eq = text.indexOf("=");
		const [key, value] = [text.slice(0, eq), text.slice(eq + 1)];
		if (key === "path") out.path = value;
		else if (key === "size" && /^\d{1,15}$/.test(value)) out.size = Number(value);
		else throw new TarError(`a header in it says something bots backup never writes (${key.slice(0, 40)})`);
		at += len;
	}
	return out;
}

/** Every entry in turn. `each` must read the bytes it is handed to their end. Resolves at the archive's end mark, and throws when there is none. */
export async function readTar(from: AsyncIterable<Buffer>, each: (e: Entry, bytes: AsyncIterable<Buffer>) => Promise<void>): Promise<void> {
	const src = new Source(from);
	let pax: { path?: string; size?: number } = {};
	for (;;) {
		const b = await src.exactly(BLOCK);
		if (b.every((x) => x === 0)) {
			// To the very end, so that the compressed stream's own checksum is checked.
			while (await src.some(BLOCK * 128));
			return;
		}
		let sum = 0;
		for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : b[i];
		if (sum !== number(b, 148, 8)) throw new TarError("a header in it is damaged");
		const type = String.fromCharCode(b[156]);
		const size = pax.size ?? number(b, 124, 12);
		if (type === "x") {
			if (size > PAX_MAX || pax.path !== undefined || pax.size !== undefined) throw new TarError("a header in it is too long");
			pax = paxOf(await src.exactly(size));
			await src.exactly((BLOCK - (size % BLOCK)) % BLOCK);
			continue;
		}
		const nul = b.indexOf(0);
		const raw = pax.path ?? b.toString("utf8", 0, nul < 0 || nul > 100 ? 100 : nul);
		pax = {};
		if (type !== "0" && type !== "5") throw new TarError(`${JSON.stringify(raw.slice(0, 200))} is a link or another special file, which bots backup never writes`);
		const dir = type === "5";
		if (dir && size) throw new TarError("a folder in it has contents of its own");
		let left = size;
		async function* bytes() {
			while (left > 0) {
				const got = await src.some(left);
				if (!got) throw new TarError("the file ends too early: it is not complete");
				left -= got.length;
				yield got;
			}
		}
		await each({ path: dir ? raw.replace(/\/$/, "") : raw, dir, mode: number(b, 100, 8), mtime: number(b, 136, 12), size }, bytes());
		if (left > 0) throw new Error("an entry was not read to its end");
		await src.exactly((BLOCK - (size % BLOCK)) % BLOCK);
	}
}
