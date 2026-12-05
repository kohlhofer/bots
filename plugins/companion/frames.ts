// The companion's wire format, on a plain TCP connection: each frame is [type u8][length u24 big-endian][payload]. Type 1 is a JSON object,
// type 2 is 24 kHz PCM16 mono audio. Plain frames instead of a WebSocket keep the device's side small: no handshake, no masking.
export const JSON_FRAME = 1;
export const AUDIO_FRAME = 2;
/** The largest frame either side sends: a device's audio comes in 40 ms pieces, speech down in 32 KB pieces. */
export const MAX_FRAME = 256 * 1024;

export type Frame = { type: number; payload: Buffer };

export function encode(type: number, payload: Uint8Array): Buffer {
	if (payload.length > 0xffffff) throw new Error("frame too large");
	const h = Buffer.from([type, (payload.length >> 16) & 255, (payload.length >> 8) & 255, payload.length & 255]);
	return Buffer.concat([h, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)]);
}

export const encodeJson = (m: unknown): Buffer => encode(JSON_FRAME, Buffer.from(JSON.stringify(m), "utf8"));

/** Collects bytes from the socket into whole frames. A frame over `max` is a broken or hostile peer: push throws, and the socket is closed. */
export class FrameReader {
	private buf: Buffer = Buffer.alloc(0);
	private readonly max: number;
	constructor(max = MAX_FRAME) {
		this.max = max;
	}

	push(chunk: Buffer): Frame[] {
		this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
		const out: Frame[] = [];
		while (this.buf.length >= 4) {
			const len = (this.buf[1]! << 16) | (this.buf[2]! << 8) | this.buf[3]!;
			if (len > this.max) throw new Error(`a frame of ${len} bytes is over ${this.max}`);
			if (this.buf.length < 4 + len) break;
			out.push({ type: this.buf[0]!, payload: this.buf.subarray(4, 4 + len) });
			this.buf = this.buf.subarray(4 + len);
		}
		if (!this.buf.length) this.buf = Buffer.alloc(0);
		return out;
	}
}
