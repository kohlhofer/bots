// Speech out of the voice server: POST <base_url>/audio/speech with the voice model's id, answered with a 24 kHz PCM16 WAV. Used to speak a persona's reply
// directly, with no realtime model in between. Every call has a timeout; a failure is a code and a plain sentence, never the server's own text.
import { keyOverPlainHttp } from "../../src/plugin-util.ts";
import { voiceKey, type VoiceSettings } from "./config.ts";

/** The realtime model and its speech endpoint speak and listen at this rate, in 16-bit mono. */
export const RATE = 24_000;

export type SpeechCode = "no-key" | "plain-http" | "secret" | "unreachable" | "timeout" | "refused" | "status" | "format";

export class VoiceError extends Error {
	override name = "VoiceError";
	readonly code: SpeechCode;
	constructor(code: SpeechCode, message: string) {
		super(message);
		this.code = code;
	}
}

/** What the page and the log say for each failure: no host, key or server text. */
export const SPEECH_SAID: Record<SpeechCode, string> = {
	"no-key": "the voice server's key file is missing or empty",
	"plain-http": "the voice server's key would go over plain http to another computer",
	secret: "the text to speak holds a secret, so it was not sent",
	unreachable: "the voice server did not answer",
	timeout: "the voice server took too long to speak",
	refused: "the voice server refused the key",
	status: "the voice server could not speak that",
	format: "the voice server answered with audio bots cannot play",
};

/** The PCM16 bytes of a 24 kHz mono 16-bit WAV: the data chunk, wherever it sits. */
export function wavPcm(u8: Uint8Array): Uint8Array {
	const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	let rate = 0;
	let bits = 0;
	let channels = 0;
	if (u8.length < 12 || String.fromCharCode(...u8.subarray(0, 4)) !== "RIFF") throw new VoiceError("format", SPEECH_SAID.format);
	for (let o = 12; o + 8 <= u8.length; ) {
		const id = String.fromCharCode(...u8.subarray(o, o + 4));
		const n = v.getUint32(o + 4, true);
		if (id === "fmt " && o + 24 <= u8.length) {
			channels = v.getUint16(o + 10, true);
			rate = v.getUint32(o + 12, true);
			bits = v.getUint16(o + 22, true);
		}
		if (id === "data") {
			if (rate !== RATE || bits !== 16 || channels !== 1) throw new VoiceError("format", SPEECH_SAID.format);
			const end = Math.min(u8.length, o + 8 + n);
			return u8.slice(o + 8, end - ((end - o - 8) & 1));
		}
		o += 8 + n + (n & 1);
	}
	throw new VoiceError("format", SPEECH_SAID.format);
}

export type SpeechOpts = { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; timeoutMs?: number; secrets?: readonly string[]; /** Another check for a secret in the text: the core's, for the bots token. */ holds?: (text: string) => boolean };
export const SPEECH_TIMEOUT_MS = 30_000;

/** `text` spoken by the voice server as PCM16 at 24 kHz. Throws a VoiceError. */
export async function speechPcm(s: Pick<VoiceSettings, "id" | "baseUrl" | "keyFile">, text: string, opts: SpeechOpts = {}): Promise<Uint8Array> {
	const env = opts.env ?? process.env;
	for (const secret of opts.secrets ?? []) if (secret.length >= 8 && text.includes(secret.slice(0, 16))) throw new VoiceError("secret", SPEECH_SAID.secret);
	if (opts.holds?.(text)) throw new VoiceError("secret", SPEECH_SAID.secret);
	if (keyOverPlainHttp(s)) throw new VoiceError("plain-http", SPEECH_SAID["plain-http"]);
	const key = voiceKey(s, env);
	if (s.keyFile && !key) throw new VoiceError("no-key", SPEECH_SAID["no-key"]);
	let res: Response;
	try {
		res = await (opts.fetch ?? fetch)(`${s.baseUrl}/audio/speech`, {
			method: "POST",
			headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
			body: JSON.stringify({ model: s.id, input: text }),
			redirect: "error",
			signal: AbortSignal.timeout(opts.timeoutMs ?? SPEECH_TIMEOUT_MS),
		});
	} catch (err) {
		throw new VoiceError((err as Error).name === "TimeoutError" ? "timeout" : "unreachable", SPEECH_SAID[(err as Error).name === "TimeoutError" ? "timeout" : "unreachable"]);
	}
	if (res.status === 401 || res.status === 403) throw new VoiceError("refused", SPEECH_SAID.refused);
	if (res.status !== 200) throw new VoiceError("status", SPEECH_SAID.status);
	try {
		return wavPcm(new Uint8Array(await res.arrayBuffer()));
	} catch (err) {
		if (err instanceof VoiceError) throw err;
		// The body stalled or was cut: the timeout covers reading it too.
		throw new VoiceError((err as Error).name === "TimeoutError" ? "timeout" : "unreachable", SPEECH_SAID[(err as Error).name === "TimeoutError" ? "timeout" : "unreachable"]);
	}
}
