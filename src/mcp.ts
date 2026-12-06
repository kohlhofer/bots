// MCP servers (n8n first), over streamable HTTP with the official SDK. Servers come from the owner's pi config,
// ~/.pi/agent/mcp.json ({mcpServers: {name: {url, headers, description}}}), or bots.yaml's mcp_config. A persona opts in
// with `bots.mcp: [n8n]` (every tool of the server) or `n8n/<tool>` entries (only those). Each server's tools become pi
// tools named `<server>_<tool>` in one `mcp` extension, reinstalled in the registry whenever a server connects or drops.
// A server that is down has no tools; the persona still runs and its prompt says which servers are unavailable. Header
// values are never logged or returned; a value starting with `!` is a shell command whose output is the value, as in
// pi's own config.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { defineExtension, type Extension, type JsonObject, type ToolRegistration } from "@earendil-works/pi-durable";
import { parseBase } from "./connections.ts";

export const DEFAULT_MCP_CONFIG = path.join(os.homedir(), ".pi", "agent", "mcp.json");
export const SERVER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
/** A `bots.mcp` entry: a server, or one of its tools as `server/tool`, where the tool may hold `*` as a glob (`n8n/search_*`). */
export const ENTRY = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,31})(?:\/([A-Za-z0-9*][A-Za-z0-9_.*-]{0,127}))?$/;
/** Past this many tools a persona gets mcp_search and mcp_call instead of each tool: their schemas would crowd its context. */
export const MCP_DEFER_OVER = 20;
export const MCP_SEARCH = "mcp_search";
export const MCP_CALL = "mcp_call";
const MAX_RESULT = 16 * 1024;
const CONNECT_MS = 15_000;
const CALL_MS = 120_000;
/** A server that failed is tried again at most this often. */
const RETRY_MS = 60_000;

/**
 * `refused` says why the server's address is not one bots talks to (http to another computer, say): the server stays listed, so a persona
 * naming it still loads, and it is down with that reason.
 */
export type McpServer = { url: string; headers: Record<string, string>; description?: string; refused?: string };
export type McpConfig = { file: string; servers: Map<string, McpServer>; error?: string; skipped: string[] };

/** The servers in `file`; `error` when it cannot be read, so names cannot be checked against it. */
export function readMcpConfig(file: string): McpConfig {
	const out: McpConfig = { file, servers: new Map(), skipped: [] };
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (err) {
		out.error = (err as NodeJS.ErrnoException).code === "ENOENT" ? `${file} does not exist` : `${file} is unreadable: ${(err as Error).message}`;
		return out;
	}
	const servers = (raw as { mcpServers?: unknown })?.mcpServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
		out.error = `${file} has no mcpServers mapping`;
		return out;
	}
	for (const [name, v] of Object.entries(servers as Record<string, unknown>)) {
		const s = v as Record<string, unknown>;
		const headers = s?.headers ?? {};
		const ok =
			SERVER.test(name) &&
			typeof s?.url === "string" &&
			/^https?:\/\//.test(s.url) &&
			typeof headers === "object" &&
			!Array.isArray(headers) &&
			Object.values(headers as object).every((h) => typeof h === "string");
		if (!ok) {
			// Only servers this runtime can reach over HTTP: a stdio server (command, args) is skipped.
			out.skipped.push(name);
			continue;
		}
		// The rule connections use: https, or http only to this computer, no user name or password in it. A server that breaks it is kept
		// and refused, not dropped, so a file that loaded before this rule still starts and the personas naming it still load.
		let refused: string | undefined;
		try {
			parseBase(s.url, "its url", { query: true });
		} catch (err) {
			refused = `${(err as Error).message}; it is not connected`;
		}
		out.servers.set(name, { url: s.url as string, headers: headers as Record<string, string>, description: typeof s.description === "string" ? s.description : undefined, ...(refused ? { refused } : {}) });
	}
	return out;
}

/** The server names a persona.md may use, or undefined when the config is unreadable and nothing can be checked. */
export const serverNames = (c: McpConfig): ReadonlySet<string> | undefined => (c.error ? undefined : new Set(c.servers.keys()));

/** Whether a glob's `*` could match any part of `name`. Plain string search: a pattern from persona.md never becomes a RegExp. */
export function globMatch(pattern: string, name: string): boolean {
	const [head, ...rest] = pattern.split("*");
	if (!rest.length) return pattern === name;
	const tail = rest.pop()!;
	if (!name.startsWith(head) || name.length < head.length + tail.length) return false;
	let at = head.length;
	for (const piece of rest) {
		const found = name.indexOf(piece, at);
		if (found < 0 || found + piece.length > name.length - tail.length) return false;
		at = found + piece.length;
	}
	return name.endsWith(tail);
}

/** Whether these `bots.mcp` entries give `server`'s tool: a persona's grant, whatever form it was written in. */
export function entriesGive(entries: readonly string[], server: string, tool: string): boolean {
	return entries.some((e) => {
		const m = ENTRY.exec(e);
		return m?.[1] === server && (m[2] === undefined || globMatch(m[2], tool));
	});
}

/** The most tools entries can give without asking a server, or undefined when a whole-server or glob entry leaves it open. */
export function entriesBound(entries: readonly string[]): number | undefined {
	return entries.some((e) => !e.includes("/") || e.includes("*")) ? undefined : new Set(entries).size;
}

/** The servers named by `bots.mcp` entries. */
export const serversOf = (entries: readonly string[]): string[] => [...new Set(entries.map((e) => e.split("/")[0]))];

/** A tool's name for the model: `<server>_<tool>` in the charset OpenAI-style APIs take, at most 64 characters. */
export function toolName(server: string, tool: string): string {
	return `${server}_${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

/** A header value: as written, or for `!command` what /bin/sh prints for it. */
function headerValue(v: string): Promise<string> {
	if (!v.startsWith("!")) return Promise.resolve(v);
	return new Promise((resolve, reject) => {
		execFile("/bin/sh", ["-c", v.slice(1)], { timeout: 10_000, env: { HOME: os.homedir(), PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" } }, (err, stdout) => {
			// The command's own output may hold the secret: never pass it on in an error.
			if (err) reject(new Error("a header command failed"));
			else resolve(String(stdout).trim());
		});
	});
}

type Content = { type: string; text?: string; mimeType?: string };
/** A call result as text for the model: text items joined, other items named, capped at 16 KB; `cut` says how much went. */
export function renderResult(r: { content?: unknown; structuredContent?: unknown }): { text: string; cut?: { total: number; kept: number } } {
	const items = Array.isArray(r.content) ? (r.content as Content[]) : [];
	const parts: string[] = [];
	for (const c of items) {
		if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
		else parts.push(`[${c.type}${c.mimeType ? ` ${c.mimeType}` : ""} not shown]`);
	}
	let out = parts.join("\n");
	if (!out.trim() && r.structuredContent !== undefined) out = JSON.stringify(r.structuredContent, null, 1);
	if (!out.trim()) out = "(no content)";
	const total = Buffer.byteLength(out);
	if (total <= MAX_RESULT) return { text: out };
	const kept = Buffer.from(out).subarray(0, MAX_RESULT).toString("utf8").replace(/�$/, "");
	return { text: `${kept}\n[cut at ${MAX_RESULT} bytes of ${total}; ask for less, e.g. with a filter or a limit]`, cut: { total, kept: MAX_RESULT } };
}

export const resultText = (r: { content?: unknown; structuredContent?: unknown }): string => renderResult(r).text;

type Conn = {
	state: "up" | "down" | "connecting";
	client?: Client;
	tools: ToolRegistration[];
	/** By the model's tool name: the server's own tool name. */
	names: Map<string, string>;
	error?: string;
	retryAt: number;
	connecting?: Promise<void>;
};

/** Makes the client for one server; tests replace it. */
export type Connector = (name: string, server: McpServer) => Promise<Client>;

/**
 * The fetch a plain mcp.json server's transport uses: it never follows a redirect, so the headers (a `!command`'s token among them) go
 * only to the address in the file. fetch drops only Authorization on a cross-origin redirect, never a custom header.
 */
export function noRedirectFetch(name: string): typeof fetch {
	return async (input, init) => {
		const res = await fetch(input, { ...init, redirect: "manual" });
		if (res.status < 300 || res.status >= 400) return res;
		await res.body?.cancel().catch(() => {});
		let to = "another address";
		try {
			const loc = res.headers.get("location");
			if (loc) to = new URL(loc, typeof input === "string" || input instanceof URL ? String(input) : input.url).origin;
		} catch {
			// A Location that is not a URL is named as another address.
		}
		throw new Error(`${name} answered with a redirect (HTTP ${res.status}) to ${to}, not followed: its headers stay on the address in mcp.json`);
	};
}

export const httpConnector: Connector = async (name, server) => {
	// A refused address is never asked, and its header commands never run.
	if (server.refused) throw new Error(server.refused);
	const headers: Record<string, string> = {};
	for (const [k, v] of Object.entries(server.headers)) headers[k] = await headerValue(v);
	const client = new Client({ name: "bots", version: "1.0.0" });
	await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers }, fetch: noRedirectFetch(name) }), { timeout: CONNECT_MS });
	return client;
};

/**
 * What the runtime adds for the servers that are connections (src/connections.ts): `redact` is applied to every result and
 * error text at the source, in the model's tool path and in the calls the runtime makes itself (cards, workflow details), so
 * no later hook that returns early can miss it; `after` sees each finished call, for the audit and for marking a run tainted.
 */
export type McpHooks = {
	redact?(server: string, text: string): string;
	/** The id persona-facing text tells a persona to go to when a server is down. */
	ownerId?: string;
	after?(info: { server: string; tool: string; ok: boolean; ms: number; error?: string; ctx?: DirectContext }, api?: unknown, context?: unknown): Promise<void>;
};
/** Who a call the runtime makes itself is for. */
export type DirectContext = { persona: string; run?: string; card?: string; via: "card" | "mcp" | "ui" };

export class Mcp {
	readonly config: McpConfig;
	private conns = new Map<string, Conn>();
	private log: (line: string) => void;
	private changed: () => void;
	private connector: Connector;
	private hooks: McpHooks;
	private closed = false;
	constructor(config: McpConfig, log: (line: string) => void, changed: () => void = () => {}, connector: Connector = httpConnector, hooks: McpHooks = {}) {
		this.config = config;
		this.log = log;
		this.changed = changed;
		this.connector = connector;
		this.hooks = hooks;
	}

	private redact(server: string, text: string): string {
		return this.hooks.redact ? this.hooks.redact(server, text) : text;
	}

	/** A result with its text redacted before it is rendered or cut, so a cap cannot leave the front of a secret behind. */
	private scrub<T extends { content?: unknown; structuredContent?: unknown }>(server: string, r: T): T {
		if (!this.hooks.redact) return r;
		const content = Array.isArray(r.content) ? (r.content as Content[]).map((c) => (c.type === "text" && typeof c.text === "string" ? { ...c, text: this.redact(server, c.text) } : c)) : r.content;
		let structuredContent = r.structuredContent;
		if (structuredContent !== undefined)
			try {
				structuredContent = JSON.parse(this.redact(server, JSON.stringify(structuredContent)));
			} catch {
				structuredContent = undefined;
			}
		return { ...r, content, structuredContent };
	}

	/** Connects the servers that are not up, unless one failed less than a minute ago. Never throws. */
	async ensure(servers: readonly string[], now = Date.now()): Promise<void> {
		await Promise.all(
			servers.map((name) => {
				if (this.closed || !this.config.servers.has(name)) return;
				const c = this.conns.get(name);
				if (c?.state === "up") return;
				if (c?.connecting) return c.connecting;
				if (c && c.retryAt > now) return;
				return this.connect(name);
			}),
		);
	}

	private connect(name: string): Promise<void> {
		const prev = this.conns.get(name);
		const conn: Conn = { state: "connecting", tools: [], names: new Map(), retryAt: 0, error: prev?.error };
		this.conns.set(name, conn);
		conn.connecting = (async () => {
			const server = this.config.servers.get(name)!;
			let client: Client | undefined;
			try {
				if (server.refused) throw new Error(server.refused);
				let timer: NodeJS.Timeout | undefined;
				const connecting = this.connector(name, server);
				let late = false;
				// A client that connects after the race is lost (its header commands and connect can outlast CONNECT_MS) is closed when it lands.
				connecting.then(
					(c) => void (late && c.close().catch(() => {})),
					() => {},
				);
				client = await Promise.race([
					connecting,
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => ((late = true), reject(new Error(`no answer in ${CONNECT_MS / 1000} s`))), CONNECT_MS);
					}),
				]).finally(() => clearTimeout(timer));
				const listed: { name: string; description?: string; inputSchema: object }[] = [];
				let cursor: string | undefined;
				do {
					const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_MS });
					listed.push(...(page.tools as typeof listed));
					cursor = page.nextCursor;
				} while (cursor && listed.length < 1000);
				if (this.closed) throw new Error("closing");
				if (this.conns.get(name) !== conn) throw new Error("removed");
				conn.client = client;
				for (const t of listed) {
					let n = toolName(name, t.name);
					// The two fixed names belong to the deferred tools; a server called mcp must not be able to take them.
					for (let i = 2; conn.names.has(n) || n === MCP_SEARCH || n === MCP_CALL; i++) n = `${toolName(name, t.name).slice(0, 60)}_${i}`;
					conn.names.set(n, t.name);
					conn.tools.push(this.register(name, t.name, n, t.description ?? "", t.inputSchema));
				}
				conn.state = "up";
				conn.error = undefined;
				this.log(`EVENT mcp ${name} up, ${conn.tools.length} tools`);
			} catch (err) {
				await client?.close().catch(() => {});
				conn.state = "down";
				conn.tools = [];
				conn.names = new Map();
				conn.retryAt = Date.now() + RETRY_MS;
				const why = (err as Error).message.slice(0, 300);
				if (this.conns.get(name) !== conn) return;
				// One WARN per outage: again only when the reason changes.
				if (conn.error !== why) this.log(`WARN mcp ${name} unavailable: ${why}`);
				conn.error = why;
			} finally {
				conn.connecting = undefined;
				if (!this.closed) this.changed();
			}
		})();
		return conn.connecting;
	}

	/** The server and its own tool name behind a model's tool name, for the servers that are up. */
	origin(name: string): { server: string; tool: string } | undefined {
		for (const [server, conn] of this.conns) {
			const tool = conn.names.get(name);
			if (tool !== undefined) return { server, tool };
		}
		return undefined;
	}

	/** A call the runtime makes itself, outside any model turn: an approved card's, or a workflow's details for its card. */
	async callDirect(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal, ctx?: DirectContext): Promise<{ text: string; isError: boolean; structured?: unknown; unknown?: boolean }> {
		const t0 = Date.now();
		const done = async (r: { text: string; isError: boolean; structured?: unknown; unknown?: boolean }) => {
			const out = { ...r, text: this.redact(server, r.text) };
			await this.hooks.after?.({ server, tool, ok: !out.isError, ms: Date.now() - t0, ...(out.isError ? { error: out.text.slice(0, 200) } : {}), ...(ctx ? { ctx } : {}) });
			return out;
		};
		const conn = this.conns.get(server);
		if (conn?.state !== "up" || !conn.client) return done({ text: `${server} is not connected now; ${tool} did not run.`, isError: true });
		try {
			const r = this.scrub(server, (await conn.client.callTool({ name: tool, arguments: args }, undefined, { signal, timeout: CALL_MS })) as { content?: unknown; structuredContent?: unknown; isError?: unknown });
			return done({ text: resultText(r), isError: r.isError === true, structured: r.structuredContent });
		} catch (err) {
			if (!(err instanceof McpError) && !signal?.aborted) this.drop(server, conn, err as Error);
			// A timeout or a lost connection says nothing of whether the call ran; anything else the server refused.
			const unknown = !(err instanceof McpError) || err.code === ErrorCode.RequestTimeout || err.code === ErrorCode.ConnectionClosed;
			return done({ text: `${server} ${tool} ${unknown ? "did not report back" : "failed"}: ${(err as Error).message.slice(0, 500)}`, isError: true, ...(unknown ? { unknown } : {}) });
		}
	}

	/** One MCP tool as a pi tool: the server's description and JSON Schema; unsafe to replay, its effects unknown. */
	private register(server: string, tool: string, name: string, description: string, inputSchema: object): ToolRegistration {
		const desc = `${description.trim() || tool} (MCP server ${server}, tool ${tool})`;
		return {
			name,
			description: desc.length > 4000 ? `${desc.slice(0, 4000)}…` : desc,
			parameters: inputSchema && typeof inputSchema === "object" ? inputSchema : { type: "object", properties: {} },
			replay: "unsafe",
			execute: async (args, api, context) => {
				const t0 = Date.now();
				const out = async (text: string, isError: boolean, extra: object = {}) => {
					const shown = this.redact(server, text);
					await this.hooks.after?.({ server, tool, ok: !isError, ms: Date.now() - t0, ...(isError ? { error: shown.slice(0, 200) } : {}) }, api, context);
					return { output: [{ type: "text", text: shown }], isError, ...extra };
				};
				const conn = this.conns.get(server);
				if (conn?.state !== "up" || !conn.client) return out(`${server} is not connected now; tell ${this.hooks.ownerId ?? "the owner"} if this needs it.`, true);
				try {
					const r = this.scrub(server, (await conn.client.callTool({ name: tool, arguments: args as Record<string, unknown> }, undefined, { signal: context.abortSignal, timeout: CALL_MS })) as { content?: unknown; structuredContent?: unknown; isError?: unknown });
					const { text, cut } = renderResult(r as { content?: unknown; structuredContent?: unknown });
					return out(text, r.isError === true, cut ? { details: { bots_cut: { ...cut, why: "size" } } } : {});
				} catch (err) {
					if (!(err instanceof McpError) && !context.abortSignal?.aborted) this.drop(server, conn, err as Error);
					return out(`${server} ${tool} failed: ${(err as Error).message.slice(0, 500)}`, true);
				}
			},
		} as ToolRegistration;
	}

	/** Adds a server while running (an MCP connection created on the Apps page). The name must be free. */
	add(name: string, server: McpServer): void {
		if (this.config.servers.has(name)) throw new Error(`mcp server ${name} already exists`);
		this.config.servers.set(name, server);
		this.changed();
	}

	/** Removes a server while running: its client is closed and forgotten, its tools go, and a connect still under way is dropped when it ends. */
	remove(name: string): void {
		this.config.servers.delete(name);
		const conn = this.conns.get(name);
		this.conns.delete(name);
		void conn?.client?.close().catch(() => {});
		this.changed();
	}

	/**
	 * A connection that broke: its tools go, and it reconnects at once in the background. `conn` is the one the failing call
	 * used; a reconnect puts a new Conn in the map, so a late failure from a replaced connection finds it gone and does nothing.
	 */
	private drop(server: string, conn: Conn, err: Error): void {
		if (this.conns.get(server) !== conn || conn.state !== "up") return;
		this.log(`WARN mcp ${server} dropped: ${err.message.slice(0, 300)}`);
		void conn.client?.close().catch(() => {});
		conn.state = "down";
		conn.retryAt = 0;
		conn.tools = [];
		conn.names = new Map();
		this.changed();
		void this.ensure([server]);
	}

	/** The `mcp` extension: every tool of every server that is up. */
	extension(): Extension {
		return defineExtension({ name: "mcp", tools: [...this.conns.values()].flatMap((c) => c.tools) });
	}

	/** The model's names of the tools these entries give, among the servers that are up. */
	toolNames(entries: readonly string[]): string[] {
		const out: string[] = [];
		for (const e of entries) {
			const m = ENTRY.exec(e);
			const conn = m && this.conns.get(m[1]);
			if (!m || conn?.state !== "up") continue;
			for (const [n, t] of conn.names) if (!m[2] || globMatch(m[2], t)) out.push(n);
		}
		return [...new Set(out)];
	}

	/**
	 * Whether these entries put a persona in deferred mode, as of now. Exact entries answer without any server: at most
	 * that many tools, and it can never flip. A whole-server or glob entry depends on what the servers list, so a server
	 * that is down counts as deferred: the fixed pair is the one tool list that does not depend on what is up.
	 */
	deferred(entries: readonly string[]): boolean {
		const bound = entriesBound(entries);
		if (bound !== undefined) return bound > MCP_DEFER_OVER;
		if (serversOf(entries).some((s) => this.conns.get(s)?.state !== "up")) return true;
		return this.toolNames(entries).length > MCP_DEFER_OVER;
	}

	/** The tools these entries give, among the servers that are up: what mcp_search searches. */
	given(entries: readonly string[]): { name: string; description: string; schema: object }[] {
		const out = new Map<string, { name: string; description: string; schema: object }>();
		for (const server of serversOf(entries)) {
			const conn = this.conns.get(server);
			if (conn?.state !== "up") continue;
			for (const [model, own] of conn.names) {
				if (!entriesGive(entries, server, own)) continue;
				const reg = conn.tools.find((t) => t.name === model)!;
				out.set(`${server}/${own}`, { name: `${server}/${own}`, description: reg.description ?? "", schema: reg.parameters as object });
			}
		}
		return [...out.values()];
	}

	/**
	 * What an mcp_call really asks for, or why it is refused. The one reading of its arguments, for the gate and for the
	 * run alike: exact names, the tool's own schema applied as the harness applies it to a direct call, so a card shows
	 * and hashes the arguments that would run. Anything outside the persona's entries reads the same whether or not it exists.
	 */
	unwrap(entries: readonly string[], raw: { tool?: unknown; arguments?: unknown }): { server: string; tool: string; args: JsonObject; reg: ToolRegistration } | { refused: string } {
		const named = typeof raw.tool === "string" ? raw.tool : "";
		const notYours = { refused: `${named || "that"} is not one of your MCP tools; mcp_search finds the ones you have (server/tool).` };
		const at = named.indexOf("/");
		if (at <= 0) return notYours;
		const server = named.slice(0, at);
		const tool = named.slice(at + 1);
		if (!entriesGive(entries, server, tool)) return notYours;
		const conn = this.conns.get(server);
		if (conn?.state !== "up") return { refused: `${server} is not connected now; ${tool} did not run.` };
		const reg = [...conn.names].filter(([, own]) => own === tool).map(([model]) => conn.tools.find((t) => t.name === model)).find(Boolean);
		if (!reg) return notYours;
		const given = raw.arguments ?? {};
		if (typeof given !== "object" || Array.isArray(given)) return { refused: `arguments for ${named} must be an object.` };
		try {
			return { server, tool, args: validateToolArguments(reg as never, { type: "toolCall", id: "", name: named, arguments: given as JsonObject }) as JsonObject, reg };
		} catch (err) {
			return { refused: (err as Error).message.slice(0, 2000) };
		}
	}

	/** The server's own names of its tools, while it is up; undefined when it is down, so they cannot be spelled out. */
	toolsOf(server: string): string[] | undefined {
		const conn = this.conns.get(server);
		return conn?.state === "up" ? [...conn.names.values()] : undefined;
	}

	tool(name: string): ToolRegistration | undefined {
		for (const c of this.conns.values()) {
			const t = c.tools.find((x) => x.name === name);
			if (t) return t;
		}
		return undefined;
	}

	/** For the prompt: each server these entries name, with its description, or why it is unavailable. */
	describe(entries: readonly string[]): { up: { name: string; description?: string }[]; down: { name: string; why: string; description?: string }[]; all: { name: string; description?: string }[] } {
		const up: { name: string; description?: string }[] = [];
		const down: { name: string; why: string; description?: string }[] = [];
		// In the entries' own order whatever is up, so a prompt built from it does not change with an outage.
		const all = serversOf(entries).map((name) => {
			const description = this.config.servers.get(name)?.description;
			return { name, ...(description ? { description } : {}) };
		});
		for (const name of serversOf(entries)) {
			const server = this.config.servers.get(name);
			const conn = this.conns.get(name);
			if (!server) down.push({ name, why: this.config.error ?? `not in ${this.config.file}` });
			else if (conn?.state === "up") up.push({ name, description: server.description });
			else down.push({ name, why: conn?.error ?? "not connected yet", ...(server.description ? { description: server.description } : {}) });
		}
		return { up, down, all };
	}

	/** Every configured server, connected first so its tools are listed: for the admin's catalogue of options. */
	async catalog(now = Date.now()): Promise<{ name: string; description?: string; up: boolean; why?: string; tools: { name: string; description: string }[] }[]> {
		await this.ensure([...this.config.servers.keys()], now);
		return [...this.config.servers].map(([name, server]) => {
			const conn = this.conns.get(name);
			const up = conn?.state === "up";
			const tools = up ? [...conn.names].map(([model, own]) => ({ name: own, description: conn.tools.find((t) => t.name === model)?.description ?? "" })) : [];
			return { name, description: server.description, up, why: up ? undefined : (conn?.error ?? "not connected"), tools };
		});
	}

	async close(): Promise<void> {
		this.closed = true;
		await Promise.all([...this.conns.values()].map((c) => c.client?.close().catch(() => {})));
	}
}
