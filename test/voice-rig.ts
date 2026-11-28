// A fake voice server for the voice tests: /v1/audio/speech answers a WAV, /v1/models lists the voice model. Nothing here is a real host, model id or key.
import http from "node:http";
import type { House } from "../src/house.ts";
import path from "node:path";
import { pluginMessage, type PluginLoad } from "../src/plugin.ts";
import { voicePlugin } from "../plugins/voice/index.ts";
import type { VoiceOpts } from "../plugins/voice/service.ts";
import { findMessage } from "../src/surface.ts";

/** A 24 kHz mono 16-bit WAV of these samples. */
export function wavOf(pcm: Uint8Array, rate = 24_000, bits = 16): Uint8Array {
	const out = new Uint8Array(44 + pcm.length);
	const v = new DataView(out.buffer);
	const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
	w(0, "RIFF");
	v.setUint32(4, 36 + pcm.length, true);
	w(8, "WAVEfmt ");
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, rate, true);
	v.setUint32(28, rate * (bits / 8), true);
	v.setUint16(32, bits / 8, true);
	v.setUint16(34, bits, true);
	w(36, "data");
	v.setUint32(40, pcm.length, true);
	out.set(pcm, 44);
	return out;
}

export type Seen = { url?: string; authorization?: string; body: string };

/** A server of POST /v1/audio/speech: `handler` answers each request; every request seen is listed. */
export async function speechServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
	const seen: Seen[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			seen.push({ url: req.url, authorization: req.headers.authorization, body });
			handler(req, res, body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	return { seen, port, base: `http://127.0.0.1:${port}/v1`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

/** An answer of a WAV of `samples` samples of silence. */
export const speaks = (samples = 2400) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
	res.writeHead(200, { "content-type": "audio/wav" });
	res.end(wavOf(new Uint8Array(samples * 2)));
};

/** What the desk reads of a house, as the voice plugin's service gets it (ServiceEnv.message and messages). */
export function deskReads(house: House) {
	return {
		owner: house.owner.id,
		message: (box: string, id: string) => {
			const m = findMessage(house, box, id);
			return m ? pluginMessage(m) : undefined;
		},
		messages: (box: string) => house.scan(box).messages.map(pluginMessage),
	};
}

/** The voice plugin as a start loads it, with a test's own realtime session, speech, probe and timings. */
export function voiceLoad(opts: VoiceOpts = {}): PluginLoad {
	const dir = path.join(import.meta.dirname, "..", "plugins", "voice");
	return { spec: dir, path: dir, entry: path.join(dir, "index.ts"), ui: path.join(dir, "ui"), plugin: voicePlugin(opts), state: "loaded" };
}
