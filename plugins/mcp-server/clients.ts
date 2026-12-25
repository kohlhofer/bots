// The agents the owner let in: each has a name the bots see ("Claude Code") and a token of its own, made on the Agents tab of Settings and shown once.
// Only a hash of the token is kept (runs/mcp-server/clients.json), so the file gives no one a way in, and revoking one deletes its line.
// A token is never the page's bearer token: an agent holds a token that reaches the MCP endpoint and nothing else.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PluginAccess } from "../../src/plugin-api.ts";
import { AGENT_NAME, writeAtomic } from "../../src/plugin-util.ts";

export type Client = { id: string; name: string; hash: string; created: string; last_used?: string; requests: number; /** The device that let it in, null for this computer's token; absent for one from before it was kept. */ by?: string | null };
/** What the page is shown of one: never the hash. */
export type ClientView = { id: string; name: string; created: string; last_used: string | null; requests: number };

/** The most agents one house lets in. */
export const MAX_CLIENTS = 20;
/** A token: the prefix says what it is to a person who finds it in a config file. */
const PREFIX = "bots_agent_";
const TOKEN_SHAPE = /^bots_agent_[A-Za-z0-9_-]{32}$/;

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
export const viewOf = (c: Client): ClientView => ({ id: c.id, name: c.name, created: c.created, last_used: c.last_used ?? null, requests: c.requests });

export class Clients {
	private readonly file: string;
	private list: Client[];
	private readonly now: () => number;
	private readonly ulid: () => string;

	constructor(dataDir: string, now: () => number, ulid: () => string) {
		this.file = path.join(dataDir, "clients.json");
		this.now = now;
		this.ulid = ulid;
		this.list = this.read();
	}

	private read(): Client[] {
		try {
			const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as unknown;
			if (!Array.isArray(raw)) return [];
			return raw.filter((c): c is Client => !!c && typeof c.id === "string" && typeof c.name === "string" && AGENT_NAME.test(c.name) && typeof c.hash === "string" && /^[0-9a-f]{64}$/.test(c.hash) && typeof c.created === "string").map((c) => ({ ...c, requests: Number.isInteger(c.requests) ? c.requests : 0 }));
		} catch {
			return [];
		}
	}

	private write(): void {
		writeAtomic(this.file, `${JSON.stringify(this.list, null, 2)}\n`, { mode: 0o600 });
	}

	all(): ClientView[] {
		return this.list.map(viewOf);
	}

	/** For Settings, Devices (PluginService.access). */
	access(): PluginAccess[] {
		return this.list.map((c) => ({ id: c.id, name: c.name, kind: "agent", added: c.created, last_used: c.last_used ?? null, ...(c.by === null || typeof c.by === "string" ? { by: c.by } : {}) }));
	}

	/** Lets a new agent in: its token, shown once, and its row. A name already taken or not one is refused with a sentence. */
	add(rawName: unknown, by: string | null = null): { ok: true; client: ClientView; token: string } | { ok: false; error: string } {
		const name = typeof rawName === "string" ? rawName.trim().replace(/\s+/g, " ") : "";
		if (!AGENT_NAME.test(name)) return { ok: false, error: "Give it a name of up to 40 letters, digits, spaces, dots, dashes or underscores, starting with a letter or digit, such as Claude Code." };
		if (this.list.some((c) => c.name.toLowerCase() === name.toLowerCase())) return { ok: false, error: `An agent is already called ${name}.` };
		if (this.list.length >= MAX_CLIENTS) return { ok: false, error: `${MAX_CLIENTS} agents is the most; revoke one first.` };
		const token = `${PREFIX}${randomBytes(24).toString("base64url")}`;
		const c: Client = { id: this.ulid(), name, hash: hashOf(token), created: new Date(this.now()).toISOString(), requests: 0, by };
		this.list.push(c);
		this.write();
		return { ok: true, client: viewOf(c), token };
	}

	revoke(id: string): boolean {
		const before = this.list.length;
		this.list = this.list.filter((c) => c.id !== id);
		if (this.list.length === before) return false;
		this.write();
		return true;
	}

	/** The agent a bearer token is, or undefined. Revoke takes effect on the next request. */
	check(token: string): Client | undefined {
		if (!TOKEN_SHAPE.test(token)) return undefined;
		const h = hashOf(token);
		return this.list.find((c) => c.hash === h);
	}

	/** Notes a request the agent made, for the page. */
	used(id: string, asked: boolean): void {
		const c = this.list.find((x) => x.id === id);
		if (!c) return;
		c.last_used = new Date(this.now()).toISOString();
		if (asked) c.requests++;
		try {
			this.write();
		} catch {
			// The note is for the page; a failed write loses only that.
		}
	}
}
