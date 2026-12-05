// What the owner pastes into Add MCP server, read into one HTTP server: a bare address, a `claude mcp add --transport http <name> <url>
// [--header "Name: value"]` line (or `claude mcp add-json <name> '<json>'`), or a JSON block in the common shape ({"mcpServers": {name:
// {url | serverUrl | httpUrl, type, headers}}}, VS Code's "servers", Zed's "context_servers", one entry alone, or one server with no name).
// A stdio server, an SSE-only one, several servers at once, more than one header, an address bots does not talk to or one with a placeholder
// in it is refused with one sentence. A header value that is a placeholder (`$VAR`, `${VAR}`, `YOUR_API_KEY`, `<token>`, `xxxx`, `sk-...`) is
// read, and marked, so the page asks for the real key. Pure: nothing here reads a file or the network (src/web.ts POST /api/connections/paste
// does the rest, docs/connections.md).
import { CONN_NAME, parseBase } from "./connections.ts";

export type PastedServer = {
	/** A connection name, made from the pasted one (or the address) to fit CONN_NAME. */
	name: string;
	url: string;
	/** The one header the paste sends, which bots keeps as the server's key. */
	header?: { name: string; value: string };
	description?: string;
};
export type Pasted = { ok: true; server: PastedServer; /** The header's value is a placeholder: what in it gave that away. */ placeholder?: string } | { ok: false; error: string };

const HTTP_TYPES = new Set(["http", "streamable-http", "streamable_http", "streamablehttp", "https"]);
const URL_KEYS = ["url", "serverUrl", "httpUrl", "uri"] as const;
const CONTAINERS = ["mcpServers", "servers", "context_servers", "mcp_servers"] as const;
const STDIO_WORDS = /^(npx|uvx|uv|docker|node|python3?|pipx|bunx|deno|bash|sh)$/;
const STDIO_SAYS = "This is a stdio server, a program that runs on your computer. bots only adds HTTP servers here: use the server's https address, if it has one.";
const SSE_SAYS = "This is an SSE server. bots speaks MCP's streamable HTTP: use the server's streamable HTTP address (often the one ending in /mcp).";

/** Something in a value that marks it as an example to fill in, not a real value; undefined for a value that looks real. */
export function placeholderIn(v: string): string | undefined {
	const tests: RegExp[] = [
		/\$\{[^}]*\}/, // ${VAR}, ${input:token}, ${env:KEY}
		/\$[A-Za-z_][A-Za-z0-9_]*/, // $VAR
		/%[A-Za-z_][A-Za-z0-9_]*%/, // %VAR%
		/\{\{[^}]*\}\}/, // {{token}}
		/<[^<>\s][^<>]{0,60}>/, // <token>, <your api key>
		/\[(?:your|api|token|key)[^\]]{0,40}\]/i, // [YOUR_KEY]
		/\byour[-_ ]?[a-z0-9_-]*(?:key|token|secret|pat|password|id)\b/i, // YOUR_API_KEY, your-token
		/\b(?:replace|change|insert|enter|put)[-_ ]?(?:me|your|here|with)\b/i, // REPLACE_ME, CHANGE_ME, insert-your-...
		/\b(?:api[-_ ]?key|token|secret|key)[-_ ]?here\b/i, // TOKEN_HERE
		/x{5,}/i, // xxxxx
		/\*{3,}/, // ****
		/\.\.\.|…/, // sk-...  a cut-off example
	];
	for (const t of tests) {
		const m = t.exec(v);
		if (m) return m[0];
	}
	// The whole value one name in capitals, such as GITHUB_TOKEN or API_KEY, or one bare word such as token.
	if (/^[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PAT|PASSWORD)[A-Z0-9_]*$/.test(v)) return v;
	if (/^(?:token|key|api[-_]?key|secret|password|access[-_]?token|bearer)$/i.test(v)) return v;
	return undefined;
}

/** A connection name from a pasted one: lowercase, the other characters as -, at most 32; empty when nothing is left. */
export function nameFrom(raw: string): string {
	return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-_]+/, "").slice(0, 32).replace(/[-_]+$/, "");
}

/** A name for a server pasted with none: the address's host less its top-level domain and the words every server has (mcp.github.com is github). */
export function nameFromUrl(url: string): string {
	let host = "";
	try {
		host = new URL(url).hostname;
	} catch {
		return "mcp";
	}
	if (/^[\d.]+$|^\[|^localhost$/.test(host)) return "local";
	const parts = host.split(".").slice(0, -1).filter((p) => !["mcp", "api", "www", "co", "server"].includes(p));
	return nameFrom(parts.reverse().join("-")) || "mcp";
}

/** Shell words, as a POSIX shell splits them: quotes, backslash escapes and line continuations (\, ` and ^ at a line's end). */
export function shellWords(text: string): string[] {
	const s = text.replace(/[\\`^]\r?\n/g, " ");
	const out: string[] = [];
	let cur = "";
	let has = false;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === "'") {
			const end = s.indexOf("'", i + 1);
			if (end < 0) throw new Error("a quote is not closed");
			cur += s.slice(i + 1, end);
			i = end;
			has = true;
		} else if (c === '"') {
			let j = i + 1;
			for (; j < s.length && s[j] !== '"'; j++) {
				if (s[j] === "\\" && /["\\$`]/.test(s[j + 1] ?? "")) j++;
				cur += s[j];
			}
			if (j >= s.length) throw new Error("a quote is not closed");
			i = j;
			has = true;
		} else if (c === "\\" && i + 1 < s.length) {
			cur += s[++i];
			has = true;
		} else if (/\s/.test(c)) {
			if (has) out.push(cur);
			cur = "";
			has = false;
		} else {
			cur += c;
			has = true;
		}
	}
	if (has) out.push(cur);
	return out;
}

/** JSON as people paste it: comments (outside strings) and trailing commas dropped. */
function looseJson(text: string): unknown {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			for (; j < text.length && text[j] !== '"'; j++) if (text[j] === "\\") j++;
			out += text.slice(i, j + 1);
			i = j;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 1;
		} else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (error: string): Pasted => ({ ok: false, error });

/** One pasted "Name: value" header (as --header and curl take it). */
function headerLine(h: string): [string, string] | string {
	const i = h.indexOf(":");
	if (i <= 0) return `The header "${h.slice(0, 40)}" is not Name: value.`;
	return [h.slice(0, i).trim(), h.slice(i + 1).trim()];
}

/** The server, checked: its address, its one header, and whether that header's value is a placeholder. */
function server(name: string, url: unknown, headers: [string, string][], description?: unknown): Pasted {
	if (typeof url !== "string" || !url.trim()) return fail("There is no server address in this. Paste the server's https address, a claude mcp add line or its JSON.");
	const u = url.trim();
	const ph = placeholderIn(u.replace(/^https?:\/\//, ""));
	if (ph) return fail(`The address holds a placeholder (${ph}): put in the real value and paste it again.`);
	let href: string;
	try {
		href = parseBase(u, "The address", { query: true }).href;
	} catch (err) {
		const m = (err as Error).message;
		return fail(/must be https/.test(m) ? `bots adds only https servers (http only on this computer: localhost or 127.0.0.1), and ${u.slice(0, 80)} is not one.` : `${m}.`);
	}
	if (headers.length > 1) return fail(`bots sends one header to a server added here, the one with its key, and this has ${headers.length} (${headers.map(([n]) => n).join(", ")}). Add a server that needs more to ~/.pi/agent/mcp.json by hand.`);
	for (const [n, v] of headers) {
		if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(n)) return fail(`"${n.slice(0, 40)}" is not a header name.`);
		if (!v) return fail(`The header ${n} has no value.`);
		if (/[\0-\x1f\x7f]/.test(v)) return fail(`The header ${n} has a control character in its value.`);
	}
	const fitted = nameFrom(name) || nameFromUrl(href);
	if (!CONN_NAME.test(fitted)) return fail("The server's name could not be made into one bots takes (lowercase letters, digits, - and _).");
	const desc = typeof description === "string" && description.trim() ? description.trim().slice(0, 200) : undefined;
	const header = headers[0] ? { name: headers[0][0], value: headers[0][1] } : undefined;
	const placeholder = header ? placeholderIn(credentialOf(header).secret) : undefined;
	return { ok: true, server: { name: fitted, url: href, ...(header ? { header } : {}), ...(desc ? { description: desc } : {}) }, ...(placeholder ? { placeholder } : {}) };
}

/** One server entry of a JSON block. */
function entry(name: string, v: unknown): Pasted {
	if (!isObj(v)) return fail(`The server ${name || "pasted"} is not a JSON object.`);
	const type = typeof v.type === "string" ? v.type.toLowerCase() : typeof v.transport === "string" ? v.transport.toLowerCase() : undefined;
	if (v.command !== undefined || v.args !== undefined || type === "stdio") {
		const args = Array.isArray(v.args) ? v.args.filter((a): a is string => typeof a === "string") : [];
		const remote = args.includes("mcp-remote") ? args.find((a) => /^https?:\/\//.test(a)) : undefined;
		return fail(remote ? `This runs mcp-remote, a local bridge to ${remote.slice(0, 120)}. bots talks to HTTP servers itself: paste that address instead.` : STDIO_SAYS);
	}
	if (type === "sse") return fail(SSE_SAYS);
	if (type !== undefined && !HTTP_TYPES.has(type)) return fail(`The server's type is ${String(v.type ?? v.transport).slice(0, 30)}; bots adds only HTTP servers here.`);
	const key = URL_KEYS.find((k) => v[k] !== undefined);
	const headers = v.headers ?? {};
	if (!isObj(headers)) return fail("The headers are not a JSON object of names and values.");
	const pairs: [string, string][] = [];
	for (const [n, h] of Object.entries(headers)) {
		if (typeof h !== "string") return fail(`The header ${n.slice(0, 40)} is not text.`);
		pairs.push([n, h.trim()]);
	}
	return server(name, key ? v[key] : undefined, pairs, v.description);
}

function fromJson(root: unknown): Pasted {
	if (!isObj(root)) return fail("The JSON is not an object with a server in it.");
	let map: Record<string, unknown> | undefined;
	for (const k of CONTAINERS) if (isObj(root[k])) map = root[k] as Record<string, unknown>;
	// One server with no name: its address, command or type at the top.
	if (!map && (URL_KEYS.some((k) => k in root) || "command" in root || "type" in root || "transport" in root)) return entry("", root);
	// A name and its server, without the mcpServers around it.
	map ??= Object.values(root).every(isObj) ? root : undefined;
	if (!map) return fail("There is no server in this JSON: bots reads {\"mcpServers\": {\"name\": {\"url\": ...}}}.");
	const names = Object.keys(map);
	if (!names.length) return fail("The JSON lists no server.");
	if (names.length > 1) return fail(`This holds ${names.length} servers (${names.slice(0, 5).join(", ")}${names.length > 5 ? ", ..." : ""}). Paste one at a time.`);
	return entry(names[0], map[names[0]]);
}

/** `claude mcp add ...` and `claude mcp add-json ...`, from the words after `mcp`. */
function fromCommand(words: string[]): Pasted {
	const json = words[1] === "add-json";
	const rest = words.slice(2);
	const positional: string[] = [];
	const headers: string[] = [];
	let transport: string | undefined;
	let stdio = false;
	const takes = new Set(["--transport", "-t", "--scope", "-s", "--header", "-H", "--env", "-e", "--callback-port", "--client-id"]);
	for (let i = 0; i < rest.length; i++) {
		const w = rest[i];
		if (w === "--") {
			stdio = true;
			break;
		}
		// An option may come before or after the name and address: claude takes them anywhere. One it does not know is passed over.
		if (w.startsWith("-") && w.length > 1) {
			const eq = w.indexOf("=");
			const flag = eq > 0 ? w.slice(0, eq) : w;
			const value = eq > 0 ? w.slice(eq + 1) : takes.has(flag) ? rest[++i] : undefined;
			if (takes.has(flag) && value === undefined) return fail(`${flag} has no value.`);
			if (flag === "--transport" || flag === "-t") transport = value!.toLowerCase();
			if (flag === "--header" || flag === "-H") headers.push(value!);
			continue;
		}
		positional.push(w);
	}
	if (json) {
		if (positional.length < 2) return fail("claude mcp add-json needs a name and the server's JSON.");
		let v: unknown;
		try {
			v = looseJson(positional[1]);
		} catch {
			return fail("The JSON after the name does not read as JSON.");
		}
		return entry(positional[0], v);
	}
	if (stdio || transport === "stdio") return fail(STDIO_SAYS);
	if (transport === "sse") return fail(SSE_SAYS);
	if (positional.length < 2) return fail("claude mcp add needs a name and the server's address.");
	const [name, target] = positional;
	if (!/^https?:\/\//i.test(target)) return fail(STDIO_WORDS.test(target) || !transport ? STDIO_SAYS : `${target.slice(0, 80)} is not an address.`);
	if (transport && transport !== "http") return fail(`The transport is ${transport.slice(0, 20)}; bots adds only HTTP servers here.`);
	const pairs: [string, string][] = [];
	for (const h of headers) {
		const p = headerLine(h);
		if (typeof p === "string") return fail(p);
		pairs.push(p);
	}
	return server(name, target, pairs);
}

/** Reads what was pasted. Never throws. */
export function parsePaste(text: string): Pasted {
	const t = text.trim().replace(/^\$\s+/, "");
	if (!t) return fail("Paste the server's address, a claude mcp add line or its JSON.");
	if (t.length > 32 * 1024) return fail("That is too long to be one server's setup.");
	if (/^https?:\/\/\S+$/i.test(t)) return server("", t, []);
	if (t.startsWith("{") || t.startsWith('"')) {
		let v: unknown;
		try {
			v = looseJson(t.startsWith('"') ? `{${t.replace(/,\s*$/, "")}}` : t);
		} catch {
			return fail("This does not read as JSON. Paste the whole block, from its first { to its last }.");
		}
		return fromJson(v);
	}
	let words: string[];
	try {
		words = shellWords(t);
	} catch (err) {
		return fail(`This does not read as a command: ${(err as Error).message}.`);
	}
	const at = words.findIndex((w, i) => w === "mcp" && (words[i + 1] === "add" || words[i + 1] === "add-json"));
	if (at >= 0) return fromCommand(words.slice(at));
	if (words.length && STDIO_WORDS.test(words[0])) return fail(STDIO_SAYS);
	return fail("bots reads a server's https address, a claude mcp add line or a JSON block with mcpServers in it, and this is none of them.");
}

/**
 * The sign-in a pasted header is, and the key the store keeps: `Authorization: Bearer <key>` is a bearer token, any other scheme a header with
 * that prefix (`Token `), and another header (`X-Api-Key`) the whole value under its own name.
 */
export function credentialOf(h: { name: string; value: string }): { auth: Record<string, string>; secret: string } {
	const m = /^([A-Za-z][A-Za-z0-9_-]*)\s+(\S.*)$/.exec(h.value);
	if (h.name.toLowerCase() === "authorization" && m) {
		if (m[1].toLowerCase() === "bearer") return { auth: { kind: "bearer" }, secret: m[2].trim() };
		return { auth: { kind: "header", name: h.name, prefix: `${m[1]} ` }, secret: m[2].trim() };
	}
	return { auth: { kind: "header", name: h.name }, secret: h.value };
}

/** The connections.json definition for a pasted server: an mcp app with no sign-in, or with the pasted header as its key. */
export function pasteDefinition(s: PastedServer, description?: string): Record<string, unknown> {
	const desc = (description ?? s.description ?? "").trim();
	return { type: "mcp", url: s.url, ...(desc ? { description: desc } : {}), auth: s.header ? credentialOf(s.header).auth : { kind: "none" } };
}

/** The header the server is sent, from a pasted one and the key (the pasted value or one typed again). */
export function headerWith(h: { name: string; value: string }, secret: string): Record<string, string> {
	const c = credentialOf(h);
	return { [h.name]: c.auth.kind === "bearer" ? `Bearer ${secret}` : `${c.auth.prefix ?? ""}${secret}` };
}
