// The shell: the rail of places, the pane beside it, the top bar, the banners and the token gate (ui.md, The shell). The pages draw
// the rest: each frame (store.ts) names the page, and a plugin's page is its module's DOM, placed with <Legacy>.
import { useEffect, useRef, useState, type AnchorHTMLAttributes } from "react";
import { ask, faceOf, forget, houseMood, inSettings, modelWords, countedOnHome, needsYou, ownerOf, pageHref, pageOf, plural, pluginWide, sidebarPages, stateOf, unreadMessages, unreadNotices, who, type Route } from "../lib/index.ts";
import { Navigation, BotLinks } from "./Navigation.tsx";
import { Slot } from "../plugins/Slot.tsx";
import { Avatar, Unread } from "./Avatar.tsx";
import { Icon } from "./Icon.tsx";
import { DomHost } from "./DomHost.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Pill } from "../ui/Pill.tsx";
import { usePageEnter } from "../ui/motion.ts";
import { useFrame, type Frame, type Pane } from "./store.ts";
import { pageParts } from "../pages.tsx";
import { useHouse, useModel, usePersonas, useStatus, type House } from "../data/queries.ts";
import { ui, useConnection, useUi } from "../state/ui.ts";
import { pageInfo, pluginView, sdkModuleOf } from "../plugins/host.ts";
import { SdkPage } from "../plugins/sdk.tsx";
import { pluginViewParts } from "../plugins/View.tsx";
import { FeedNav } from "../feed/Feed.tsx";
import { Swarm } from "../ui/Bot.tsx";
import { SettingsNav } from "../settings/Settings.tsx";

function skipToPage() {
	const main = document.querySelector<HTMLElement>("#app .col main");
	if (!main) return;
	main.tabIndex = -1;
	main.focus();
}

export function Shell() {
	const frame = useFrame();
	// Each new page settles into the sheet (web/ui/motion.ts). A plugin page's own path (a task opened on the Board) is the same page.
	usePageEnter(frame && frame.signedIn ? JSON.stringify({ ...frame.r, path: undefined }) : "");
	if (!frame) return null;
	if (!frame.signedIn) return <Gate msg={frame.msg} signIn={frame.signIn} />;
	const { r, pane, menuOpen, setMenu } = frame;
	const drawer = menuOpen && pane !== null && r.view !== "bots";
	const declared = frame.page && frame.page.kind === "plugin" ? pageOf(r) : null;
	const page = frame.page && frame.page.kind !== "plugin" ? pageParts(frame.page) : declared && declared.query ? pluginViewParts(declared, (r as Route & { path?: string[] }).path || []) : null;
	return (
		<div id="app" className={"v-" + r.view + (pane ? " has-pane" : "") + (drawer ? " menu-open" : "")}>
			{/* First in the page, seen when it has the focus: past the rail and the list, to the page itself. A link would change the address. */}
			<button className="skip" onClick={skipToPage}>Skip to the page</button>
			<Side r={r} pane={pane} />
			{drawer ? <button className="scrim" aria-label="Close the menu" onClick={() => setMenu(false)} /> : null}
			<div className="col">
				<Top r={r} pane={pane} menuOpen={menuOpen} setMenu={setMenu} />
				<Slot place="navigation" menu="banner" />
				{page ? (
					<>
						{page.bar}
						<Update r={r} />
						<Health r={r} />
						{page.main}
					</>
				) : (
					<PluginPage r={r} />
				)}
			</div>
			<Dialog />
		</div>
	);
}

/** A plugin's page is its module's DOM (web/plugins/host.ts): its bar and its main, placed as the bar and the page are, so the page's CSS sees them as siblings. */
function PluginPage({ r }: { r: Route }) {
	useUi(); // the host draws its page again through redraw()
	usePersonas(); // a page's badge and label
	// A page written with the SDK is a React component: drawn here with where it is, and the banners it places under its bar.
	const sdk = sdkModuleOf(r);
	const p = pageOf(r);
	if (sdk && p) return <SdkPage mod={sdk as never} info={pageInfo(p)} banners={<><Update r={r} /><Health r={r} /></>} />;
	const plugin = pluginView(r);
	return (
		<DomHost nodes={[plugin.bar ?? null, null, plugin]}>
			<Update r={r} />
			<Health r={r} />
		</DomHost>
	);
}

// What the bots have unread, as the rail counts it: the same numbers as their rows. A question that waits keeps a count after its chat was opened.
const unreadOf = (h: House, id: string, unread: number) => Math.max(unread, h.surfaces.filter((x) => x.persona === id).length);
const unreadBots = (h: House) => h.personas.reduce((n, p) => n + unreadOf(h, p.id, p.unread), 0);

function Place({ href, name, ic, on, n = 0, dot = false, says, drag }: { drag: AnchorHTMLAttributes<HTMLAnchorElement>; href: string; name: string; ic: string; on: boolean; n?: number; dot?: boolean; says?: string | null }) {
	// The word comes first, so it is what a screen reader and a search read; the icon is drawn above it (pages.css).
	return (
		<a {...drag} href={href} className={on ? "on" : ""} aria-label={says || undefined} title={says || name} aria-current={on ? "page" : undefined}>
			<span className="w">{name}</span>
			<span className="ic">
				<Icon name={ic} size={21} />
				{n ? <span key={n} className="n hot">{n > 99 ? "99+" : String(n)}</span> : dot ? <span className="n dot" /> : null}
			</span>
		</a>
	);
}

function Rail({ r }: { r: Route }) {
	// The counts follow their queries: a Dismiss, a card answered or a question closed redraws the rail at once.
	const h = useHouse();
	const waiting = needsYou();
	const notices = unreadNotices().length;
	const bots = unreadBots(h);
	// One number says what needs the owner, on Home, where all of it is listed; the tab's title and the Dock say the same one.
	useEffect(() => { document.title = waiting ? "(" + waiting + ") Bots" : "Bots"; }, [waiting]);
	const house = houseMood();
	const places = [
		{ id: "home", href: "#/", name: "Home", ic: "home", on: r.view === "home", n: waiting, dot: notices > 0, says: waiting || notices ? "Home" + (waiting ? ", " + waiting + (waiting === 1 ? " needs you" : " need you") : "") + (notices ? ", " + plural(notices, "notice") : "") : null },
		{ id: "approvals", href: "#/approvals", name: "Approvals", ic: "approvals", on: r.view === "approvals" },
		{ id: "bots", href: "#/bots", name: "Bots", ic: "bots", on: r.view === "bots" || r.view === "persona" || r.view === "setup", dot: bots > 0, says: bots ? "Bots, " + plural(bots, "unread message") : null },
		{ id: "feed", href: "#/feed", name: "Activity", ic: "activity", on: r.view === "feed" || r.view === "run" },
		{ id: "search", href: "#/search", name: "Search", ic: "search", on: r.view === "search" },
		...sidebarPages().map((p) => ({
			id: p.plugin + "/" + p.id, href: p.alias ? "#/" + p.alias : pageHref(p), name: p.label, ic: p.icon || "page",
			on: r.view === "plugin" && r.plugin === p.plugin && r.page === p.id, n: countedOnHome(p) ? 0 : p.badge || 0, says: p.badge ? p.label + ", " + p.badge + " for you" : null,
		})),
		{ id: "settings", href: "#/settings", name: "Settings", ic: "settings", on: inSettings(r) },
	];
	return (
		<div className="rail">
			<a href="#/" className="rail-mark" aria-label="Bots, home" title="Bots"><Swarm mood={house.mood} busy={house.busy} live label="" /></a>
			<nav className="rail-nav" aria-label="Places">
				<Pill />
				<Navigation menu="places" items={places}>{(rows, attrs, control) => <>
					{rows.map(({ id, ...place }) => <Place key={id} {...place} drag={attrs(id)} />)}
					{control}
				</>}</Navigation>
			</nav>
		</div>
	);
}

// The foot shows the model's id; its hover names the host it runs on too.
function modelTitle(m: { id: string; base_url: string }) {
	try {
		return m.id + " on " + new URL(m.base_url).host + " · Model settings";
	} catch {
		return m.id + " · Model settings";
	}
}

function Foot() {
	const st = useStatus();
	const model = useModel();
	const conn = useConnection();
	const busy = st ? st.running.length : 0;
	// Lost: the last status stays in the cache for the pages, and the foot says the page is reconnecting.
	const cls = "foot-state" + (conn === "down" ? " down" : !st || st.model === "checking" ? "" : st.model === "ok" ? " ok" : " down");
	const words = conn === "down" ? "Reconnecting…" : !st ? "Connecting…" : st.model === "ok" ? "Model ready" + (busy ? " · " + busy + " working" : "") : st.model === "checking" ? "Checking the model…" : modelWords(st).title;
	return (
		<div className="foot">
			<div className={cls}>{words}</div>
			{st && st.model_configured !== false && model && model.id ? <a className="foot-model" href="#/settings/model" title={modelTitle(model)}>{model.id}</a> : null}
			<div>
				<button onClick={() => ask({ title: "Forget the token?", body: "This browser asks for it again next time.", confirm: "Forget token", danger: true, run: forget })}>Forget token</button>
			</div>
		</div>
	);
}

function Side({ r, pane }: { r: Route; pane: Pane }) {
	return (
		<aside className="side" aria-label="Navigation">
			<Rail r={r} />
			{pane && <div className="pane">
				{pane === "bots" ? <BotsPane r={r} /> : (
					<>
						<div className="brand">{pane === "feed" ? <a className="pane-h" href="#/feed">Activity</a> : <span className="pane-h">Settings</span>}</div>
						{pane === "feed" ? <FeedNav /> : <SettingsNav />}
					</>
				)}
				<Foot />
			</div>}
		</aside>
	);
}

function BotsPane({ r }: { r: Route }) {
	const h = useHouse();
	return (
		<BotLinks house={h}>{(rows, attrs, control) => <>
			<div className="brand">
				<a className="pane-h" href="#/bots">Bots</a>
				{control}
				<a href="#/" className="iconbtn" title="New message" aria-label="New message"><Icon name="compose" size={18} /></a>
			</div>
			<div className="who" role="list" aria-label="Bots">
				<Pill />
				{rows.map(({ id, name, persona: p }) => {
					const link = { href: "#/p/" + encodeURIComponent(id), ...attrs(id) };
					if (!p) return (
						<a key={id} {...link} className={r.id === id ? "on" : ""}>
							<Avatar id={id} state="failed" live />
							<span className="txt"><span className="name">{id}</span><span className="state hot">persona.md has an error</span></span>
							<Unread n={unreadMessages().filter((m) => ownerOf(m) === id).length} />
						</a>
					);
					const st = stateOf(p);
					const face = faceOf(p, unreadOf(h, p.id, p.unread));
					return (
						<a key={id} {...link} className={r.id === p.id ? "on" : ""}>
							<Avatar id={p.id} state={face} live />
							<span className="txt"><span className="name">{name}</span><span className={"state" + (st.hot ? " hot" : "")}>{st.text}</span></span>
							<Unread n={unreadOf(h, p.id, p.unread)} />
						</a>
					);
				})}
			</div>
		</>}</BotLinks>
	);
}

const TITLES: Record<string, string> = { home: "Home", approvals: "Approvals", bots: "Bots", feed: "Activity", runs: "Runs", run: "Run", search: "Search", settings: "Settings" };

function Top({ r, pane, menuOpen, setMenu }: { r: Route; pane: Pane; menuOpen: boolean; setMenu(open: boolean): void }) {
	usePersonas();
	let title = TITLES[r.view] || "";
	if (inSettings(r)) title = "Settings";
	if (r.view === "plugin") title = (pageOf(r) || { label: "" }).label;
	const inBot = r.view === "persona" || r.view === "setup";
	if (inBot) title = who(r.id!);
	// A phone's top bar: back to the list from a bot, search, which the tab bar has no room for, and the menu where the place has a pane
	// (the Bots page is its own list, so it has none). A spacer on the left keeps the title centred.
	const menu = pane !== null && r.view !== "bots";
	const spacer = <span className="iconbtn" aria-hidden="true" />;
	return (
		<header className="top">
			{inBot ? (
				<a href={r.view === "setup" ? "#/p/" + encodeURIComponent(r.id!) : "#/bots"} className="iconbtn" aria-label={r.view === "setup" ? "Back to the chat" : "All bots"}><Icon name="back" size={20} /></a>
			) : spacer}
			{menu ? spacer : null}
			<div className="title">{inBot ? <Avatar id={r.id!} size="sm" /> : null}<span>{title}</span></div>
			{r.view === "search" ? spacer : <a href="#/search" className="iconbtn" aria-label="Search"><Icon name="search" size={19} /></a>}
			{menu ? <button className="iconbtn menu-btn" aria-label="Menu" aria-expanded={menuOpen ? "true" : "false"} onClick={() => setMenu(!menuOpen)}><Icon name="menu" size={20} /></button> : null}
		</header>
	);
}

// The banners' class names the page, so they line up with that page's own column.
const column = (r: Route) => (r.view === "home" ? " at-home" : pluginWide(r) ? " at-wide" : "");

// While the model does not answer: one link to the Model tab, which says the same in its State row and so draws no banner.
function Health({ r }: { r: Route }) {
	const st = useStatus();
	if (!st || st.model !== "unreachable") return null;
	if (r.view === "settings" && r.tab === "model") return null;
	// Home has the whole step in place of its composer (FirstModel).
	if (r.view === "home" && st.model_configured === false) return null;
	const waiting = st.pending.length ? " · " + st.pending.length + " waiting" : "";
	const running = st.running.length ? " · " + st.running.length + " still running" : "";
	const words = modelWords(st);
	return (
		<div className={"health" + column(r)} role="status">
			<a className="health-in" href="#/settings/model">
				<span className="line">{words.line + waiting + running}</span>
				{st.model_error ? <span className="why">{words.why}</span> : null}
				<span className="go">Model settings</span>
			</a>
		</div>
	);
}

// After an update the page still runs the old code: say so and offer Reload (the controller reloads a page no one is looking at by itself).
function Update({ r }: { r: Route }) {
	useUi();
	useStatus(); // the status that names new page code is what sets ui.stale
	if (!ui.stale) return null;
	return (
		<div className={"health update" + column(r)} role="status">
			<button className="health-in" type="button" onClick={() => location.reload()}>
				<span className="line">bots was updated</span>
				<span className="why">This page still runs the version from before.</span>
				<span className="go">Reload</span>
			</button>
		</div>
	);
}

function Gate({ msg, signIn }: { msg: string | null; signIn: Extract<Frame, { signedIn: false }>["signIn"] }) {
	const input = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const go = async () => {
		if (busy) return;
		setBusy(true);
		try {
			await signIn(input.current?.value ?? "");
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="gate">
			<h1>Bots</h1>
			<p className="muted">
				On the computer bots runs on, type <span className="mono">bots open</span> in Terminal to sign in, or paste the token from <span className="mono">~/.config/bots/token</span>. This browser keeps it.
			</p>
			<div className="field">
				<input ref={input} type="password" placeholder="token" autoComplete="off" autoFocus aria-label="Token" onKeyDown={(e) => { if (e.key === "Enter") void go(); }} />
				<button className="btn primary" onClick={() => void go()}>Open</button>
			</div>
			{msg ? <div className="error-line">{msg}</div> : null}
		</div>
	);
}
