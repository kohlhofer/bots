// What the apps tabs and a persona's Setup do to an app: store a secret, start a sign-in, give it to a bot or take it, delete it, and the
// adds an Admin card carries out. Each reads the listing back, so a row shows what the server holds.
import { api, ask, connState, loadConnections, pluginRemovesApp, S, secretFields, secretProblem, soon } from "../lib/index.ts";
import { render } from "../ui/rerender.ts";
import { connInfo, connections, storeWords, type Connection, type ConnUi, type Grant } from "./model.ts";

/** What each app's row is doing, kept in web/lib/conn.ts so the apps tabs and Setup share it and a pagehide clears it. */
export function connUi(key: string): ConnUi {
	return (connState[key] ||= { open: false, more: false, slot: "", confirm: false, pending: false, msg: "", url: "" });
}

const setConnections = (list: Connection[]) => { (S as unknown as { connections: Connection[] }).connections = list; };
const changed = (d: { connection: Connection }) => setConnections(connections().map((c) => (c.name === d.connection.name ? d.connection : c)));
export const slotPath = (name: string, slot: string) => "/api/connections/" + encodeURIComponent(name) + "/secrets/" + encodeURIComponent(slot);

/** A note about the last delete, over the table on either apps tab. */
let appsNote = "";
export const note = () => appsNote;
export function resetForTest() { appsNote = ""; }

/** Sets a slot's secret: checked, then the field is emptied before the request leaves; on any failure the owner types it again. */
export async function saveSecret(name: string, slot: string, input: HTMLInputElement, ui: ConnUi) {
	const value = input.value;
	const bad = secretProblem(value);
	if (bad) { ui.msg = bad; render(); return; }
	input.value = "";
	ui.pending = true;
	ui.msg = "";
	render();
	try {
		changed((await api(slotPath(name, slot), { method: "POST", body: JSON.stringify({ value }) })) as { connection: Connection });
		ui.open = false;
		secretFields.delete(name + "." + slot);
	} catch (e) {
		ui.msg = (e as Error).message;
	}
	ui.pending = false;
	render();
}

/**
 * Deletes an app: its definition, its secrets and its sign-in, after taking it from every bot that holds it as an MCP server (release). The
 * server still refuses a hold only Admin changes and says who. A refusal is thrown, for the dialog that asked to show.
 */
async function deleteApp(name: string, ui: ConnUi) {
	ui.pending = true;
	ui.msg = "";
	render();
	try {
		const info = connInfo()!;
		const d = (await api("/api/connections/" + encodeURIComponent(name), { method: "DELETE", body: JSON.stringify({ version: info.version, release: true }) })) as { version: string; keychain_left?: string[]; released?: string[] };
		setConnections(connections().filter((c) => c.name !== name));
		info.version = d.version;
		appsNote = d.keychain_left && d.keychain_left.length ? name + " is deleted, but the " + storeWords() + " would not remove " + d.keychain_left.join(", ").replace(/_/g, " ") + ". Adding an app with this name clears it." : "";
		delete connState[name];
		if (d.released && d.released.length) soon("personas", "connections");
	} catch (e) {
		ui.pending = false;
		// A release that went through before the refusal changed who holds what: the table shows it.
		soon("connections");
		throw e;
	} finally {
		render();
	}
}

/** Asks before a delete, with what it does; a plugin that removes its own apps does it its way. */
export function askDelete(x: Connection, words: string[]) {
	ask({ title: "Delete " + x.name + "?", body: words, confirm: "Delete", danger: true, run: () => deleteApp(x.name, connUi(x.name)) });
}
export const removeFromPlugin = (x: Connection) => !!x.plugin && pluginRemovesApp(x.plugin, x.name);

/** Starts the sign-in of an oauth2_code app: a link to the provider, opened by a click of the owner's own (a window opened after an await is blocked). */
export async function startConnect(name: string) {
	const ui = connUi(name);
	ui.msg = "";
	ui.url = "";
	ui.paste = false;
	ui.pending = true;
	render();
	try {
		const d = (await api("/api/connections/" + encodeURIComponent(name) + "/connect", { method: "POST", body: "{}" })) as { url: string; paste?: boolean };
		ui.url = d.url;
		ui.paste = d.paste === true;
	} catch (e) {
		ui.msg = (e as Error).message;
	}
	ui.pending = false;
	render();
}

/** What a Refresh found, in words: the count, and the tools that came or went by their own names (at most five each). */
export function refreshWords(name: string, d: { tools: number; added: string[]; removed: string[]; connected?: boolean }): string {
	const few = (l: string[]) => l.slice(0, 5).join(", ") + (l.length > 5 ? " and " + (l.length - 5) + " more" : "");
	const count = d.tools === 1 ? "1 tool" : d.tools + " tools";
	if (d.connected) return name + " is connected and lists " + count + ".";
	const parts = [name + " lists " + count + "."];
	if (d.added.length) parts.push("New: " + few(d.added) + ".");
	if (d.removed.length) parts.push("Gone: " + few(d.removed) + ".");
	if (!d.added.length && !d.removed.length) parts.push("Nothing changed.");
	return parts.join(" ");
}

/** Lists an MCP server's tools again, for when it added some: the bots see the new list at their next step, with no restart. */
export async function refreshTools(name: string) {
	const ui = connUi(name);
	ui.msg = "";
	ui.said = "";
	ui.pending = true;
	render();
	try {
		ui.said = refreshWords(name, (await api("/api/connections/" + encodeURIComponent(name) + "/refresh", { method: "POST", body: "{}" })) as { tools: number; added: string[]; removed: string[]; connected?: boolean });
		soon("connections", "personas");
	} catch (e) {
		ui.msg = (e as Error).message;
	}
	ui.pending = false;
	render();
}

/** A loopback sign-in finished on the owner's other device: the address its browser ended on, which only this Mac can open, read by bots. */
export async function finishPasted(name: string, address: string) {
	const ui = connUi(name);
	ui.msg = "";
	ui.pending = true;
	render();
	try {
		await api("/api/connections/" + encodeURIComponent(name) + "/finish", { method: "POST", body: JSON.stringify({ address }) });
		ui.url = "";
		ui.paste = false;
		await loadConnections();
	} catch (e) {
		ui.msg = (e as Error).message;
	}
	ui.pending = false;
	render();
}

/**
 * Gives the app to the persona or takes it away. A change with something to read asks first: the server answers 409 with what to read, and
 * the second press sends confirm. The row comes back from the listing, so the switch shows the file as it is.
 */
export async function setGrant(x: Connection, g: Grant, on: boolean, confirm: boolean): Promise<{ confirm?: { on: boolean; warnings: string[]; notes: string[] }; msg?: string }> {
	try {
		await api("/api/personas/" + encodeURIComponent(g.persona) + "/apps", { method: "POST", body: JSON.stringify({ app: x.name, on, hash: g.hash, ...(confirm ? { confirm: true } : {}) }) });
		await loadConnections();
		return {};
	} catch (err) {
		const e = err as Error & { status?: number; data?: { warnings?: string[]; notes?: string[] } };
		if (e.status === 409 && e.data && (e.data.warnings || e.data.notes)) return { confirm: { on, warnings: e.data.warnings || [], notes: e.data.notes || [] } };
		return { msg: e.message };
	}
}

/** A server whose sign-in is with a provider on another site: both hosts. */
export type Crossing = { server: string; provider: string };
export const crossingWords = (o: Crossing) => `${o.server} will get access to your ${o.provider} account. Add it only if you trust ${o.server} with that account.`;

const awayMsg = "Add it from the computer bots runs on, or your own device on its tailnet.";
const homeHere = () => { const i = connInfo(); return !!(i && (i.here || i.local)); };

/**
 * Admin's card to add a server, carried out by the owner's press: the same add as the form (discovery, registration, the app), then the bots
 * the card names switched on, then the sign-in. Answers what is left for the owner, or a refusal; the card is marked approved by the caller.
 */
export async function addFromCard(card: { name: string; url: string; description?: string; give: { id: string; name: string }[] }): Promise<{ ok: boolean; msg: string }> {
	await loadConnections();
	const info = connInfo();
	if (!info || !homeHere()) return { ok: false, msg: awayMsg };
	let d: { next?: string } | undefined;
	if (!connections().some((c) => c.name === card.name)) {
		const add = (confirm?: string) => api("/api/connections/mcp", { method: "POST", body: JSON.stringify({ name: card.name, url: card.url, description: card.description, version: info.version, ...(confirm ? { confirm_provider: confirm } : {}) }) }) as Promise<{ next?: string }>;
		try {
			d = await add().catch((e: Error & { data?: { needs_confirm?: boolean; found?: { crossing?: Crossing } } }) => {
				// The sign-in is with another site than the server's: the owner reads both names first.
				const over = e.data?.needs_confirm ? e.data.found?.crossing : undefined;
				if (!over) throw e;
				if (!window.confirm(crossingWords(over) + "\n\nAdd it?")) throw new Error("you did not confirm the sign-in with " + over.provider + ".");
				return add(over.provider);
			});
		} catch (e) {
			return { ok: false, msg: (e as Error).message };
		}
		await loadConnections();
	}
	const x = connections().find((c) => c.name === card.name);
	const left: string[] = [];
	for (const p of card.give) {
		const g = x && (x.grants || []).find((g) => g.persona === p.id);
		// Asked for every bot the card names, as the page always has: the server answers "already" for one that holds it.
		if (!g) continue;
		try {
			await api("/api/personas/" + encodeURIComponent(p.id) + "/apps", { method: "POST", body: JSON.stringify({ app: card.name, on: true, hash: g.hash, confirm: true }) });
		} catch (e) {
			left.push(p.name + " (" + (e as Error).message + ")");
		}
	}
	await loadConnections();
	const y = connections().find((c) => c.name === card.name);
	if (d && d.next === "connect") await startConnect(card.name);
	const after = !y ? "" : y.status === "not_set" ? "Type its token on the MCP & APIs tab of Settings." : y.status === "needs_connect" ? "Finish the sign-in on the MCP & APIs tab of Settings." : "";
	return { ok: true, msg: [left.length ? "Not given to " + left.join(", ") + ": turn it on from the MCP & APIs tab of Settings." : "", after].filter(Boolean).join(" ") };
}

/**
 * Admin's card for a git connection: Add writes the definition the server builds from the card (with the part that lets a shell use it), then
 * the token typed on the card goes to the Keychain by the same route as the MCP & APIs tab's. The page never sends the definition.
 */
export async function addGitFromCard(card: { id: string; name: string }, el: HTMLInputElement): Promise<{ ok: boolean; msg?: string }> {
	await loadConnections();
	const info = connInfo();
	if (!info || !homeHere()) return { ok: false, msg: awayMsg };
	const value = el.value.trim();
	if (!value) return { ok: false, msg: "Type the token first." };
	try {
		await api("/api/connections/from-card", { method: "POST", body: JSON.stringify({ card: card.id, version: info.version }) });
	} catch (e) {
		return { ok: false, msg: (e as Error).message };
	}
	await loadConnections();
	try {
		await api(slotPath(card.name, "secret"), { method: "POST", body: JSON.stringify({ value }) });
	} catch (e) {
		return { ok: false, msg: card.name + " is added, but its token was not stored: " + (e as Error).message };
	}
	el.value = "";
	await loadConnections();
	return { ok: true };
}

export { changed, setConnections };
