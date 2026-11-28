// Raw HTTP/2 frames for the tests that play a hostile guest (test/browser-attack.test.ts) and the fake guest's rogue frames
// (test/browser-fake.ts): what node's own client would never send. HPACK is without Huffman coding and without a dynamic
// table, which is what the host's SETTINGS_HEADER_TABLE_SIZE of 0 allows.
export const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
export const T = { DATA: 0, HEADERS: 1, PRIORITY: 2, RST: 3, SETTINGS: 4, PUSH: 5, PING: 6, GOAWAY: 7, WU: 8, CONT: 9 };
export const F = { END_STREAM: 1, ACK: 1, END_HEADERS: 4, PADDED: 8, PRIORITY: 0x20 };

export const frame = (type: number, flags: number, id: number, payload: Buffer = Buffer.alloc(0)): Buffer => {
	const h = Buffer.alloc(9);
	h.writeUIntBE(payload.length, 0, 3);
	h[3] = type;
	h[4] = flags;
	h.writeUInt32BE(id & 0x7fffffff, 5);
	return Buffer.concat([h, payload]);
};
export const u32 = (n: number): Buffer => {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n >>> 0);
	return b;
};
export const settings = (pairs: [number, number][]): Buffer =>
	Buffer.concat(
		pairs.map(([k, v]) => {
			const b = Buffer.alloc(6);
			b.writeUInt16BE(k);
			b.writeUInt32BE(v >>> 0, 2);
			return b;
		}),
	);
const hint = (prefix: number, flags: number, v: number): Buffer => {
	const max = (1 << prefix) - 1;
	if (v < max) return Buffer.from([flags | v]);
	const out = [flags | max];
	v -= max;
	while (v >= 128) (out.push((v & 127) | 128), (v >>= 7));
	out.push(v);
	return Buffer.from(out);
};
export const hstr = (s: string | Buffer): Buffer => {
	const b = Buffer.isBuffer(s) ? s : Buffer.from(s);
	return Buffer.concat([hint(7, 0, b.length), b]);
};
export const litIdx = (idx: number, v: string | Buffer): Buffer => Buffer.concat([hint(4, 0, idx), hstr(v)]);
export const litNew = (n: string, v: string | Buffer): Buffer => Buffer.concat([Buffer.from([0]), hstr(n), hstr(v)]);
/** A request's header block: 0x20 first (a table size update to 0, which the host's setting demands before the first field), then POST (0x83, GET is 0x82), https, the path and an authority. */
export const req = (p = "/p", method = 0x83): Buffer => Buffer.concat([Buffer.from([0x20, method, 0x86]), litIdx(4, p), litIdx(1, "h")]);
/** HEADERS opening a stream. */
export const open = (id: number, p = "/p", end = false): Buffer => frame(T.HEADERS, F.END_HEADERS | (end ? F.END_STREAM : 0), id, req(p));
