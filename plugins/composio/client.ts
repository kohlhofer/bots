// Composio's REST API (https://docs.composio.dev/reference), the few calls the plugin makes: toolkits, auth configs, connect links, connected
// accounts, tools and per-toolkit MCP servers. Every call carries the project's API key in `x-api-key`, never follows a redirect, and times out.
// What comes back is read field by field; an error is our own sentence plus Composio's status, and at most a short line of its message.

export const DEFAULT_BASE = "https://backend.composio.dev/api/v3.1";
const TIMEOUT_MS = 20_000;

export class ComposioError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "ComposioError";
		this.status = status;
	}
}

export type Toolkit = { slug: string; name: string; logo: string; description: string; categories: string[]; managed: boolean; schemes: string[]; noAuth: boolean; tools: number };
export type Tool = { slug: string; readOnly: boolean };
export type Account = { id: string; status: string; toolkit: string; authConfig: string };

type Fetch = typeof fetch;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** Composio's own words for a failure, cut to one short line of plain text. */
const said = (body: unknown): string => {
	const b = obj(body);
	const e = b.error;
	const m = str(obj(e).message) || str(e) || str(b.message);
	return m.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
};

export function client(key: () => Promise<string | undefined>, base = DEFAULT_BASE, fetcher: Fetch = fetch) {
	const root = base.replace(/\/+$/, "");
	async function call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, query?: Record<string, string | string[] | undefined>): Promise<unknown> {
		const k = await key();
		if (!k) throw new ComposioError("No Composio API key is set. Add one on the Apps page.", 401);
		const url = new URL(root + path);
		for (const [n, v] of Object.entries(query ?? {})) for (const x of v === undefined ? [] : Array.isArray(v) ? v : [v]) url.searchParams.append(n, x);
		let res: Response;
		try {
			res = await fetcher(url, {
				method,
				redirect: "manual",
				signal: AbortSignal.timeout(TIMEOUT_MS),
				headers: { "x-api-key": k, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		} catch (err) {
			throw new ComposioError((err as Error).name === "TimeoutError" ? "Composio did not answer in time. Try again." : "Composio could not be reached. Check the network and try again.", 502);
		}
		const text = await res.text().catch(() => "");
		let data: unknown;
		try {
			data = text ? JSON.parse(text) : {};
		} catch {
			data = {};
		}
		if (res.status === 401 || res.status === 403) throw new ComposioError("Composio refused the API key. Check it in Composio's dashboard (Settings, API Keys) and set it again here.", res.status);
		if (res.status >= 300) {
			const why = said(data);
			throw new ComposioError(`Composio answered ${res.status}${why ? `: ${why}` : ""}.`, res.status);
		}
		return data;
	}

	const toolkitOf = (t: unknown): Toolkit => {
		const x = obj(t);
		const meta = obj(x.meta);
		return {
			slug: str(x.slug),
			name: str(x.name) || str(x.slug),
			logo: str(meta.logo),
			description: str(meta.description),
			categories: arr(meta.categories).map((c) => str(obj(c).name) || str(c)).filter(Boolean),
			managed: arr(x.composio_managed_auth_schemes).length > 0,
			schemes: arr(x.auth_schemes).map(str).filter(Boolean),
			noAuth: x.no_auth === true,
			tools: typeof meta.tools_count === "number" ? meta.tools_count : 0,
		};
	};
	const accountOf = (a: unknown): Account => {
		const x = obj(a);
		return { id: str(x.id), status: str(x.status), toolkit: str(obj(x.toolkit).slug), authConfig: str(obj(x.auth_config).id) };
	};

	return {
		/** One page of toolkits, most used first, matching `search`. */
		async toolkits(search: string, cursor?: string): Promise<{ items: Toolkit[]; next?: string }> {
			const d = obj(await call("GET", "/toolkits", undefined, { search: search || undefined, sort_by: search ? undefined : "usage", limit: "30", cursor }));
			const next = str(d.next_cursor);
			return { items: arr(d.items).map(toolkitOf).filter((t) => t.slug), ...(next ? { next } : {}) };
		},
		async toolkit(slug: string): Promise<Toolkit> {
			return toolkitOf(await call("GET", `/toolkits/${encodeURIComponent(slug)}`));
		},
		/** The auth config to connect `slug` with: an existing Composio-managed one, else a new one. */
		async authConfig(slug: string): Promise<string> {
			const d = obj(await call("GET", "/auth_configs", undefined, { toolkit_slug: slug, limit: "50" }));
			const found = arr(d.items).map(obj).find((c) => str(obj(c.toolkit).slug) === slug && c.is_composio_managed === true && str(c.status || "ENABLED") === "ENABLED");
			if (found && str(found.id)) return str(found.id);
			const made = obj(await call("POST", "/auth_configs", { toolkit: { slug }, auth_config: { type: "use_composio_managed_auth" } }));
			const id = str(obj(made.auth_config).id) || str(made.id);
			if (!id) throw new ComposioError("Composio made no auth config for this app.", 502);
			return id;
		},
		/** A link where the owner signs in to the app (or types its key on Composio's page), and the account it will become. */
		async link(authConfig: string, user: string, callback?: string): Promise<{ url: string; account: string }> {
			const d = obj(await call("POST", "/connected_accounts/link", { auth_config_id: authConfig, user_id: user, ...(callback ? { callback_url: callback } : {}) }));
			const url = str(d.redirect_url);
			const account = str(d.connected_account_id);
			if (!account) throw new ComposioError("Composio sent no account to connect.", 502);
			return { url, account };
		},
		async account(id: string): Promise<Account> {
			return accountOf(await call("GET", `/connected_accounts/${encodeURIComponent(id)}`));
		},
		async accounts(user: string): Promise<Account[]> {
			const d = obj(await call("GET", "/connected_accounts", undefined, { user_ids: user, limit: "200" }));
			return arr(d.items).map(accountOf).filter((a) => a.id);
		},
		async deleteAccount(id: string): Promise<void> {
			await call("DELETE", `/connected_accounts/${encodeURIComponent(id)}`);
		},
		/** Every tool of a toolkit, and whether Composio tags it as one that only reads. */
		async tools(slug: string): Promise<Tool[]> {
			const out: Tool[] = [];
			let cursor: string | undefined;
			for (let page = 0; page < 20; page++) {
				const d = obj(await call("GET", "/tools", undefined, { toolkit_slug: slug, limit: "1000", cursor }));
				for (const t of arr(d.items).map(obj)) if (str(t.slug)) out.push({ slug: str(t.slug), readOnly: arr(t.tags).includes("readOnlyHint") });
				cursor = str(d.next_cursor) || undefined;
				if (!cursor) break;
			}
			return out;
		},
		/** A Composio MCP server that serves exactly these tools of one toolkit. One per toolkit: each account gets its own address on it. */
		async mcpServer(name: string, slug: string, authConfig: string, tools: string[]): Promise<string> {
			const made = obj(await call("POST", "/mcp/servers/custom", { name, toolkits: [slug], auth_config_ids: [authConfig], allowed_tools: tools, managed_auth_via_composio: true }));
			const id = str(made.id);
			if (!id) throw new ComposioError("Composio made no MCP server for this app.", 502);
			return id;
		},
		/**
		 * The server's address bound to one connected account (`connected_account_id=...`), so two accounts of one app are two apps here, and
		 * naming the account's user (`user_id=...`): without it Composio's server takes another user and refuses every call with "Connected
		 * account user ID does not match the provided user ID" (measured 2026-11-26), though the address it generates leaves the user out.
		 */
		async mcpUrl(server: string, account: string, user: string): Promise<string> {
			const gen = obj(await call("POST", "/mcp/servers/generate", { mcp_server_id: server, connected_account_ids: [account], managed_auth_by_composio: true }));
			const url = mcpAddress(str(arr(gen.connected_account_urls)[0]));
			if (!url || new URL(url).searchParams.get("connected_account_id") !== account) throw new ComposioError("Composio sent no https address for this account's MCP server.", 502);
			const u = new URL(url);
			u.searchParams.set("user_id", user);
			return u.toString();
		},
		async deleteMcpServer(id: string): Promise<void> {
			await call("DELETE", `/mcp/${encodeURIComponent(id)}`);
		},
		/** Whether the key works: one toolkit asked for. */
		async check(): Promise<void> {
			await call("GET", "/toolkits", undefined, { limit: "1" });
		},
	};
}

export type Composio = ReturnType<typeof client>;

/**
 * The address the app keeps, from the one Composio generates: its path ends in /mcp (Composio answers `/v3/mcp/<id>` with a 307 there, and the
 * core never follows an MCP app's redirect), and without `include_composio_helper_actions`, which would add Composio's own tools to the app,
 * COMPOSIO_INITIATE_CONNECTION among them: a bot starting sign-ins. Measured against Composio on 2026-11-24. Undefined unless https.
 */
export function mcpAddress(raw: string): string | undefined {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return undefined;
	}
	if (u.protocol !== "https:") return undefined;
	if (!/\/mcp\/?$/.test(u.pathname) || /\/v3\/mcp\/[^/]+\/?$/.test(u.pathname)) u.pathname = `${u.pathname.replace(/\/+$/, "")}/mcp`;
	u.searchParams.delete("include_composio_helper_actions");
	u.hash = "";
	return u.toString();
}
