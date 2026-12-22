// The plugins' page SDK, version 1 (docs/plugins.md, Pages written with the SDK; PLUGIN_API 10). A plugin's page module imports it by URL,
// `import { h, usePage, useApi, Page } from "/ui/app/sdk-v1.js"`, and default-exports a React component: the page's own React, its data
// cache and its parts, so a plugin's page draws and updates like the core's. ui/app/sdk-v1.js is a static file (web/public/) that hands out
// this object, which the bundle puts on globalThis before any plugin module is imported: one React, one cache. Version 1 only ever adds.
import { Component, createContext, createElement, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { queryClient } from "../data/cache.ts";
import { usePersonas } from "../data/queries.ts";
import { api } from "../lib/net.ts";
import { ask, dismissDialog } from "../lib/dialog.ts";
import { loadConnections } from "../data/server.ts";
import { hue, who } from "../lib/people.ts";
import { plural } from "../lib/status.ts";
import { Avatar } from "../shell/Avatar.tsx";
import { Icon } from "../shell/Icon.tsx";
import { Bar } from "../ui/Card.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { Time } from "../ui/Time.tsx";
import { useEscape as useShellEscape } from "../ui/escape.ts";
import { CardView } from "../blocks/Block.tsx";
import { runAction } from "../data/queries.ts";
import { listen } from "./bus.ts";
import { pageTools } from "./host.ts";
import { signal as makeSignal } from "../state/ui.ts";
import type { PluginView } from "../../src/block.ts";
import "../blocks/blocks.css";

/** Where a page is drawn: its plugin and page, the chat's persona for a section (null elsewhere), the rest of its address, and its links. */
export type PageInfo = {
	readonly plugin: string;
	readonly page: string;
	readonly label: string;
	readonly persona: string | null;
	readonly path: readonly string[];
	/** The page's own address with more of the path: href("t1") is #/<alias or page>/t1; href() the page itself. */
	href(...parts: unknown[]): string;
};

export const PageContext = createContext<PageInfo | null>(null);
/** The shell's banners (an update waiting, the model down), which a sidebar page draws between its bar and its main, as the core's do. */
export const BannerContext = createContext<ReactNode>(null);

/** Where this page is drawn. */
export function usePage(): PageInfo {
	const p = useContext(PageContext);
	if (!p) throw new Error("usePage() is for a plugin's page, drawn by the host");
	return p;
}

const base = (plugin: string) => "/api/plugins/" + plugin + "/";
const strip = (path: string) => String(path).replace(/^\/+/, "");

/**
 * GET of one of the plugin's own routes (`/api/plugins/<plugin>/<path>`), kept in the page's cache: read when a component first shows it and
 * again each time the page opens, on each of the plugin's own events, and after call() changed something. `data` is undefined until it answered.
 */
export function useApi<T = unknown>(path: string, o: { enabled?: boolean } = {}) {
	const { plugin } = usePage();
	const q = useQuery<T>({ queryKey: ["pquery", plugin, strip(path)], queryFn: () => api(base(plugin) + strip(path)), enabled: o.enabled !== false, refetchOnMount: "always" }, queryClient);
	return { data: q.data, error: q.error ? (q.error as Error).message : "", ready: q.data !== undefined, reload: () => q.refetch() };
}

/** A call to one of the plugin's own routes; a POST's body is sent as JSON. Anything but a GET reads the page's useApi data again after. */
export function useCall() {
	const { plugin } = usePage();
	return useCallback(async (path: string, o: { method?: string; body?: unknown } = {}) => {
		const method = (o.method ?? (o.body === undefined ? "GET" : "POST")).toUpperCase();
		try {
			return await api(base(plugin) + strip(path), { method, ...(o.body === undefined ? (method === "POST" ? { body: "{}" } : {}) : { body: JSON.stringify(o.body) }) });
		} finally {
			if (method !== "GET") await queryClient.invalidateQueries({ queryKey: ["pquery", plugin], refetchType: "active" }, { throwOnError: false });
		}
	}, [plugin]);
}

/** Each of the plugin's own events (`HouseEnv.emit`), the type without the plugin's name. useApi data is read again on them anyway. */
export function useEvent(fn: (ev: { type: string; data: unknown }) => void) {
	const { plugin } = usePage();
	const ref = useRef(fn);
	ref.current = fn;
	useEffect(() => listen(plugin, (ev) => ref.current(ev)), [plugin]);
}

/** The plugin's socket: a fresh single-use ticket, then where to open it (the token never goes in a URL). */
export function useSocket() {
	const { plugin } = usePage();
	return useCallback(async () => {
		const t = await api(base(plugin) + "socket/ticket", { method: "POST" });
		return { url: (location.protocol === "https:" ? "wss://" : "ws://") + location.host + base(plugin) + "socket", protocols: ["bots-plugin", "ticket." + t.ticket] };
	}, [plugin]);
}

/** The house's owner and personas (each `{id, name, tools}`), kept current as the page's own are. */
export function useHouse() {
	const p = usePersonas();
	return useMemo(() => ({
		owner: { id: p.owner.id, name: p.owner.name },
		personas: p.personas.map((x) => ({ id: x.id, name: who(x.id), tools: [...(((x.bots as { tools?: string[] } | undefined)?.tools) ?? [])] })),
	}), [p]);
}

/** While `active`, Escape calls `close` (after the page's dialog and menu): for a panel or form the page opened. */
export const useEscape = (active: boolean, close: () => void) => useShellEscape(active, 2, close);

/** The page's own dialog: `{title, body, confirm, cancel, danger, run}` asks first; what run throws is shown in it. */
/** With `link: {href, label}`, `after` and `onCancel` it holds a step in another tab (a sign-in) until closeConfirm(id) or the next step under the same id. */
export const confirm = (o: { id?: string; title: string; body?: string | string[]; confirm?: string; cancel?: string | null; danger?: boolean; run?: () => unknown; link?: { href: string; label: string }; after?: string; onCancel?: () => unknown }) => ask(o as never);
export const closeConfirm = (id: string) => dismissDialog(id);
/**
 * State a page keeps outside its components (a module's engine: a microphone, a socket): `bump()` after a change draws every component that
 * called `use()`, before bump returns, so what the engine changed is on the page at once.
 */
export const signal = () => makeSignal();

/**
 * The plugin's routes, socket and files for code outside a component (a module's engine, a timer): `call(path, {method?, body?})`, `cached(path)`
 * (what a page read with useApi), `socket()` (a fresh ticket, then where to open it) and `file(name)` (a URL in the plugin's ui folder).
 */
export function tools(plugin: string) {
	const t = pageTools({ plugin } as never);
	return Object.freeze({
		...t,
		socket: async () => {
			const r = (await t.call("socket/ticket", { method: "POST" })) as { ticket: string };
			return { url: (location.protocol === "https:" ? "wss://" : "ws://") + location.host + base(plugin) + "socket", protocols: ["bots-plugin", "ticket." + r.ticket] };
		},
		file: (name: string) => "/ui/plugins/" + plugin + "/" + name,
	});
}

/** The apps table of a Settings tab read again, for a page that added or removed one of its plugin's apps. */
export const refreshApps = () => loadConnections();

/** A sidebar page's frame: the bar (title, a line under it, actions at the right), the shell's banners, then the page's main. */
export function Page({ title, line, acts, className, children }: { title: ReactNode; line?: ReactNode; acts?: ReactNode; className?: string; children?: ReactNode }) {
	const banners = useContext(BannerContext);
	return createElement(Fragment, null,
		createElement(Bar, { title, line, acts }),
		banners,
		createElement("main", { className: "plugin-page" + (className ? " " + className : "") }, children));
}

/**
 * A side panel over the page: one thing opened from it (a task on the Board), sliding in from the right on a scrim. It is drawn into the
 * document's body, outside the sheet, so the page's own motion never moves it. The scrim, the close button and Escape call `onClose`;
 * `top` is a line beside the close button. API 15.
 */
export function Panel({ label, top, onClose, children }: { label: string; top?: ReactNode; onClose: () => void; children?: ReactNode }) {
	const box = useRef<HTMLElement>(null);
	useShellEscape(true, 2, onClose);
	// The panel takes the focus when it opens, so Tab and a screen reader start inside it.
	useEffect(() => { box.current?.focus({ preventScroll: true }); }, []);
	return createPortal(
		createElement(Fragment, null,
			createElement("div", { className: "side-scrim", "aria-hidden": "true", onClick: onClose }),
			createElement("aside", { className: "side-panel", role: "dialog", "aria-modal": "true", "aria-label": label, tabIndex: -1, ref: box, "data-keep-scroll": "" },
				createElement("div", { className: "side-head" },
					createElement("div", { className: "side-top" }, top),
					createElement("button", { type: "button", className: "iconbtn", "aria-label": "Close", title: "Close (Esc)", onClick: onClose }, createElement(Icon, { name: "x", size: 18 }))),
				createElement("div", { className: "side-body" }, children))),
		document.body);
}

/** A declarative view's Card (the same parts as a view page: docs/plugins.md, Declarative pages), its Buttons running the plugin's actions. */
export function ViewCard({ view }: { view: PluginView }) {
	const p = usePage();
	if (!view) return null;
	return createElement("div", { className: "bk pv" }, createElement(CardView, { card: view, label: p.label, act: (b) => runAction(p.plugin, b, p.persona, p.path) }));
}

/** What the SDK hands a page: React's own pieces, the page's hooks and parts. Frozen; version 1 only ever adds. */
export const SDK_V1 = Object.freeze({
	version: 1,
	// React, the page's own instance: h is createElement, so a page needs no build step.
	h: createElement, Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext, createContext,
	// Where the page is and what it reads.
	usePage, useApi, useCall, useEvent, useSocket, useHouse, useEscape, confirm, closeConfirm, refreshApps, signal, tools,
	// How the page names and draws things.
	who, hue, plural, Page, Panel, Bar, Avatar, Icon, Markdown, Time, ViewCard,
});

/** A page's component that throws is its own trouble: the page says so in one line, and the rest of the shell goes on. */
export class PageBoundary extends Component<{ label: string; fallback?: ReactNode; children?: ReactNode }, { err: string }> {
	state = { err: "" };
	static getDerivedStateFromError(e: unknown) { return { err: (e as Error)?.message || String(e) }; }
	componentDidCatch(_e: unknown, _i: ErrorInfo) { /* shown in place */ }
	render() {
		if (this.state.err) return this.props.fallback ?? createElement("div", { className: "error-line" }, this.props.label + " could not be drawn: " + this.state.err);
		return this.props.children;
	}
}

/** A plugin page module written with the SDK: `sdk = 1` and a default component. */
export type SdkModule = { sdk: 1; default: () => ReactNode; wide?: boolean };
export const isSdkModule = (m: unknown): m is SdkModule => !!m && (m as SdkModule).sdk === 1 && typeof (m as SdkModule).default === "function";

/** Draws an SDK page's component where the host puts it, with where it is and the shell's banners. */
export function SdkPage({ mod, info, banners }: { mod: SdkModule; info: PageInfo; banners?: ReactNode }) {
	return createElement(PageContext.Provider, { value: info },
		createElement(BannerContext.Provider, { value: banners ?? null },
			createElement(PageBoundary, { label: info.label }, createElement(mod.default))));
}

// The SDK where sdk-v1.js finds it: set once, when the bundle loads, before any plugin module is imported.
(globalThis as Record<string, unknown>).__bots_sdk_v1 = SDK_V1;
