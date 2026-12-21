// The plugins' pages (docs/plugins.md, Pages and Services): the sidebar entries the house lists (S.pages), each page's module imported from
// /ui/plugins/<plugin>/ the first time it is shown, with its stylesheets, and the context it draws with. A page module imports nothing of the
// core: what it may use is the context, so a release that moves the core's modules does not break it. The module's own exports are view(ctx),
// and optionally load, leave, hidden, back, event (the plugin's own events), escape (the Escape key, before the shell's), wide and removeApp.
//
// The contract is the plugin API's (PLUGIN_API): the context hands DOM helpers (h, icon, barView, ... from ./dom.ts), and view(ctx) returns
// DOM nodes. React places them in a host element (web/shell/Legacy.tsx) and never reads inside. This file imports no React, so a node test of a
// plugin's module can build the same context.
import { rerender } from "../lib/late.ts";
import { avatar, barView, h, icon, md, time, withBar } from "./dom.ts";
import { ask, dismissDialog } from "../lib/dialog.ts";
import { route } from "../lib/router.ts";
import { api } from "../lib/net.ts";
import { hue, who } from "../lib/people.ts";
import { plural } from "../lib/status.ts";
import { loadConnections, queryClient, S as server } from "../data/server.ts";
import { emit } from "./bus.ts";

export type PluginPage = { plugin: string; id: string; label: string; query?: string; module?: string; styles?: string[]; place?: string; alias?: string; icon?: string; badge?: number };
export type HostRoute = { view: string; plugin?: string; page?: string; path?: string[] };
type Ctx = Readonly<Record<string, unknown>>;
/** A page's module, as the plugin wrote it. */
type PageModule = {
	view(ctx: Ctx): Node | null;
	/** A page written with the SDK (web/plugins/sdk.tsx): `sdk = 1` and a default React component, drawn by the shell, not through view(). */
	sdk?: number;
	default?: unknown;
	load?(ctx: Ctx): unknown;
	leave?(ctx: Ctx): unknown;
	hidden?(ctx: Ctx): unknown;
	back?(ctx: Ctx): unknown;
	event?(ctx: Ctx, ev: { type: string; data: unknown }): unknown;
	escape?(ctx: Ctx): unknown;
	removeApp?(ctx: Ctx, name: string): unknown;
	wide?: boolean;
};
type Loaded = { mod: PageModule | null; error: string };

const S = server as unknown as { pages?: PluginPage[]; owner: { id: string; name: string | null }; personas: { id: string; bots?: { tools?: string[] } }[] };
const currentRoute = route as unknown as () => HostRoute & { path?: string[] };
const call = api as unknown as (path: string, opts?: RequestInit) => Promise<{ ticket: string }>;
const redraw = rerender as unknown as () => void;
const el = h as unknown as (tag: string, attrs: Record<string, unknown> | null, ...kids: unknown[]) => HTMLElement;
const bar = barView as unknown as (o: { title: string }) => HTMLElement;
const withPageBar = withBar as unknown as (bar: HTMLElement, main: HTMLElement) => HTMLElement & { bar?: Node };

const loaded = new Map<string, Loaded>();
const styled = new Set<string>();
const realImport = (url: string): Promise<PageModule> => import(/* @vite-ignore */ url);
let importer: (url: string) => Promise<PageModule> = realImport;
/** For tests: the import a page's module is loaded with. */
export function setImporter(fn: (url: string) => Promise<unknown>) { importer = fn as (url: string) => Promise<PageModule>; }
/** For tests: no page loaded, the real import. */
export function resetForTest() { loaded.clear(); styled.clear(); importer = realImport; }

const keyOf = (p: PluginPage) => p.plugin + "/" + p.id;
const fileUrl = (plugin: string, name: string) => "/ui/plugins/" + plugin + "/" + name;
const why = (err: unknown) => (err && (err as Error).message ? (err as Error).message : String(err));

/** The pages the sidebar lists; one placed in Apps or Settings is a Settings tab instead, and one placed on Home or in the chat a section there. */
export const sidebarPages = () => (S.pages || []).filter((p) => !p.place || p.place === "sidebar");
/** The page a route names, from what the house listed; null when it lists none such (the plugin is not loaded, or its page is off). */
export const pageOf = (r: HostRoute) => sidebarPages().find((p) => p.plugin === r.plugin && p.id === r.page) || null;
export const pageHref = (p: PluginPage) => "#/plugin/" + p.plugin + "/" + p.id;

/**
 * What a page's module is handed: the core's drawing helpers, its own API under /api/plugins/<plugin>/, its files' URLs and its socket, where
 * it is (`path`, the rest of the address after the page) and the house it draws for (the owner, the personas and how the page names them).
 */
export function contextFor(p: PluginPage, persona: string | null = null): Ctx {
	const base = "/api/plugins/" + p.plugin + "/";
	const r = currentRoute();
	const here = r.view === "plugin" && r.plugin === p.plugin && r.page === p.id;
	const home = p.place === "apps" || p.place === "settings" ? appsTabHref(p) : p.alias ? "#/" + p.alias : pageHref(p);
	return Object.freeze({
		plugin: p.plugin,
		page: p.id,
		// A section in a persona's chat: that persona's id; null everywhere else.
		persona,
		path: here ? Object.freeze([...(r.path || [])]) : Object.freeze([]),
		// The page's own address, with more of the path: href("t1") is the page's #/<alias or page>/t1.
		href: (...parts: unknown[]) => home + parts.map((x) => "/" + encodeURIComponent(String(x))).join(""),
		h, hue, icon, barView, withBar, rerender, time, md, plural, who, avatar,
		owner: () => ({ id: S.owner.id, name: S.owner.name }),
		// The personas, as the page lists them: id, name and the tools (and opt-ins) each holds.
		personas: () => S.personas.map((x) => Object.freeze({ id: x.id, name: (who as (id: string) => string)(x.id), tools: Object.freeze([...((x.bots && x.bots.tools) || [])]) })),
		// The page's own dialog: {id, title, body, confirm, cancel, danger, run} asks first, and what run throws is shown in it;
		// {link: {href, label}, after, onCancel} holds a step in another tab. closeConfirm(id) closes it when that step is done.
		confirm: (opts: unknown) => (ask as (o: unknown) => void)(opts),
		closeConfirm: (id: string) => (dismissDialog as (id: string) => void)(id),
		// The apps table of the page's Settings tab read again, for a page that added or removed one of its apps.
		refreshApps: async () => { await (loadConnections as () => Promise<void>)(); redraw(); },
		api: (path: string, opts?: RequestInit) => call(base + String(path).replace(/^\/+/, ""), opts),
		file: (name: string) => fileUrl(p.plugin, name),
		// A ticket for the plugin's socket, then where to open it: the token never goes in a URL, and a browser's WebSocket sends no header.
		socket: async () => {
			const t = await call(base + "socket/ticket", { method: "POST" });
			return { url: (location.protocol === "https:" ? "wss://" : "ws://") + location.host + base + "socket", protocols: ["bots-plugin", "ticket." + t.ticket] };
		},
	});
}

function addStyles(p: PluginPage) {
	for (const f of p.styles || []) {
		const href = fileUrl(p.plugin, f);
		if (styled.has(href)) continue;
		styled.add(href);
		(document.head || document.body).append(el("link", { rel: "stylesheet", href }));
	}
}

/** Imports the page's module the first time (and links its stylesheets), then lets it load what it shows. An error is the page's to show. */
export async function loadPage(p: PluginPage, persona: string | null = null) {
	if (p.query) return; // a declarative page: the core draws its view (web/plugins/View.tsx), which loads itself
	const key = keyOf(p);
	let e = loaded.get(key);
	if (!e) {
		addStyles(p);
		e = { mod: null, error: "" };
		loaded.set(key, e);
		try {
			e.mod = await importer(fileUrl(p.plugin, p.module || ""));
		} catch (err) {
			e.error = "The page did not load: " + why(err);
			return;
		}
		if (!e.mod || (typeof e.mod.view !== "function" && !isSdk(e.mod))) {
			e.error = "The page did not load: its module has no view(), nor sdk = 1 with a default component.";
			e.mod = null;
			return;
		}
	}
	if (e.mod && e.mod.load) {
		try { await e.mod.load(contextFor(p, persona)); } catch (err) { e.error = "The page could not load what it shows: " + why(err); }
	}
}
export async function loadPluginPage(r: HostRoute) {
	const p = pageOf(r);
	if (p) await loadPage(p);
}

const isSdk = (m: PageModule | null) => !!m && m.sdk === 1 && typeof m.default === "function";
/** The page's module when it is written with the SDK (the shell draws it as a component), else null. */
export function sdkModuleOf(r: HostRoute): PageModule | null {
	const p = pageOf(r);
	return p ? sdkModuleFor(p) : null;
}
/** The same for a page placed in a Settings tab or a section: its module once loaded, when it is written with the SDK. */
export function sdkModuleFor(p: PluginPage): PageModule | null {
	const e = loaded.get(keyOf(p));
	return e && isSdk(e.mod) ? e.mod : null;
}
/** Where an SDK page is drawn (web/plugins/sdk.tsx usePage): the same facts a module page's context gives. */
export function pageInfo(p: PluginPage, persona: string | null = null) {
	const ctx = contextFor(p, persona) as unknown as { plugin: string; page: string; persona: string | null; path: readonly string[]; href(...parts: unknown[]): string };
	return Object.freeze({ plugin: ctx.plugin, page: ctx.page, label: p.label, persona: ctx.persona, path: ctx.path, href: ctx.href });
}

/** The page's main with its bar, drawn by its module; a page that is not listed, or not loaded yet, says so. */
export function pluginView(r: HostRoute): HTMLElement & { bar?: Node } {
	const p = pageOf(r);
	const e = p ? loaded.get(keyOf(p)) : null;
	const plain = (title: string, text: string, cls: string) => withPageBar(bar({ title }), el("main", { class: "plugin-page" }, el("div", { class: cls }, text)));
	if (!p) return plain("Not here", "No page here: the plugin that has it is not loaded, or it is off.", "empty");
	if (!e || (!e.mod && !e.error)) return plain(p.label, "Loading…", "empty");
	if (!e.mod) return plain(p.label, e.error, "error-line");
	try {
		return e.mod.view(contextFor(p)) as HTMLElement & { bar?: Node };
	} catch (err) {
		return plain(p.label, "The page could not be drawn: " + why(err), "error-line");
	}
}

function each(hook: "leave" | "hidden", keep: string | null) {
	for (const p of S.pages || []) {
		const e = loaded.get(keyOf(p));
		const f = e && e.mod ? e.mod[hook] : undefined;
		if (typeof f !== "function" || (keep && keyOf(p) === keep)) continue;
		try { f.call(e!.mod, contextFor(p)); } catch { /* a page's own trouble */ }
	}
}

/** An event of the house that is a plugin's own (`<plugin>.<type>`): each of that plugin's loaded pages is told, with the type after the dot. */
export function pluginEvent(ev: { type: string; data?: unknown }) {
	const dot = ev.type.indexOf(".");
	const name = ev.type.slice(0, dot);
	// Its declarative pages' views, and what its SDK pages read with useApi, are stale: those on screen read again, the rest when shown.
	void queryClient.invalidateQueries({ queryKey: ["pview", name], refetchType: "active" }, { throwOnError: false });
	void queryClient.invalidateQueries({ queryKey: ["pquery", name], refetchType: "active" }, { throwOnError: false });
	emit(name, { type: ev.type.slice(dot + 1), data: ev.data });
	for (const p of S.pages || []) {
		if (p.plugin !== name) continue;
		const e = loaded.get(keyOf(p));
		if (!e || !e.mod || typeof e.mod.event !== "function") continue;
		try { e.mod.event(contextFor(p), { type: ev.type.slice(dot + 1), data: ev.data }); } catch { /* a page's own trouble */ }
	}
}
/** The Escape key on a plugin's page: its module may take it (closing what it opened) by returning true. */
export function pluginEscape(r: HostRoute) {
	const p = r.view === "plugin" ? pageOf(r) : null;
	const e = p ? loaded.get(keyOf(p)) : null;
	if (!e || !e.mod || typeof e.mod.escape !== "function") return false;
	try { return e.mod.escape(contextFor(p!)) === true; } catch { return false; }
}
/** A page that wants the whole width of the column (a board of columns): its module exports wide = true. */
export function pluginWide(r: HostRoute) {
	const p = r.view === "plugin" ? pageOf(r) : null;
	const e = p ? loaded.get(keyOf(p)) : null;
	return !!(e && e.mod && e.mod.wide === true);
}
/** Leaving pages: every loaded page but the one the route shows is told it was left. */
export function leavePluginPages(r: HostRoute | null) { each("leave", r && (r.view === "plugin" || (r.view === "apps" && r.plugin)) ? r.plugin + "/" + r.page : null); }
/** The tab was hidden: every loaded page is told. */
export function pluginsHidden() { each("hidden", null); }
/** The tab came back on a plugin's page: that page is told. */
export function pluginBack(r: HostRoute) {
	const p = pageOf(r);
	const e = p ? loaded.get(keyOf(p)) : null;
	if (e && e.mod && typeof e.mod.back === "function") {
		try { return e.mod.back(contextFor(p!)); } catch { /* a page's own trouble */ }
	}
}

// A plugin that adds apps places a page in Apps (place "apps"): it is a Settings tab of its own, beside Apps, at #/settings/plugin/<plugin>/<page>.
// The tab draws the table of that plugin's apps, then the page, without the bar. Its load(ctx) runs each time its tab is opened (loadAppsTab).
export const appsTabs = () => (S.pages || []).filter((p) => p.place === "apps");
// A page placed in Settings (place "settings") is a Settings tab of its own before System, at the same kind of address: the page alone.
export const settingsTabs = () => (S.pages || []).filter((p) => p.place === "settings");
export const appsTabOf = (r: HostRoute) => (r.plugin ? (S.pages || []).find((p) => (p.place === "apps" || p.place === "settings") && p.plugin === r.plugin && p.id === r.page) || null : null);
export const appsTabHref = (p: PluginPage) => "#/settings/plugin/" + encodeURIComponent(p.plugin) + "/" + encodeURIComponent(p.id);
export function appsTabSection(p: PluginPage): HTMLElement {
	const e = loaded.get(keyOf(p));
	const plain = (text: string, cls: string) => el("section", { class: "plugin-section", "aria-label": p.label }, el("div", { class: cls }, text));
	if (!e) { void loadPage(p).then(redraw); return plain("Loading…", "muted"); }
	if (!e.mod && !e.error) return plain("Loading…", "muted");
	if (!e.mod) return plain(e.error, "error-line");
	try { return el("section", { class: "plugin-section", "aria-label": p.label }, e.mod.view(contextFor(p))); }
	catch (err) { return plain("The section could not be drawn: " + why(err), "error-line"); }
}
/** Opening a plugin's apps tab: its page loads what it shows again, or loads for the first time. */
export async function loadAppsTab(r: HostRoute) {
	const p = appsTabOf(r);
	if (p) await loadPage(p);
}
/**
 * Deleting one of a plugin's apps from its tab's table: the page's removeApp(ctx, name) when its module has one (Composio removes it at the
 * provider too), and true; false when it has none, so the core's own delete runs.
 */
export function pluginRemovesApp(plugin: string, name: string) {
	const p = appsTabs().find((q) => q.plugin === plugin);
	const e = p ? loaded.get(keyOf(p)) : null;
	if (!e || !e.mod || typeof e.mod.removeApp !== "function") return false;
	// A module written with the SDK gets the name first and plain helpers, since the table calls it from outside the page's components.
	try { return (isSdk(e.mod) ? (e.mod.removeApp as unknown as (n: string, page: unknown) => unknown)(name, pageTools(p!)) : e.mod.removeApp(contextFor(p!), name)) !== false; } catch { return false; }
}

/**
 * What an SDK module's removeApp(name, page) is handed: its plugin, `call(path, {method?, body?})` to its routes (anything but a GET reads its
 * pages' useApi data again), `cached(path)` what a page of it already read with useApi, `confirm` and `closeConfirm`, and `refreshApps()`.
 */
export function pageTools(p: PluginPage) {
	const base = "/api/plugins/" + p.plugin + "/";
	const strip = (path: string) => String(path).replace(/^\/+/, "");
	return Object.freeze({
		plugin: p.plugin,
		call: async (path: string, o: { method?: string; body?: unknown } = {}) => {
			const method = (o.method ?? (o.body === undefined ? "GET" : "POST")).toUpperCase();
			try {
				return await (api as unknown as (path: string, opts?: RequestInit) => Promise<unknown>)(base + strip(path), { method, ...(o.body === undefined ? (method === "POST" ? { body: "{}" } : {}) : { body: JSON.stringify(o.body) }) });
			} finally {
				if (method !== "GET") await queryClient.invalidateQueries({ queryKey: ["pquery", p.plugin], refetchType: "active" }, { throwOnError: false });
			}
		},
		cached: (path: string) => queryClient.getQueryData(["pquery", p.plugin, strip(path)]),
		confirm: (o: unknown) => (ask as (o: unknown) => void)(o),
		closeConfirm: (id: string) => (dismissDialog as (id: string) => boolean)(id),
		refreshApps: async () => { await (loadConnections as () => Promise<void>)(); redraw(); },
	});
}

// A plugin's section on Home (place "home", a group of Needs you after the core's) or in each persona's chat (place "chat", above the thread):
// its module's view(ctx) is drawn under the page's label, with ctx.persona the chat's persona. A view that returns null draws nothing, so a
// section shows only when it has something to say. The module is imported the first time either is drawn; loadPluginSections runs its load(ctx).
const sectionPages = (place: string) => (S.pages || []).filter((p) => p.place === place && !p.query);
export function pluginSections(place: "home" | "chat", persona: string | null = null): HTMLElement[] {
	const out: HTMLElement[] = [];
	for (const p of sectionPages(place)) {
		const e = loaded.get(keyOf(p));
		if (!e) { void loadPage(p, persona).then(redraw); continue; }
		// On Home a section is one more group of Needs you, headed like the others; in the chat it is a block above the thread.
		const box = (...kids: unknown[]) => place === "home"
			? el("section", { class: "needs-group plugin-section plugin-home", "aria-label": p.label }, el("div", { class: "group-head" }, el("h3", {}, p.label)), ...kids)
			: el("section", { class: "plugin-section plugin-" + place, "aria-label": p.label }, el("h2", {}, p.label), ...kids);
		if (!e.mod) { if (e.error) out.push(box(el("div", { class: "error-line" }, e.error))); continue; }
		try {
			const v = e.mod.view(contextFor(p, persona));
			if (v) out.push(box(v));
		} catch (err) {
			out.push(box(el("div", { class: "error-line" }, "The section could not be drawn: " + why(err))));
		}
	}
	return out;
}
/** Opening Home or a chat: each section there loads what it shows (and is imported, the first time). */
export async function loadPluginSections(place: "home" | "chat", persona: string | null = null) {
	await Promise.all(sectionPages(place).map((p) => loadPage(p, persona)));
}

/** What the controller (web/app/controller.ts) calls through late.js: the host's side of an address change, a hidden tab and the Escape key. */
export const pluginHost = {
	leave: leavePluginPages,
	loadPage: loadPluginPage,
	loadAppsTab,
	loadSections: loadPluginSections,
	back: pluginBack,
	escape: pluginEscape,
	event: pluginEvent,
	hidden: pluginsHidden,
};
