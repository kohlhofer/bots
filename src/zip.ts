// A small zip writer and reader for a shared persona (src/persona-share.ts): deflate or stored entries, no encryption, no zip64.
// The reader is for a file someone else made: every name is checked (no absolute path, no `..`, no backslash), the count and
// the sizes are bounded before and while inflating, and folders, `__MACOSX/` and `.DS_Store` are passed over.
import zlib from "node:zlib";

export type ZipEntry = { path: string; data: Buffer };
export type ZipLimits = { files: number; bytes: number };

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
/** 1980-01-01 00:00 in DOS time: the entries carry no clock, so the same files always make the same zip. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

/** A zip of the entries, deflated, names in UTF-8. */
export function makeZip(entries: ZipEntry[]): Buffer {
	const parts: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const name = Buffer.from(e.path, "utf8");
		const deflated = zlib.deflateRawSync(e.data);
		const crc = zlib.crc32(e.data);
		const head = Buffer.alloc(30);
		head.writeUInt32LE(LOCAL, 0);
		head.writeUInt16LE(20, 4);
		head.writeUInt16LE(0x0800, 6);
		head.writeUInt16LE(8, 8);
		head.writeUInt16LE(0, 10);
		head.writeUInt16LE(DOS_DATE, 12);
		head.writeUInt32LE(crc, 14);
		head.writeUInt32LE(deflated.length, 18);
		head.writeUInt32LE(e.data.length, 22);
		head.writeUInt16LE(name.length, 26);
		head.writeUInt16LE(0, 28);
		parts.push(head, name, deflated);
		const c = Buffer.alloc(46);
		c.writeUInt32LE(CENTRAL, 0);
		c.writeUInt16LE(20, 4);
		c.writeUInt16LE(20, 6);
		c.writeUInt16LE(0x0800, 8);
		c.writeUInt16LE(8, 10);
		c.writeUInt16LE(0, 12);
		c.writeUInt16LE(DOS_DATE, 14);
		c.writeUInt32LE(crc, 16);
		c.writeUInt32LE(deflated.length, 20);
		c.writeUInt32LE(e.data.length, 24);
		c.writeUInt16LE(name.length, 28);
		c.writeUInt32LE(0o100644 * 0x10000, 38);
		c.writeUInt32LE(offset, 42);
		central.push(c, name);
		offset += head.length + name.length + deflated.length;
	}
	const dir = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(END, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(dir.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...parts, dir, end]);
}

/** A name a zip may hold here: relative, forward slashes, no `.` or `..` part. */
const safeName = (n: string) => !!n && !n.startsWith("/") && !n.includes("\\") && !n.includes("\0") && n.split("/").every((p) => p !== ".." && p !== ".");

/** The files of a zip, or throws why it cannot be read. */
export function readZip(buf: Buffer, limits: ZipLimits): ZipEntry[] {
	let at = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--)
		if (buf.readUInt32LE(i) === END) {
			at = i;
			break;
		}
	if (at < 0) throw new Error("it is not a zip file");
	const count = buf.readUInt16LE(at + 10);
	let p = buf.readUInt32LE(at + 16);
	if (count > limits.files * 4) throw new Error(`it holds ${count} entries; a shared persona has at most ${limits.files} files`);
	const out: ZipEntry[] = [];
	let total = 0;
	for (let i = 0; i < count; i++) {
		if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new Error("its list of files is damaged");
		const flags = buf.readUInt16LE(p + 8);
		const crc = buf.readUInt32LE(p + 16);
		const method = buf.readUInt16LE(p + 10);
		const csize = buf.readUInt32LE(p + 20);
		const size = buf.readUInt32LE(p + 24);
		const nlen = buf.readUInt16LE(p + 28);
		const xlen = buf.readUInt16LE(p + 30);
		const clen = buf.readUInt16LE(p + 32);
		const local = buf.readUInt32LE(p + 42);
		const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
		p += 46 + nlen + xlen + clen;
		if (name.endsWith("/") || name.startsWith("__MACOSX/") || name.split("/").at(-1) === ".DS_Store") continue;
		if (!safeName(name)) throw new Error(`it holds a file with a name that points outside it, ${JSON.stringify(name.slice(0, 80))}`);
		if (flags & 1) throw new Error(`${name} is encrypted`);
		if (method !== 0 && method !== 8) throw new Error(`${name} is packed in a way this reader does not know`);
		if (out.length >= limits.files) throw new Error(`it holds more than ${limits.files} files`);
		total += size;
		if (total > limits.bytes) throw new Error(`its files come to more than ${Math.round(limits.bytes / 1024)} KB`);
		if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL) throw new Error(`${name} is damaged`);
		const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
		const raw = buf.subarray(start, start + csize);
		if (raw.length !== csize) throw new Error(`${name} is cut short`);
		let data: Buffer;
		try {
			data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
		} catch {
			throw new Error(`${name} cannot be unpacked`);
		}
		if (data.length !== size || zlib.crc32(data) !== crc) throw new Error(`${name} is damaged`);
		out.push({ path: name, data });
	}
	return out;
}
