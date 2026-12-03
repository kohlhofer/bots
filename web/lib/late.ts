// The calls that point up the page, filled in at its start: redraw() and forget() (the controller's, web/app/controller.ts), the page's own
// Escape (web/ui/escape.ts), the plugins' host (web/plugins/host.ts), and the id to focus after the next draw (a page asks, render takes).
// Every module below the controller draws and forgets through these, so none imports the one above it.

type Render = (stick?: unknown, msg?: string | null) => void;
let paint: Render = () => {};
let drop: () => void = () => {};
export function rerender(stick?: unknown, msg?: string | null) { return paint(stick, msg); }
export function dropToken() { return drop(); }
export function wire(r: Render, f: () => void) { paint = r; drop = f; }

let pageEscape: (() => boolean) | null = null;
export function setPageEscape(fn: () => boolean) { pageEscape = fn; }
/** Escape on a React page: true when it closed what that page had open. */
export function escapePage() { return pageEscape ? pageEscape() : false; }

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Host = { leave(r: any): void; loadPage(r: any): Promise<void>; loadAppsTab(r: any): Promise<void>; loadSections(place: string, persona?: string | null): Promise<void>; back(r: any): void; escape(r: any): boolean; event(ev: any): void; hidden(): void };
const NO_HOST: Host = { leave() {}, async loadPage() {}, async loadAppsTab() {}, async loadSections() {}, back() {}, escape: () => false, event() {}, hidden() {} };
let host: Host = NO_HOST;
/** The plugins' host: until the page sets it, no plugin page loads and each call does nothing. */
export function setPluginHost(h: Host | null) { host = h || NO_HOST; }
export function pluginHost() { return host; }

let focusNext: string | null = null;
export function takeFocusNext() { const id = focusNext; focusNext = null; return id; }
export function focusOnRender(id: string) { focusNext = id; }
