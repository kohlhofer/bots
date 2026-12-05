// What the apps tabs and a persona's Setup read about an app (a connection): its shape as GET /api/connections lists it, its state in words,
// where it may be changed from, which tab lists it, and the definition the add form builds. No secret is ever part of any of it.
import { S, who, type PluginPage } from "../lib/index.ts";

export type Slot = { slot: string; set: boolean };
export type Held = { persona: string; via: "connection_call" | "mcp" | "shell"; reads: string[]; writes: string[] };
export type Grant = { persona: string; on: boolean; can: boolean; why?: string; partial?: boolean; hash: string; confirm?: boolean; warnings: string[]; notes: string[] };
export type At = { at: string; persona?: string; error?: string };
export type Connection = {
	name: string; type: "api" | "mcp"; auth: string; status: string; slots: Slot[]; host: string; held_by: Held[]; grants?: Grant[];
	description?: string; keychain?: { service: string; account: string }; connect?: "anywhere" | "home" | "studio"; editable?: boolean; why_not?: string; plugin?: string;
	last_used?: At; last_error?: At; last_set?: At; last_change?: At;
};
export type ConnInfo = {
	store: string; invalid: Record<string, string>; local: boolean; here: boolean; port?: number; machine: string; file: string; error: string; version: string;
	writable: boolean; read_only: string; reserved: string[]; callbacks?: string[];
};

/** What each app's row is doing, kept apart from the DOM and shared by the apps tabs and Setup (web/lib/conn.ts connState). */
export type ConnUi = { open: boolean; more: boolean; slot: string; confirm: boolean; pending: boolean; msg: string; url: string; assign?: boolean; paste?: boolean };

export const connections = (): Connection[] => (S as unknown as { connections: Connection[] }).connections;
export const connInfo = (): ConnInfo | null => (S as unknown as { connInfo: ConnInfo | null }).connInfo;
const fileStore = () => connInfo()?.store === "file";

export const SLOT_LABEL: Record<string, string> = { secret: "Secret", client_secret: "Client secret", refresh_token: "Refresh token" };
export const KIND_LABEL: Record<string, string> = { none: "no credential", bearer: "bearer token", header: "header", basic: "basic auth", query: "query parameter", oauth2_client: "OAuth client credentials", oauth2_code: "OAuth sign-in" };
export const VIA_LABEL: Record<string, string> = { connection_call: "REST grant", mcp: "MCP server", shell: "its shell" };
export const storeWords = () => (fileStore() ? "secret store" : "Keychain");

/** A connection's state in words, with its tone: the one place that maps the listing's status to what the owner reads. */
export function connectionStatus(x: Connection): { text: string; tone: string; failed: boolean } {
	const oauth = x.auth === "oauth2_code";
	let text = x.status;
	let tone = "";
	if (x.status === "ready") { text = oauth ? "Connected" : x.slots.length ? "Set" : "No credential"; tone = "ok"; }
	else if (x.status === "not_set") { text = "Not set"; tone = "warn"; }
	else if (x.status === "needs_connect") { text = "Not connected"; tone = "warn"; }
	else if (x.status === "needs_reconnect") { text = "Sign-in expired"; tone = "accent"; }
	else if (x.status === "keychain_locked") { text = "Keychain locked"; tone = "accent"; }
	else if (x.status === "keychain_error") { text = fileStore() ? "Secret store could not be read" : "Keychain could not be read"; tone = "accent"; }
	else if (x.status === "external" && x.keychain) text = "Uses Keychain item " + x.keychain.service + "/" + x.keychain.account;
	// A credential that is there but whose latest call failed is not "ready"; a change made since (a new secret, a finished sign-in, the app
	// made again) answers it, as a later use does.
	let failed = false;
	const e = x.last_error;
	if ((x.status === "ready" || x.status === "external") && e && (!x.last_used || e.at >= x.last_used.at) && (!x.last_set || x.last_set.at < e.at) && (!x.last_change || x.last_change.at < e.at)) {
		text = "Last call failed";
		tone = "warn";
		failed = true;
	}
	return { text, tone, failed };
}

/** Whether this page may change apps and secrets: a browser on this Mac (`local`) or the owner's device on the tailnet (`here`). */
export const atHome = (info: ConnInfo | null | undefined) => !!(info && (info.here || info.local));

/** Whether a sign-in can start from this browser: its redirect must come back to this page's address. */
// A loopback-only sign-in (`studio`) works from the owner's other device too: the page asks for the address it ended on (AppPanel).
export const canConnectHere = (x: Connection, info: ConnInfo) => x.connect === "anywhere" || atHome(info);
export const canSignIn = (x: Connection) => x.auth === "oauth2_code" && ["ready", "needs_connect", "needs_reconnect"].includes(x.status);

/** What deleting an app does, in the dialog's words: who loses it first, and who only Admin can take it from. */
export function deleteWords(x: Connection): string[] {
	const held = x.held_by || [];
	const mcp = [...new Set(held.filter((g) => g.via === "mcp").map((g) => g.persona))];
	const other = [...new Set(held.filter((g) => g.via !== "mcp").map((g) => g.persona))].filter((p) => !mcp.includes(p));
	const names = (ps: string[]) => ps.map(who).join(", ").replace(/, ([^,]*)$/, " and $1");
	return [
		"Its secrets are removed from the " + storeWords() + " and no bot can use it again.",
		mcp.length ? "It is taken from " + names(mcp) + " first." : "",
		other.length ? names(other) + (other.length === 1 ? " holds" : " hold") + " it through a grant only Admin changes, so the delete is refused until Admin takes it away." : "",
	];
}

// ---- which tab lists an app ----

/** The apps a plugin added are in its own tab; an invalid definition is listed where its name says it belongs. */
export const ownedBy = (name: string, plugin: string) => name === plugin || name.startsWith(plugin + "-");
const pages = () => ((S as unknown as { pages?: PluginPage[] }).pages || []);
export const pluginTabs = () => pages().filter((p) => p.place === "apps");
export const ownerTab = (name: string) => pluginTabs().find((p) => ownedBy(name, p.plugin));
export const tabHref = (p: PluginPage) => "#/settings/plugin/" + encodeURIComponent(p.plugin) + "/" + encodeURIComponent(p.id);
/** The Settings tab an app is listed in, as [address, name]: its plugin's, or MCP & APIs. */
export function appTab(name: string): [string, string] {
	const p = ownerTab(name);
	return p ? [tabHref(p), p.label] : ["#/settings/apps", "MCP & APIs"];
}

// ---- the add form ----

export type Op = { name: string; method: string; path: string; query: string; body: boolean; read: boolean };
export type AuthFields = { token_auth: string; name?: string; prefix?: string; username?: string; token_url?: string; client_id?: string; scopes?: string; audience?: string; authorize_url?: string; authorize_params?: string; redirect_uri?: string };
export type AppForm = { name: string; type: "api" | "mcp"; url: string; description: string; auth: string; a: AuthFields; headers: string; ops: Op[]; reads: string };
export const blankOp = (): Op => ({ name: "", method: "GET", path: "", query: "", body: false, read: true });
export const blankForm = (): AppForm => ({ name: "", type: "api", url: "", description: "", auth: "bearer", a: { token_auth: "basic" }, headers: "", ops: [blankOp()], reads: "" });
const linesOf = (t: string) => t.split("\n").map((x) => x.trim()).filter(Boolean);
const wordsOf = (t: string) => t.split(/[\s,]+/).filter(Boolean);

/** The definition the form describes, in the file's own shape, or why it cannot be built. Never a keychain item or a shell field. */
export function buildDefinition(f: AppForm): { definition: Record<string, unknown> } | { problem: string } {
	const a = f.a;
	const need = (v: string, what: string) => { if (!v.trim()) throw new Error("Fill in " + what + "."); return v.trim(); };
	try {
		need(f.name, "the name");
		const def: Record<string, unknown> = { type: f.type };
		def[f.type === "mcp" ? "url" : "base_url"] = need(f.url, "the address");
		if (f.description.trim()) def.description = f.description.trim();
		const auth: Record<string, unknown> = { kind: f.auth };
		if (f.auth === "header") { auth.name = need(a.name || "", "the header name"); if ((a.prefix || "").trim()) auth.prefix = a.prefix; }
		else if (f.auth === "basic") auth.username = need(a.username || "", "the user name");
		else if (f.auth === "query") auth.name = need(a.name || "", "the parameter name");
		else if (f.auth === "oauth2_client" || f.auth === "oauth2_code") {
			auth.token_url = need(a.token_url || "", "the token address");
			auth.client_id = need(a.client_id || "", "the client id");
			const scopes = wordsOf(a.scopes || "");
			if (scopes.length) auth.scopes = scopes;
			auth.token_auth = a.token_auth || "basic";
			if (f.auth === "oauth2_client" && (a.audience || "").trim()) auth.audience = a.audience!.trim();
			if (f.auth === "oauth2_code") {
				auth.authorize_url = need(a.authorize_url || "", "the sign-in address");
				const params: Record<string, string> = {};
				for (const l of linesOf(a.authorize_params || "")) {
					const i = l.indexOf("=");
					if (i < 1) throw new Error("An extra sign-in parameter is written name=value.");
					params[l.slice(0, i).trim()] = l.slice(i + 1).trim();
				}
				if (Object.keys(params).length) auth.authorize_params = params;
				if ((a.redirect_uri || "").trim()) auth.redirect_uri = a.redirect_uri!.trim();
			}
		}
		def.auth = auth;
		if (f.type === "api") {
			const headers: Record<string, string> = {};
			for (const l of linesOf(f.headers)) {
				const i = l.indexOf(":");
				if (i < 1) throw new Error("A fixed header is written Name: value.");
				headers[l.slice(0, i).trim()] = l.slice(i + 1).trim();
			}
			if (Object.keys(headers).length) def.headers = headers;
			const ops: Record<string, unknown> = {};
			for (const o of f.ops) {
				if (!o.name.trim() && !o.path.trim()) continue;
				const op: Record<string, unknown> = { method: o.method, path: need(o.path, "each operation's path") };
				const query = wordsOf(o.query);
				if (query.length) op.query = query;
				if (o.body) op.body = true;
				if (o.read) op.read = true;
				ops[need(o.name, "each operation's name")] = op;
			}
			if (!Object.keys(ops).length) throw new Error("Add at least one operation.");
			def.operations = ops;
		} else def.reads = linesOf(f.reads);
		return { definition: def };
	} catch (e) {
		return { problem: (e as Error).message };
	}
}

/** The slots a new app needs a value for, from its sign-in kind. */
export const formSlots = (f: AppForm) => (f.auth === "none" ? [] : f.auth === "oauth2_client" ? ["client_secret"] : f.auth === "oauth2_code" ? (f.a.token_auth === "none" ? [] : ["client_secret"]) : ["secret"]);

/** A name from the address or the server's own: mcp.linear.app is linear, docs.mcp.cloudflare.com is cloudflare-docs. */
export function suggestName(url: string, server?: { name?: string } | null): string {
	let host = "";
	try { host = new URL(url).hostname; } catch { return ""; }
	// The last label is the top-level domain; what is left, less the words every server has, read from the domain outwards.
	const parts = host.split(".").slice(0, -1).filter((p) => !["mcp", "api", "www", "co"].includes(p));
	const base = (parts.length ? parts.slice().reverse().join("-") : (server && server.name) || "mcp").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
	return base.slice(0, 32) || "mcp";
}
