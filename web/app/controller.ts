// The page's controller: the page an address names, the token gate and sign-in link, Escape, the phone's drawer, the stale-build reload and
// the page's title. It paints the frame (the shell's place and page, web/shell/store.ts) when the address, the drawer or the sign-in changes;
// the pages load and draw their own data (web/data/queries.ts), and redraw() draws what reads the page's own state (web/state/ui.ts).
// Importing this module starts the page: it is the one with effects of its own.
import { escapePage, pluginHost, takeFocusNext, wire } from "../lib/late.ts";
import { changed, draft, editing, picked, ui } from "../state/ui.ts";
import { QK, queryClient, S, signInsDone, soon } from "../data/server.ts";
import { FETCH } from "../data/queries.ts";
import { clearSecretFields } from "../lib/conn.ts";
import { closeDialog, dialogOpen } from "../lib/dialog.ts";
import { inSettings, keepBottom, route, scrollPage, toBottom } from "../lib/router.ts";
import * as net from "../lib/net.ts";
import { forget, setPluginEvents, stream } from "../lib/events.ts";
import { passedHere } from "../lib/messages.ts";
import { focusComposer, keepReplyFor, takeScrollTarget } from "../lib/chat.ts";
import * as chat from "../lib/chat.ts";
import type { Route } from "../lib/types.ts";
import { paint, type Pane } from "../shell/store.ts";
import type { Page } from "../pages.tsx";

const { api, setToken, signInFromLink, TOKEN_KEY } = net;
const tokenNow = () => net.token;
const replyNow = () => chat.reply;

// The one place the late binding is filled in: everything below draws and forgets through these.
wire(redraw, forget);
setPluginEvents((ev) => pluginHost().event(ev));

try { setToken(localStorage.getItem(TOKEN_KEY) || ""); } catch { /* no storage */ }

// ---- the page for an address ----

/** Which list the pane beside the rail shows: the bots beside a chat and in the Bots place, the kinds of activity, the sections in Settings. */
const paneOf = (r: Route): Pane => (r.view === "bots" || r.view === "persona" || r.view === "setup" ? "bots" : inSettings(r) ? "settings" : r.view === "feed" || r.view === "run" ? "feed" : null);

function pageOf(r: Route): Page {
	if (r.view === "persona") return { kind: "chat", id: r.id! };
	if (r.view === "setup") return { kind: "setup", id: r.id!, tab: r.tab || "overview" } as Page;
	if (r.view === "approvals") return { kind: "approvals" };
	if (inSettings(r)) return { kind: "settings" } as Page;
	if (r.view === "plugin") return { kind: "plugin" } as Page;
	if (r.view === "run") return { kind: "run", id: r.id! };
	if (r.view === "feed" && r.kind === "runs") return { kind: "runs" };
	if (r.view === "feed") return { kind: "feed" };
	if (r.view === "search") return { kind: "search", q: r.q || "" };
	if (r.view === "bots") return { kind: "bots" };
	return { kind: "home" };
}

// ---- the phone's drawer: the pane opens over the page from the right; a new place, the scrim or Escape closes it ----
let menuOpen = false;
function setMenu(open: boolean) {
	menuOpen = open;
	redraw();
	if (open) (document.querySelector(".side .pane a") as HTMLElement | null)?.focus();
}

// ---- after an update ----
// bots restarted on new page code while this page kept the old code (ui.stale, noteBuild in web/data/queries.ts). A page no one is looking at, with nothing
// typed, nothing attached, no dialog up and no form being edited (`editing()`: a form joins while open), reloads by itself; one on screen says
// so and offers Reload (the shell's banner).
const typed = (v: unknown): boolean => (typeof v === "string" ? v.trim() !== "" : Array.isArray(v) ? v.some(typed) : v && typeof v === "object" ? Object.values(v).some(typed) : false);
const idle = () => !typed(draft) && !Object.values(picked).some((f) => f.length) && !dialogOpen() && !editing();
function reloadIfAway() {
	if (ui.stale && document.hidden && idle()) location.reload();
}
// The apps as last seen: a read that finds one ready that was not (a sign-in finished in another tab, told by connection.changed or the
// return to this tab) drops its sign-in link.
let appsSeen = S.connections;
// A status read that names new page code (noteBuild) may find the page away.
queryClient.getQueryCache().subscribe((e) => {
	if (e.type !== "updated") return;
	if (e.query.queryKey[0] === QK.status[0]) reloadIfAway();
	if (e.query.queryKey[0] === QK.connections[0] && S.connections !== appsSeen) {
		if (signInsDone(appsSeen, S.connections)) queueMicrotask(() => redraw());
		appsSeen = S.connections;
	}
	// A plugin turned on or off changes what an address names.
	if (e.query.queryKey[0] === QK.personas[0] && painted) queueMicrotask(() => paintFrame());
});

// ---- the token ----
/** What the gate calls with the token typed into it. */
async function signIn(value: string) {
	setToken(String(value || "").trim());
	if (!tokenNow()) return;
	try {
		await api("/api/personas");
		try { localStorage.setItem(TOKEN_KEY, tokenNow()); } catch { /* no storage */ }
		redraw();
		stream();
	} catch (e) {
		setToken("");
		try { localStorage.removeItem(TOKEN_KEY); } catch { /* no storage */ }
		redraw(false, (e as Error).message);
	}
}

/** The frame last painted, as a key: painted again only when the address, the drawer, the sign-in or the gate's line changed. */
let painted = "";
function paintFrame(msg?: string | null) {
	const signedIn = !!tokenNow();
	// The plugins' pages are part of the address: #/board means the Board only once the personas' answer names its page.
	const key = signedIn ? "in " + location.hash + " " + menuOpen + " " + S.pages.map((p) => p.plugin + "/" + p.id + "/" + (p.alias || "")).join(",") : "out " + (msg || "");
	if (key === painted) return;
	painted = key;
	if (!signedIn) { paint({ signedIn: false, msg: msg || null, signIn }); return; }
	const r = route();
	paint({ signedIn: true, r, pane: paneOf(r), page: pageOf(r), menuOpen, setMenu });
}

/**
 * Draws the page: the frame when the address, the drawer or the sign-in changed, and every component that reads the page's own state.
 * `stick` keeps the chat at its end (true: go there). `msg` is the gate's line when there is no token. After it: the focus a page asked for.
 */
export function redraw(stick?: unknown, msg?: string | null) {
	paintFrame(msg);
	if (!tokenNow()) return;
	changed();
	if (stick === true) toBottom();
	// An element the draw no longer has (a row that was dismissed meanwhile) must not cost the focus.
	const next = takeFocusNext();
	const asked = next ? document.getElementById(next) : null;
	if (asked) asked.focus();
}

// ---- arriving at an address ----
/** What the plugins show at an address: a plugin's page, its apps tab, or the sections on Home and in a chat (web/plugins/host.ts). */
async function loadPlugins(r: Route) {
	try {
		if (r.view === "plugin") await pluginHost().loadPage(r);
		if (r.view === "apps") await pluginHost().loadAppsTab(r);
		if (r.view === "home") await pluginHost().loadSections("home");
		if (r.view === "persona") await pluginHost().loadSections("chat", r.id!);
	} catch { /* the page says so */ }
}
// The page the last address showed: a move inside one plugin page (a task opened on the Board) keeps it where it is.
let lastPage = "";
// Counts the arrivals: one that is no longer the last when its plugins have loaded draws nothing, as the newer one draws.
let arrivals = 0;
async function arrive() {
	const n = ++arrivals;
	const was = lastPage;
	const now = route();
	lastPage = now.view === "plugin" ? now.plugin + "/" + now.page : "";
	menuOpen = false;
	closeDialog();
	if (was && was === lastPage) { redraw(); return; }
	// Leaving the MCP & APIs tab empties every secret field it had open (its forms close with the page, web/apps).
	if (now.view !== "apps" || now.plugin) clearSecretFields();
	pluginHost().leave(now);
	if (now.view !== "approvals") { ui.flash = ""; ui.note = ""; ui.cardError = {}; }
	if (!tokenNow()) { redraw(); return; }
	const r = now;
	if (r.view !== "home") passedHere.clear();
	if (r.view === "persona") {
		keepReplyFor(r.id!);
		redraw(true);
		openAtMessage(r.id!);
	} else {
		redraw();
		scrollPage(0);
	}
	// A plugin's page and sections are its module's DOM: the host loads them.
	if (!["plugin", "apps", "home", "persona"].includes(r.view)) return;
	await loadPlugins(r);
	if (n === arrivals) redraw(keepBottom());
}

/** Reached from a link to one message (Home's question rows): the chat opens at it; a reply begun on Home puts the focus in the composer. */
function openAtMessage(id: string) {
	const to = takeScrollTarget();
	const at = to && document.getElementById("m-" + to);
	if (at) at.scrollIntoView({ block: "center" });
	const reply = replyNow();
	if (reply && reply.persona === id) focusComposer();
}

window.addEventListener("hashchange", () => { void arrive(); });
window.addEventListener("pagehide", clearSecretFields);
document.addEventListener("visibilitychange", () => {
	if (document.hidden) { pluginHost().hidden(); reloadIfAway(); }
	else if (tokenNow() && route().view === "plugin") pluginHost().back(route());
	// Back from the provider's consent: the connection may have changed meanwhile.
	if (!document.hidden && tokenNow() && ["apps", "setup"].includes(route().view)) soon("connections");
});
// Escape closes one thing, in this order: the dialog, the phone's menu, what a page has open, a plugin page's own.
document.addEventListener("keydown", (e) => {
	if (e.key !== "Escape") return;
	if (closeDialog()) return;
	if (menuOpen) { setMenu(false); return; }
	if (escapePage()) return;
	if (!e.defaultPrevented) pluginHost().escape(route());
});

// ---- the start ----
(async () => {
	const signin = await signInFromLink(location.hash, (h: string) => history.replaceState(null, "", h)).catch(() => ({ error: "The sign-in link did not work. Run bots open again, or paste the token." }));
	const got = signin && "token" in signin ? signin.token : null;
	const refused = signin && "error" in signin ? signin.error : null;
	if (got) { try { localStorage.setItem(TOKEN_KEY, got); } catch { /* no storage */ } }
	if (!tokenNow()) { redraw(false, refused); return; }
	// The personas first: they say which plugins' pages there are, and so what the address names. The pages load the rest as they mount.
	try { await queryClient.fetchQuery({ queryKey: QK.personas, queryFn: FETCH.personas }); } catch { if (!tokenNow()) return; }
	redraw(route().view === "persona");
	stream();
	await loadPlugins(route());
	if (tokenNow()) redraw(keepBottom());
})();
