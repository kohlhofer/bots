// Whether a model's key would go over plain http to another computer: the core's model check and the plugins' (through src/plugin-util.ts)
// ask the same question. A module of its own that imports nothing of the core, so a model provider plugin can import it while
// src/providers.ts is still loading it.
import { isIP } from "node:net";

/** This computer: `localhost`, `::1`, or an IP literal in 127.0.0.0/8. A name that merely starts with `127.` is another computer's. */
const loopback = (host: string) => {
	const h = host.replace(/^\[|\]$/g, "");
	return h === "localhost" || (isIP(h) === 4 && h.startsWith("127.")) || (isIP(h) === 6 && h === "::1");
};

export const KEY_OVER_HTTP = "the model's key is sent over plain http to a host that is not this computer";

/** The model's key would travel over plain http to a host that is not this computer: a start only says so, and the Settings page refuses to save it. */
export function keyOverPlainHttp(s: { readonly baseUrl: string; readonly keyFile?: string }): boolean {
	const url = new URL(s.baseUrl);
	return !!s.keyFile && url.protocol === "http:" && !loopback(url.hostname);
}
