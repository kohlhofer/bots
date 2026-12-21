// The Settings page: what this house runs with, and the part of it that is safe to change from here. The model, with a button that asks its
// server now; your name and the limits; the plugins the house lists, what each tool says it does, whether it works here and who uses it; who
// can open this page; updates, notifications on this device, and a few facts about this computer. The MCP & APIs tab and a plugin's apps tab
// are web/apps; a plugin's own page placed in Settings is its module's (web/plugins/host.ts), drawn inside this one.
// A change is not written when you save it: the server keeps it beside bots.yaml with the exact difference, and only "Apply and restart"
// writes the file and restarts bots. Every question the server can answer is answered by the server; this page only asks and shows the answer.
// The page's own state (the open form, a plugin being added, an apply on its way, an update, a check) lives in SettingsMain, which stays
// mounted while Settings is open, and reaches its sections through a context.
import { createContext, useContext, useEffect, useReducer, useRef, type ReactNode } from "react";
import { api, appsTabHref, appsTabOf, appsTabs, appsTabSection, clock, hue, kTokens, loadSettings, OWN_VIEW_TABS, route, S, settingsTabs, usdWords, useWords, who, type Route } from "../lib/index.ts";
import { AppsSection, PluginAppsSection } from "../apps/Apps.tsx";
import { DomHost } from "../shell/DomHost.tsx";
import { PluginViewBody } from "../plugins/View.tsx";
import { SdkPage } from "../plugins/sdk.tsx";
import { pageInfo, sdkModuleFor } from "../plugins/host.ts";
import { Disclose } from "../ui/Disclose.tsx";
import { Pill } from "../ui/Pill.tsx";
import { render } from "../ui/rerender.ts";
import { useHouse, useSettings } from "../data/queries.ts";
import { useEditing, useUi as usePageUi } from "../state/ui.ts";
import { ABOUT_LINE, AboutSection } from "./About.tsx";
import { DevicesSection } from "./Devices.tsx";
import { Slot } from "../plugins/Slot.tsx";
import { REVIEW_LINE, ReviewCards } from "./Review.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
/** What the server says (src/settings.ts and its routes): the page reads it as it comes, and the page's tests hold it to its shapes. */
type Json = any;
type Value = string | boolean | undefined;
type Form = Record<string, Value>;

const settingsOf = () => (S as unknown as { settings?: Json }).settings as Json | undefined;
const setSettings = (d: Json) => { Object.assign(S, { settings: d }); };
const post = (path: string, body: object) => api(path, { method: "POST", body: JSON.stringify(body) }) as Promise<Json>;
const reload = async () => { await loadSettings(); render(); };
type Err = Error & { data?: Json };

// ---- small pieces ----

const Sub = ({ children, tone }: { children: ReactNode; tone?: string }) => <span className={"sub" + (tone ? " tone-" + tone : "")}>{children}</span>;
const Mono = ({ children }: { children: ReactNode }) => <span className="mono">{children}</span>;
const Help = ({ children }: { children: ReactNode }) => <span className="sub">{children}</span>;
/** A labelled row: its name at the left, what it holds at the right. */
const Row = ({ k, children }: { k: ReactNode; children?: ReactNode }) => <div className="set-row"><div className="k">{k}</div><div className="v">{children}</div></div>;
/** A section's head inside a card: the first one is the card's own title. */
const Head = ({ title, aside }: { title: string; aside?: ReactNode }) => <div className="set-card-h"><h2>{title}</h2>{aside || null}</div>;
/** A titled card, its parts as children; nothing at all when it has none. */
const CardOf = ({ label, children }: { label: string; children: ReactNode }) => <section className="set-card" aria-label={label}>{children}</section>;
const plural = (n: number, w: string) => n + " " + w + (n === 1 ? "" : "s");
const list = (names: string[]) => (names.length < 3 ? names.join(" and ") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const fieldKey = (k: string) => "settings:" + k;

// A change of the page's state draws the page once more after it, as redraw() does for every page, so the shell around it (the
// pane's marks, the title count) and this page agree; changes made together are drawn once.
let redrawQueued = false;
const redraw = () => {
	if (redrawQueued) return;
	redrawQueued = true;
	queueMicrotask(() => { redrawQueued = false; render(); });
};

/** State a component keeps across renders and reads after an await: set merges a patch and draws again; ref.current is always the latest. */
function useStore<T extends object>(init: () => T): [T, (patch: Partial<T> | ((s: T) => Partial<T>)) => void, { current: T }] {
	const ref = useRef<T | null>(null);
	if (!ref.current) ref.current = init();
	const [, bump] = useReducer((n: number) => n + 1, 0);
	const set = useRef((patch: Partial<T> | ((s: T) => Partial<T>)) => {
		ref.current = { ...ref.current!, ...(typeof patch === "function" ? patch(ref.current!) : patch) };
		bump();
		redraw();
	}).current;
	return [ref.current, set, ref as { current: T }];
}

// ---- the page's state ----

type Ask = { path: string; body: Json; lost: string[] };
type Ed = { open: string; form: Form; busy: boolean; msg: string; ask: Ask | null; listed: Json[] | null; listMsg: string; listing: boolean; hidden: number; found: Json[] | null; signin: Json | null; signinBusy: boolean };
type Plug = { choice: string; step: "" | "ask" | "looked"; look: Json | null; typed: string; busy: boolean; msg: string; remove: { spec: string; holders: Json[]; lost: string[] } | null; off: { path: string; holders: Json[] } | null; at: string };
type Apply = { confirm: boolean; busy: boolean; msg: string; phase: "" | "restarting" | "slow" | "back" | "written"; said: string; from: string; since: number };
type Upd = { view: Json | null; busy: boolean; msg: string; confirm: string; phase: "" | "updating" | "restarting" | "written" | "back"; said: string; from: string; since: number };
type Check = { busy: boolean; result: Json | null; error: string };

const freshEd = (): Ed => ({ open: "", form: {}, busy: false, msg: "", ask: null, listed: null, listMsg: "", listing: false, hidden: 0, found: null, signin: null, signinBusy: false });
const freshPlug = (): Plug => ({ choice: "", step: "", look: null, typed: "", busy: false, msg: "", remove: null, off: null, at: "" });

/** A timer of the component's own: after(ms, f) runs f once, later, in place of one not yet run; none runs once the component is gone. */
function useTimer() {
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const gone = useRef(false);
	useEffect(() => {
		gone.current = false;
		return () => { gone.current = true; if (timer.current) clearTimeout(timer.current); timer.current = null; };
	}, []);
	return useRef((ms: number, f: () => unknown) => {
		if (gone.current) return;
		if (timer.current) clearTimeout(timer.current);
		timer.current = setTimeout(() => { timer.current = null; void f(); }, ms);
	}).current;
}

/**
 * Waiting for bots to come back from a restart: asks every two seconds, through errors and 503s, while going() holds, until the server answers
 * with a start time other than `from`, the new process; back(d) gets its settings. missed() runs after each answer that is not it.
 */
function useRestartWait() {
	const after = useTimer();
	return (from: string, going: () => boolean, back: (d: Json) => void, missed: () => void) => {
		const ask = async () => {
			if (!going()) return;
			try {
				const d = await api("/api/settings") as Json;
				if (d.computer.started_at !== from) { setSettings(d); back(d); render(); return; }
			} catch { /* still restarting */ }
			missed();
			if (going()) after(2000, ask);
		};
		after(2000, ask);
	};
}

type Ui = ReturnType<typeof useSettingsUi>;
const UiContext = createContext<Ui | null>(null);
const useUi = () => useContext(UiContext)!;

function useSettingsUi() {
	const [ed, setEd, edRef] = useStore<Ed>(freshEd);
	const [plug, setPlug, plugRef] = useStore<Plug>(freshPlug);
	const [apply, setApply, applyRef] = useStore<Apply>(() => ({ confirm: false, busy: false, msg: "", phase: "", said: "", from: "", since: 0 }));
	const [upd, setUpd, updRef] = useStore<Upd>(() => ({ view: null, busy: false, msg: "", confirm: "", phase: "", said: "", from: "", since: 0 }));
	const [check, setCheck, checkRef] = useStore<Check>(() => ({ busy: false, result: null, error: "" }));
	// An open form, or a plugin being added, holds the page from reloading itself after an update (web/app/controller.ts).
	useEditing(!!ed.open || plug.step !== "" || plug.typed.trim() !== "");
	const setForm = (patch: Form) => setEd((s) => ({ form: { ...s.form, ...patch } }));
	const signInLater = useTimer();
	const applyWait = useRestartWait();
	const updWait = useRestartWait();

	// Asks the model's server through the one route that does; the answer is kept and drawn.
	async function checkNow() {
		if (checkRef.current.busy) return;
		setCheck({ busy: true, error: "" });
		try { setCheck({ result: await post("/api/settings/model/check", {}) }); } catch (e) { setCheck({ result: null, error: (e as Error).message }); }
		setCheck({ busy: false });
	}

	// ---- forms ----
	function openForm(which: string) {
		const f = settingsOf()?.edit?.fields;
		let form: Form = {};
		if (f && which === "owner") form = { name: f.owner.explicit || "" };
		else if (f && which === "limits") form = Object.fromEntries(f.limits.map((l: Json) => [l.key, l.file == null ? "" : String(l.file)]));
		else if (f && which.startsWith("plugin:")) {
			const p = (f.plugins || []).find((x: Json) => "plugin:" + x.plugin === which);
			form = p ? Object.fromEntries(p.fields.map((x: Json) => [x.id, x.kind === "yesno" ? (x.file == null ? x.default === true : x.file === true) : x.file == null ? "" : String(x.file)])) : {};
			// A required persona starts on the first one, as its list shows it. A key file is a choice first (none, or the house model's when
			// there is no server of its own) and a file second.
			for (const x of p ? p.fields : []) if (x.kind === "persona" && x.required && !form[x.id] && S.personas.length) form[x.id] = S.personas[0].id;
			for (const x of p ? p.fields : []) if (x.kind === "key_file") { form["pick:" + x.id] = x.file == null ? "none" : "file"; if (x.file == null) form[x.id] = p.plugin + "_key"; }
		}
		setEd({ ...freshEd(), open: which, form });
		if (f && which === "model") { fillModelForm(f.model, modelProvider(f.model)); afterModelOpen(f.model); }
	}
	const closeForm = () => setEd({ open: "", msg: "", ask: null });

	// Stages a change: the server answers with what it staged, or the reason it did not. A refusal that needs a confirmation keeps the form open with the question.
	async function stage(path: string, body: Json) {
		if (edRef.current.busy) return;
		setEd({ busy: true, msg: "" });
		try {
			await post(path, body);
			setEd({ open: "", ask: null });
			await loadSettings();
		} catch (err) {
			const e = err as Err;
			if (e.data && e.data.needs_confirm) setEd({ ask: { path, body, lost: e.data.comments_lost || [] }, msg: "" });
			else { setEd({ msg: e.message }); if (e.data && e.data.stale) await loadSettings(); }
		}
		setEd({ busy: false });
		render();
	}

	// ---- the model form ----
	// The form for one provider: its own fields under their keys (a key file that is not required has a None / In a file choice), and the
	// keys every model has. A provider that is not the entry's starts empty: its fields and the model are chosen anew.
	function fillModelForm(m: Json, prov: Json) {
		const same = m.configured && prov && m.kind === prov.kind;
		const own: Form = { kind: prov ? prov.kind : "openai" };
		for (const x of prov ? prov.fields : []) {
			const v = same && m.values ? m.values[x.key] : null;
			own[x.key] = v == null ? "" : String(v);
			if (x.kind === "file" && !x.required) { own["pick_" + x.key] = v ? "file" : "none"; if (!v) own[x.key] = "model_key"; }
			if (x.kind === "file" && x.required) { own["pick_" + x.key] = "file"; if (!v) own[x.key] = prov.kind + "_key"; }
		}
		const hosted = !!(prov && prov.catalog);
		const win = !same ? (hosted ? "auto" : "131072") : hosted && !m.explicit.includes("context_window") ? "auto" : [98304, 131072, 262144].includes(m.context_window) ? String(m.context_window) : "other";
		const form: Form = same
			? { ...own, id: m.id, thinking: m.thinking, window: win, window_other: String(m.context_window), max_tokens: m.explicit.includes("max_tokens") ? String(m.max_tokens) : "", images: m.images, explicit_max: m.explicit.includes("max_tokens"), explicit_window: m.explicit.includes("context_window") }
			: { ...own, id: "", thinking: "off", window: win, window_other: "", max_tokens: "", images: hosted, explicit_max: !!(m.configured && m.explicit.includes("max_tokens")), explicit_window: !!(m.configured && m.explicit.includes("context_window")) };
		setEd({ form, listed: null, listMsg: "", found: null, signin: null });
	}
	// What the form asks the server for as it opens or changes provider: a hosted provider's models, its sign-in, or the servers on this computer.
	function afterModelOpen(m: Json) {
		const prov = formProvider(m);
		if (!prov) return;
		if (prov.catalog) void listModels();
		if (prov.sign_in) void signIn("status");
		if (prov.kind === "openai" && !(m.configured && m.kind === "openai")) void detectServers();
	}
	const formProvider = (m: Json) => (m.providers || []).find((p: Json) => p.kind === edRef.current.form.kind) || modelProvider(m);
	function switchProvider(m: Json, kind: string) {
		const prov = (m.providers || []).find((p: Json) => p.kind === kind);
		if (!prov) return;
		fillModelForm(m, prov);
		afterModelOpen(m);
	}
	async function detectServers() {
		try { setEd({ found: (await post("/api/settings/model/detect", {})).found || [] }); } catch { setEd({ found: [] }); }
	}
	async function signIn(action: string, extra: Json = {}) {
		const kind = edRef.current.form.kind;
		setEd({ signinBusy: action !== "status" });
		try {
			const r = await post("/api/settings/model/signin", { kind, action, ...extra });
			setEd({ signin: r });
			// The owner opens OpenAI's page from the link the row shows (a page never opens a window itself); this page asks how it went until it is over.
			if (r.state === "waiting" && edRef.current.open === "model") signInLater(2000, () => { if (edRef.current.open === "model" && edRef.current.signin && edRef.current.signin.state === "waiting") void signIn("status"); });
		} catch (e) { setEd({ signin: { state: "failed", said: (e as Error).message, signed_in: false } }); }
		setEd({ signinBusy: false });
	}
	function usePreset(p: Preset) {
		setForm({ base_url: p.base_url, pick_key_file: p.key ? "file" : "none", ...(p.key ? { key_file: p.key } : {}), window: "131072" });
		setEd({ listed: null, listMsg: "" });
	}
	// Saves a pasted key into its file first, so List models and the check that follows use it. True when there was nothing to save or it saved.
	async function saveKey() {
		const f = edRef.current.form;
		const pasted = String(f.key_paste || "").trim();
		if (f.pick_key_file !== "file" || !pasted) return true;
		try { await post("/api/settings/model/key", { file: String(f.key_file || "").trim(), key: pasted }); setForm({ key_paste: "", key_saved: true }); return true; }
		catch (e) { setEd({ msg: (e as Error).message }); return false; }
	}
	async function listModels() {
		if (edRef.current.listing) return;
		setEd({ listing: true, listMsg: "" });
		try {
			if (await saveKey()) {
				const f = edRef.current.form;
				const m = settingsOf()?.edit?.fields?.model;
				const prov = m ? formProvider(m) : null;
				const r = await post("/api/settings/model/list", prov && prov.catalog ? { kind: prov.kind } : { base_url: String(f.base_url || "").trim(), key_file: f.pick_key_file === "file" ? String(f.key_file || "").trim() : null });
				// A model the server says cannot call tools would answer and never use one: it is left out, and the page says how many were.
				const listed = r.models.filter((x: Json) => x.tools !== false);
				setEd({ listed, hidden: r.models.length - listed.length });
				if (!f.id && r.models.length === 1) setForm({ id: r.models[0].id });
			}
		} catch (e) { setEd({ listMsg: (e as Error).message, listed: null }); }
		setEd({ listing: false });
	}

	// ---- a plugin's own model fields ----
	// Saves a key pasted into a plugin's key field into its file, before List models or Save use it. True when there was nothing to save or it saved.
	async function savePluginKey(p: Json) {
		const x = p.fields.find((y: Json) => y.kind === "key_file");
		const f = edRef.current.form;
		const pasted = x && f["pick:" + x.id] === "file" ? String(f["paste:" + x.id] || "").trim() : "";
		if (!pasted) return true;
		try { await post("/api/settings/model/key", { file: String(f[x.id] || "").trim(), key: pasted }); setForm({ ["paste:" + x.id]: "", ["saved:" + x.id]: true }); return true; }
		catch (err) { setEd({ msg: (err as Error).message }); return false; }
	}
	// Lists the models of the plugin's server, or of the house model's server with its key when the plugin has none of its own.
	async function listPluginModels(p: Json, server: Json, keyF: Json) {
		const f = edRef.current.form;
		const m = settingsOf()?.model;
		const own = server && String(f[server.id] || "").trim();
		const base = own || (m && m.configured && !m.hosted ? m.base_url : "");
		if (!base) { setEd({ listMsg: "Type the server's address first: the house model is not on a server bots can ask." }); return; }
		const file = keyF && f["pick:" + keyF.id] === "file" ? String(f[keyF.id] || "").trim() : !own && m && m.key && m.key.source !== "none" ? m.key.file : null;
		setEd({ listing: true, listMsg: "" });
		try {
			if (await savePluginKey(p)) {
				const r = await post("/api/settings/model/list", { base_url: base, key_file: file || null });
				setEd({ listed: r.models, ...(r.models.length ? {} : { listMsg: "The server lists no models." }) });
			}
		} catch (err) { setEd({ listMsg: (err as Error).message, listed: null }); }
		setEd({ listing: false });
	}

	// ---- plugins: on, off, remove, add ----
	async function switchPlugin(x: Json, action: "on" | "off", confirm: boolean) {
		if (plugRef.current.busy) return;
		setPlug({ busy: true, msg: "", at: x.path });
		try {
			const r = await post("/api/settings/plugins", { action, spec: x.path, ...(confirm ? { confirm: true } : {}) });
			if (r.needs_confirm) setPlug({ off: { path: x.path, holders: r.holders || [] } });
			else { setPlug({ off: null }); await loadSettings(); }
		} catch (err) { setPlug({ msg: (err as Error).message }); }
		setPlug({ busy: false });
		render();
	}
	async function removePlugin(spec: string, confirm: boolean) {
		setPlug({ busy: true, msg: "" });
		try {
			const r = await post("/api/settings/plugins", { action: "remove", spec, ...(confirm ? { confirm: true } : {}) });
			// Without the confirmation the server answers with a question (a plain 200), who would lose tools, and what comment goes with it.
			if (r.needs_confirm) setPlug({ remove: { spec, holders: r.holders || [], lost: r.comments_lost || [] } });
			else { setPlug({ remove: null }); await loadSettings(); }
		} catch (err) {
			const e = err as Err;
			if (e.data && e.data.needs_confirm) setPlug({ remove: { spec, holders: e.data.holders || [], lost: e.data.comments_lost || [] } });
			else setPlug({ msg: e.message });
		}
		setPlug({ busy: false });
		render();
	}
	const stopAdding = () => setPlug({ choice: "", step: "", look: null, typed: "", msg: "" });
	async function lookAt() {
		setPlug({ busy: true, msg: "" });
		try { setPlug({ look: await post("/api/settings/plugins/look", { choice: plugRef.current.choice, confirm: "run" }), step: "looked", typed: "" }); }
		catch (err) { setPlug({ msg: (err as Error).message }); }
		setPlug({ busy: false });
	}
	async function addNow() {
		const p = plugRef.current;
		setPlug({ busy: true, msg: "" });
		try { await post("/api/settings/plugins", { action: "add", choice: p.choice, hash: p.look.hash, confirm: p.typed }); stopAdding(); await loadSettings(); }
		catch (err) { setPlug({ msg: (err as Error).message }); }
		setPlug({ busy: false });
		render();
	}

	// ---- apply and restart ----
	async function discard() {
		try { await post("/api/settings/discard", {}); setApply({ msg: "", confirm: false }); } catch (err) { setApply({ msg: (err as Error).message }); }
		await reload();
	}
	async function dismissReverted() {
		try { await post("/api/settings/discard", {}); } catch { /* the next load says what is left */ }
		await reload();
	}
	async function applyNow(e: Json) {
		if (applyRef.current.busy) return;
		setApply({ busy: true, msg: "" });
		try {
			const r = await post("/api/settings/restart", { version: e.version, candidate: e.candidate });
			setApply({ confirm: false });
			if (r.restarting) {
				setApply({ phase: "restarting", said: "Restarting… bots is usually back in a few seconds.", from: settingsOf().computer.started_at, since: Date.now() });
				applyWait(
					applyRef.current.from,
					() => ["restarting", "slow"].includes(applyRef.current.phase),
					(d) => setApply({ phase: "back", said: d.edit && d.edit.reverted ? "That change did not start: " + d.edit.reverted.why + ". bots put back the file it last started with, and is running on that." : "bots is back, running the new settings." }),
					() => { if (Date.now() - applyRef.current.since > 90000 && applyRef.current.phase === "restarting") setApply({ phase: "slow", said: "bots has not come back yet. Its log is ~/Library/Logs/bots.log on a Mac, or journalctl --user -u bots on Linux. This page keeps asking." }); },
				);
			} else { setApply({ phase: "written", said: r.said }); await loadSettings(); }
		} catch (err) {
			// A refusal ends the question: the reason shows under the change, with Discard beside Apply.
			const x = err as Err;
			setApply({ confirm: false, msg: x.message });
			if (x.data && (x.data.stale || x.data.changed)) await loadSettings();
		}
		setApply({ busy: false });
		render();
	}

	// ---- updates ----
	async function checkUpdates() {
		if (updRef.current.busy) return;
		setUpd({ busy: true, msg: "" });
		try { setUpd({ view: await api("/api/update?check=1") }); } catch (e) { setUpd({ msg: (e as Error).message }); }
		setUpd({ busy: false });
	}
	async function updateNow(to: string | null) {
		if (updRef.current.busy) return;
		setUpd({ busy: true, msg: "", confirm: "", phase: "updating", said: "Downloading and installing… this takes a minute or two. bots waits until nothing is running." });
		try {
			const r = await post("/api/settings/update", { to: to || null });
			setUpd({ said: r.said || "" });
			if (r.restarting) {
				setUpd({ phase: "restarting", from: settingsOf().computer.started_at, since: Date.now() });
				updWait(
					updRef.current.from,
					() => updRef.current.phase === "restarting",
					(d) => setUpd({ view: d.update || null, phase: "back", said: "bots is back, running " + (d.computer.version ? "bots " + d.computer.version : "the new version") + "." }),
					() => { if (Date.now() - updRef.current.since > 180000) setUpd({ phase: "back", said: "bots has not come back yet. If the new version does not start, bots goes back to the one before by itself. Its log is ~/Library/Logs/bots.log." }); },
				);
			}
			else setUpd({ phase: "written" });
		} catch (e) { setUpd({ phase: "", said: "", msg: (e as Error).message }); }
		setUpd({ busy: false });
	}

	return {
		ed, setEd, edRef, setForm, plug, setPlug, apply, setApply, upd, setUpd, check,
		checkNow, openForm, closeForm, stage, formProvider, switchProvider, signIn, usePreset, saveKey, listModels, savePluginKey, listPluginModels,
		switchPlugin, removePlugin, stopAdding, lookAt, addNow, discard, dismissReverted, applyNow, checkUpdates, updateNow,
	};
}

// ---- tabs ----

// The page's tabs: one area of the house each, so a change is found where it belongs and the page is not one long scroll.
// MCP & APIs, a plugin's apps tab, About you and Review keep their own view and their own data (router.js OWN_VIEW_TABS); the rest draw from the settings.
type Tab = [id: string, label: string, line: string, href?: string];
const TABS: Tab[] = [
	["general", "General", "Your name and the limits every persona works within"],
	["model", "Model", "The model every persona thinks with"],
	["plugins", "Plugins", "Code that adds tools, pages and services to the house"],
	["apps", "MCP & APIs", "The MCP servers and REST APIs the bots use with your credentials"],
	["about", "About you", ABOUT_LINE],
	["review", "Review", REVIEW_LINE],
	["system", "System", "Who can open this page, updates, and this computer"],
];
// A plugin that adds apps (Composio) has a tab of its own after MCP & APIs, and a plugin's page placed in Settings (Agents) one before System,
// while the plugin is loaded: its id is "plugin:<plugin>/<page>".
function tabsNow(): Tab[] {
	const out = [...TABS];
	out.splice(out.findIndex((t) => t[0] === "apps") + 1, 0, ...appsTabs().map((p): Tab => ["plugin:" + p.plugin + "/" + p.id, p.label, "The apps " + p.label + " adds", appsTabHref(p)]));
	out.splice(out.findIndex((t) => t[0] === "system"), 0, ...settingsTabs().map((p): Tab => ["plugin:" + p.plugin + "/" + p.id, p.label, p.label, appsTabHref(p)]));
	return out;
}
function tabOf(r: Route): string {
	if (r.view === "apps" && r.plugin) { const p = appsTabOf(r); return p ? "plugin:" + p.plugin + "/" + p.id : "plugin:"; }
	return OWN_VIEW_TABS.includes(r.view) ? r.view : TABS.some((t) => t[0] === r.tab) ? r.tab! : "general";
}
/** The plugins' tabs come with the personas' answer. */
const usePersonasForTabs = () => useHouse();
const ownView = (tab: string) => OWN_VIEW_TABS.includes(tab) || tab.startsWith("plugin:");

/** The sections, listed in the pane while Settings is open, on a phone in the menu's drawer. */
export function SettingsNav() {
	useSettings({ fresh: false });
	const d = settingsOf()?.plugins ? settingsOf() : null;
	const on = tabOf(route());
	const off = d ? d.plugins.items.filter((x: Json) => x.on === false).length : 0;
	const mark = (id: string) => {
		if (!d) return null;
		if (id === "model") return d.model.state === "ok" || d.model.state === "checking" ? null : <span className="warn-dot" role="img" aria-label="not answering" />;
		if (id === "plugins") return d.plugins.items.length - off ? <span className="n">{String(d.plugins.items.length - off)}</span> : null;
		return null;
	};
	return (
		<nav className="nav sections" aria-label="Settings sections">
			<Pill />
			{tabsNow().map(([id, label, , href]) => (
				<a key={id} href={href || "#/settings" + (id === "general" ? "" : "/" + id)} className={on === id ? "on" : ""} aria-current={on === id ? "page" : undefined}><span>{label}</span>{mark(id)}</a>
			))}
		</nav>
	);
}

/** A tab with a view of its own opens with the same sentence in its card: the bar says only its name. */
export function SettingsBar() {
	usePersonasForTabs();
	const tab = tabOf(route());
	const at = tabsNow().find((t) => t[0] === tab) || [tab, "Not here", ""];
	const line = ownView(tab) ? null : at[2] + ".";
	return <div className={"bar" + (line ? "" : " plain")}><div className="row"><div className="t"><h1>{at[1]}</h1>{line ? <div className="line">{line}</div> : null}</div></div></div>;
}

/** A tab with a view of its own, as cards: it does not wait for the settings, and draws only what its own module holds. */
function OwnTab({ tab }: { tab: string }) {
	if (tab === "apps") return <CardOf label="MCP & APIs"><AppsSection /></CardOf>;
	if (tab.startsWith("plugin:")) {
		const p = appsTabOf(route());
		if (!p) return <p className="setup-note">No tab here: the plugin that has it is not loaded, or it is off.</p>;
		return <CardOf label={p.label}>{p.place === "settings" ? (p.query ? <PluginViewBody p={p} empty={<p className="muted">Nothing here right now.</p>} /> : sdkModuleFor(p) ? <SdkPage mod={sdkModuleFor(p) as never} info={pageInfo(p)} /> : <DomHost nodes={[appsTabSection(p)]} />) : <PluginAppsSection p={p} />}</CardOf>;
	}
	if (tab === "about") return <CardOf label="About you"><AboutSection /></CardOf>;
	return <ReviewCards />;
}

export function SettingsMain() {
	const ui = useSettingsUi();
	useHouse();
	usePageUi();
	const tab = tabOf(route());
	// A tab of the settings reads them each time it opens; a tab with a view of its own reads them once, for the pane's marks and a change that waits.
	const read = useSettings({ fresh: !ownView(tab) });
	const d = settingsOf();
	const e = d && d.edit;
	const top = e ? <><AwayNote e={e} /><WaitingBar e={e} /></> : null;
	let page: ReactNode;
	if (ownView(tab)) page = <>{top}<OwnTab tab={tab} /></>;
	else if (!d) page = read.error ? <div className="error-line">{"Could not load the settings: " + read.error}</div> : <p className="sub">Loading…</p>;
	else page = (
		<>
			{top}
			<p className="set-lede">Changes to bots.yaml wait at the top of this page until you apply them.</p>
			<TabBody tab={tab} d={d} e={e} />
		</>
	);
	return <UiContext.Provider value={ui}><main className="set-page">{page}</main></UiContext.Provider>;
}

function TabBody({ tab, d, e }: { tab: string; d: Json; e: Json }) {
	const placed = (where: string) => ((e && e.fields && e.fields.plugins) || []).filter((p: Json) => (p.place || "general") === where);
	const pluginCards = (where: string) => placed(where).map((p: Json) => <CardOf key={p.plugin} label={cap(p.plugin)}><PluginSettings e={e} p={p} /></CardOf>);
	if (tab === "model") return <><CardOf label="Model"><ModelSection m={d.model} e={e} /></CardOf><CardOf label="Tokens used"><UseSection /></CardOf>{pluginCards("model")}</>;
	if (tab === "plugins") return <PluginsSection p={d.plugins} e={e} />;
	if (tab === "system") return <>{e ? <CardOf label="Who can open this page"><AccessSection e={e} /></CardOf> : null}<CardOf label="Devices"><DevicesSection /></CardOf><CardOf label="Updates"><UpdatesSection d={d} /></CardOf><CardOf label="Notifications"><PushSection /></CardOf><CardOf label="This computer"><ComputerSection c={d.computer} /></CardOf></>;
	if (e && e.fields) return <><CardOf label="You"><YouSection e={e} /></CardOf><Slot place="general" /><CardOf label="Limits"><LimitsSection e={e} /></CardOf>{pluginCards("general")}</>;
	return <><Slot place="general" /><p className="setup-note">{"These settings could not be read: " + plainReason(e && e.why_not)}</p></>;
}

// ---- form controls ----

const canEdit = (e: Json) => !!(e && e.writable);
function EditLink({ which }: { which: string }) {
	const ui = useUi();
	return <button className="link" onClick={() => ui.openForm(which)}>Edit</button>;
}
/** A text field of the open form, bound to one of its keys. */
function Field({ k, label, placeholder, maxLength, inputMode }: { k: string; label?: string; placeholder?: string; maxLength?: number; inputMode?: "numeric" | "text" }) {
	const ui = useUi();
	const v = ui.ed.form[k];
	return <input type="text" className="app-in" value={v == null ? "" : String(v)} autoComplete="off" spellCheck={false} data-key={fieldKey(k)} aria-label={label} placeholder={placeholder} maxLength={maxLength} inputMode={inputMode} onChange={(ev) => ui.setForm({ [k]: ev.target.value })} />;
}
/** A choice of the open form; `then` runs after the pick. */
function Pick({ k, opts, label, then }: { k: string; opts: [string, string][]; label?: string; then?: () => void }) {
	const ui = useUi();
	const v = ui.ed.form[k];
	return (
		<select className="app-in" data-key={fieldKey(k)} aria-label={label} value={v == null ? "" : String(v)} onChange={(ev) => { ui.setForm({ [k]: ev.target.value }); then?.(); }}>
			{opts.map(([val, l]) => <option key={val} value={val}>{l}</option>)}
		</select>
	);
}
/** A key pasted once into a password box: kept in the form only until it is saved to its file. */
function KeyPaste({ k, label, saved }: { k: string; label: string; saved: boolean }) {
	const ui = useUi();
	const v = ui.ed.form[k];
	return <input type="password" className="app-in" value={v == null ? "" : String(v)} autoComplete="off" placeholder={saved ? "Saved. Paste again to replace it." : "Paste the key"} aria-label={label} data-key={fieldKey(k)} onChange={(ev) => ui.setForm({ [k]: ev.target.value })} />;
}

function FormActions({ save, label }: { save: () => void; label?: string }) {
	const ui = useUi();
	const { ed } = ui;
	return (
		<>
			{ed.msg ? <div className="error-line" role="status">{ed.msg}</div> : null}
			{ed.ask ? (
				<div className="confirm" role="group" aria-label="Confirm">
					<p><b>This removes a line that has a comment on it.</b></p>
					<p className="muted">{ed.ask.lost.map((c, i) => <span key={i} className="mono">{c + " "}</span>)}</p>
					<div className="actions">
						<button className="btn primary" disabled={ed.busy} onClick={() => void ui.stage(ed.ask!.path, { ...ed.ask!.body, confirm: true })}>Remove it</button>
						<button className="link" onClick={() => ui.setEd({ ask: null })}>Keep it</button>
					</div>
				</div>
			) : null}
			<div className="actions">
				<button className="btn primary" disabled={ed.busy} onClick={save}>{ed.busy ? "Saving…" : label || "Save"}</button>
				<button className="link" disabled={ed.busy} onClick={ui.closeForm}>Cancel</button>
			</div>
		</>
	);
}

/** What a value waits to become, beside it: "→ <file> after restart", or only "after restart" when the value shown is already the file's. */
const Waits = ({ running, file, shown }: { running: unknown; file: unknown; shown: boolean }) => (String(running) === String(file) ? null : <span className="sub after">{shown ? "after restart" : "→ " + file + " after restart"}</span>);

// ---- the bars at the top ----

function AwayNote({ e }: { e: Json }) {
	if (e.local) return null;
	return <p className="setup-note">Settings are changed on the computer bots runs on, or from your own devices through Tailscale Serve. <a className="link" href={"http://127.0.0.1:" + e.access.port + "/#/settings"} target="_blank" rel="noopener noreferrer">Open this page there</a> (that address asks you to sign in once, because each address keeps its own copy).</p>;
}

/** The parser's message can run over several lines and ends with the advice to discard: one plain sentence is shown, and the Discard button is the advice. */
function plainReason(why: unknown): string {
	const first = String(why || "").split("\n")[0].replace(/\.?\s*Discard them to go on\.?$/, "").trim();
	if (!first) return "The staged changes do not read as bots.yaml.";
	const clipped = first.length > 160 ? first.slice(0, 157).trimEnd() + "…" : first;
	return /[.…]$/.test(clipped) ? clipped : clipped + ".";
}

function WaitingBar({ e }: { e: Json }) {
	const ui = useUi();
	const { apply } = ui;
	// While bots restarts, only that is said. Afterwards the answer stays until dismissed, and whatever waits is still shown under it.
	const going = apply.phase === "restarting" || apply.phase === "slow";
	const told = apply.phase === "back" || apply.phase === "written";
	return (
		<>
			{e.reverted && !going && apply.phase !== "back" ? (
				<div className="set-wait" role="status">
					<p><b>That change did not start: </b>{e.reverted.why + "."}</p>
					<p className="muted">bots put back the file it last started with, and it is running on that. The file that failed is kept next to it as bots.yaml.rejected.</p>
					{canEdit(e) ? <button className="link" onClick={() => void ui.dismissReverted()}>Dismiss</button> : null}
				</div>
			) : null}
			{going || told ? <div className="set-wait" role="status"><p>{apply.said}</p>{told ? <button className="link" onClick={() => ui.setApply({ phase: "" })}>Dismiss</button> : null}</div> : null}
			{going ? null : (
				<>
					{e.waiting && apply.phase !== "written" ? <div className="set-wait" role="status"><p><b>bots.yaml has changes bots is not running yet.</b> Restart bots to use them.</p>{e.restart.supervised ? null : <p className="muted">Stop it in its terminal and start it again.</p>}</div> : null}
					{e.staged ? (e.fields ? <StagedBar e={e} /> : <UnreadBar e={e} />) : null}
				</>
			)}
		</>
	);
}

/** The staged file does not read as bots.yaml, so none of the forms can be built from it: say why, in the server's words, and offer to drop it. */
function UnreadBar({ e }: { e: Json }) {
	const ui = useUi();
	return (
		<div className="set-wait">
			<p><b>Changes are waiting</b>{e.staged.changes.length ? ": " + e.staged.changes.join(", ") + "." : ", but they do not read as bots.yaml."}</p>
			<div className="error-line" role="status">{plainReason(e.why_not)}</div>
			{ui.apply.msg ? <div className="error-line" role="status">{ui.apply.msg}</div> : null}
			{e.local ? <div className="actions"><button className="link" disabled={ui.apply.busy} onClick={() => void ui.discard()}>Discard</button></div> : null}
		</div>
	);
}

function StagedBar({ e }: { e: Json }) {
	const ui = useUi();
	const { apply } = ui;
	const st = e.staged;
	if (st.stale)
		return (
			<div className="set-wait">
				<p><b>Waiting for you: </b>{st.changes.join(", ") + "."}</p>
				<div className="error-line" role="status">bots.yaml was changed by hand after these changes were made, so they cannot be applied.</div>
				<div className="actions"><button className="btn" onClick={() => void ui.discard()}>Discard these changes</button></div>
			</div>
		);
	const sup = e.restart.supervised;
	return (
		<div className="set-wait">
			<p><b>Waiting for you: </b>{st.changes.join(", ") + "."}</p>
			<Disclose k="settings:diff" className="set-more" summary="Show the change">
				<pre className="set-diff" aria-label="What changes in bots.yaml">
					{st.diff ? st.diff.text.split("\n").filter((l: string, i: number, a: string[]) => l || i < a.length - 1).map((l: string, i: number) => <span key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "at" : ""}>{l + "\n"}</span>) : "This page shows the difference only on the computer bots runs on."}
				</pre>
			</Disclose>
			{apply.confirm ? (
				<div className="confirm" role="group" aria-label="Apply">
					<p><b>{sup ? "Restart bots now?" : "Write bots.yaml now?"}</b></p>
					<p className="muted">{sup ? "bots stops for a few seconds, then carries on. If the new settings do not start, bots puts the old ones back and tells you." : "Nothing restarts bots here, so this only writes bots.yaml; then stop bots in its terminal and start it again. If the new settings do not start, bots puts the old ones back and tells you."}</p>
					<div className="actions">
						<button className="btn primary" disabled={apply.busy} onClick={() => void ui.applyNow(e)}>{apply.busy ? "Applying…" : sup ? "Restart bots" : "Write bots.yaml"}</button>
						<button className="link" disabled={apply.busy} onClick={() => ui.setApply({ confirm: false })}>Not now</button>
					</div>
				</div>
			) : (
				<div className="actions">
					<button className="btn primary" disabled={!e.restart.can || !e.local} onClick={() => ui.setApply({ confirm: true, msg: "" })}>{sup ? "Apply and restart…" : "Apply…"}</button>
					<button className="link" disabled={apply.busy} onClick={() => void ui.discard()}>Discard</button>
					{!e.restart.can && e.restart.why_not ? <Help>{e.restart.why_not}</Help> : null}
				</div>
			)}
			{apply.msg ? <div className="error-line" role="status">{apply.msg}</div> : null}
		</div>
	);
}

// ---- You and the limits ----

function YouSection({ e }: { e: Json }) {
	const ui = useUi();
	const o = e.fields.owner;
	const open = ui.ed.open === "owner";
	return (
		<>
			<Head title="You" aside={canEdit(e) && !open ? <EditLink which="owner" /> : null} />
			{open ? (
				<>
					<Row k="Your name">
						<Field k="name" placeholder={o.fallback} maxLength={40} label="Your name" />
						<Help>1 to 40 letters, digits, spaces, dots, apostrophes or hyphens, starting with a letter. It is in every persona's prompt, so personas call you this.</Help>
						<button className="link" disabled={ui.ed.busy} onClick={() => void ui.stage("/api/settings/change", { set: { "owner.name": null } })}>Use no name</button>
						<Help>{o.legacy ? "Without a name, personas call you " + o.fallback + ", as they did before this setting existed." : "Without a name, personas say \"the owner\"."}</Help>
					</Row>
					<FormActions save={() => {
						const v = String(ui.edRef.current.form.name || "").trim();
						if (!v) { ui.setEd({ msg: "Type a name, or press Use no name." }); return; }
						void ui.stage("/api/settings/change", { set: { "owner.name": v } });
					}} />
				</>
			) : (
				<Row k="Your name">
					{o.explicit ? <>{o.explicit}<Waits running={o.running} file={o.file} shown /></> : <><span>{o.file}</span><Waits running={o.running} file={o.file} shown /><Help>{"No name is set, so personas call you " + o.fallback + "."}</Help></>}
				</Row>
			)}
		</>
	);
}

function LimitsSection({ e }: { e: Json }) {
	const ui = useUi();
	const ls: Json[] = e.fields.limits;
	const open = ui.ed.open === "limits";
	const save = () => {
		const form = ui.edRef.current.form;
		const set: Record<string, string | number | null> = {};
		for (const l of ls) {
			const t = String(form[l.key] == null ? "" : form[l.key]).trim();
			if (t === (l.file == null ? "" : String(l.file))) continue;
			// A cap left empty is no cap: the key comes out of bots.yaml.
			if (l.optional && t === "") { set[l.key] = null; continue; }
			if (l.kind === "int") {
				if (!/^\d+$/.test(t)) { ui.setEd({ msg: l.label + " must be a whole number." }); return; }
				set[l.key] = Number(t);
			} else set[l.key] = t;
		}
		if (!Object.keys(set).length) { ui.closeForm(); return; }
		void ui.stage("/api/settings/change", { set });
	};
	return (
		<>
			<Head title="Limits" aside={canEdit(e) && !open ? <EditLink which="limits" /> : null} />
			{open
				? <>{ls.map((l) => <Row key={l.key} k={l.label}><Field k={l.key} inputMode={l.kind === "int" ? "numeric" : "text"} label={l.label} placeholder={l.optional ? "No cap" : undefined} /><Help>{l.help}</Help></Row>)}<FormActions save={save} /></>
				: ls.map((l) => <Row key={l.key} k={l.label}>{l.running == null ? "No cap" : l.optional ? Number(l.running).toLocaleString("en-US") : String(l.running)}<Waits running={l.running} file={l.file} shown={false} /><Help>{l.help}</Help></Row>)}
		</>
	);
}

// ---- the tokens the model used (docs/model.md, Spend caps) ----
// Today and this month against the house's caps, then each bot that used any today, most first. A price shows only for a model that has one.

function UseSection() {
	useHouse();
	const s = S.spend;
	if (!s) return <><Head title="Tokens used" /><Row k="Today">Not known yet</Row></>;
	const used = S.personas.filter((p) => p.spend && p.spend.tokens > 0).sort((a, b) => b.spend!.tokens - a.spend!.tokens);
	const level = (l: { level: string }) => (l.level === "reached" ? <Help>Reached: unattended work waits until it resets.</Help> : l.level === "near" ? <Help>Past 80% of the cap.</Help> : null);
	return (
		<>
			<Head title="Tokens used" />
			<Row k="Today"><span className={s.today.level === "ok" ? "" : "accent"}>{useWords(s.today) + usdWords(s.today.cost)}</span>{level(s.today)}</Row>
			<Row k="This month"><span className={s.month.level === "ok" ? "" : "accent"}>{useWords(s.month) + usdWords(s.month.cost)}</span>{level(s.month)}</Row>
			{used.length ? <Row k="Today, by bot">{used.map((p) => <div key={p.id}>{who(p.id) + ": " + useWords(p.spend!) + usdWords(p.spend!.cost)}</div>)}</Row> : null}
			<Help>{"Every call to the model counts: runs, helpers, the checks, the goal judge, summaries and builds. Tokens are what the model was sent fresh and wrote; cache reads are left out, though the price includes them. The caps are under General, Limits" + (s.today.cap == null && s.month.cap == null ? "; none is set." : ".") + " A bot’s own cap is on its Setup page."}</Help>
		</>
	);
}

// ---- a plugin's settings (config.settings in its plugin, docs/plugins.md) ----
// One card per loaded plugin that declares some, after the limits. A field left out of bots.yaml shows its default; emptied in the form, it is left out again.

const settingWords = (x: Json, v: unknown): string | null => (v == null ? null : x.kind === "yesno" ? (v ? "Yes" : "No") : x.kind === "persona" ? who(String(v)) : x.kind === "choice" ? ((x.choices || []).find(([c]: [string]) => c === v) || [v, String(v)])[1] : String(v));
// The house's personas as a choice, and the one set now even when it is not one of them (a typo by hand): the page shows it rather than hide it.
const personaChoices = (now: Value): [string, string][] => [...(now && !S.personas.some((q) => q.id === now) ? [[String(now), now + " (no such persona)"] as [string, string]] : []), ...S.personas.map((q): [string, string] => [q.id, who(q.id)])];
// A plugin's model on its own server: what an empty server or key means, in words. `server` is the server field's value (null: the house model's).
const serverOf = (p: Json, pick: (s: Json) => unknown) => { const s = p.fields.find((x: Json) => x.kind === "server"); return s ? pick(s) : null; };
const emptyWords = (x: Json, server: unknown) => (x.kind === "server" ? "The house model's server" : x.kind === "key_file" ? (server ? "None" : "The house model's key") : null);

function PluginSettings({ e, p }: { e: Json; p: Json }) {
	const ui = useUi();
	const which = "plugin:" + p.plugin;
	const open = ui.ed.open === which;
	const req = p.fields.find((x: Json) => x.required && (x.kind === "model" || x.kind === "text")) || p.fields.find((x: Json) => x.required);
	const save = async () => {
		const form = ui.edRef.current.form;
		const set: Record<string, unknown> = {};
		for (const x of p.fields) {
			const v = form[x.id];
			if (x.kind === "yesno") { if (v !== (x.file == null ? x.default === true : x.file === true)) set[x.id] = !!v; continue; }
			if (x.kind === "key_file" && form["pick:" + x.id] !== "file") { if (x.file != null) set[x.id] = null; continue; }
			const t = String(v == null ? "" : v).trim();
			if (t === (x.file == null ? "" : String(x.file))) continue;
			if (!t) { if (x.required) { ui.setEd({ msg: x.label + " cannot be left empty." }); return; } set[x.id] = null; continue; }
			if (x.kind === "int") { if (!/^\d+$/.test(t)) { ui.setEd({ msg: x.label + " must be a whole number." }); return; } set[x.id] = Number(t); }
			else set[x.id] = t;
		}
		if (!(await ui.savePluginKey(p))) return;
		if (!Object.keys(set).length) { ui.closeForm(); return; }
		void ui.stage("/api/settings/change", { set });
	};
	const offNote = p.fields.some((x: Json) => x.file != null) ? "It turns on when you apply the waiting change." : canEdit(e) ? "Press Edit and choose " + (req ? "the " + req.label.toLowerCase() : "its settings") + " to turn it on; it starts when bots restarts." : "It turns on once its settings are in bots.yaml.";
	return (
		<>
			<Head title={cap(p.plugin)} aside={canEdit(e) && !open ? <EditLink which={which} /> : null} />
			{p.place === "model" && p.line ? <p className="setup-note">{p.line}</p> : null}
			{p.on === false ? <p className="setup-note">{"Off. " + offNote}</p> : null}
			{!open ? (
				// An off plugin with nothing staged is the note alone.
				p.on === false && p.fields.every((x: Json) => x.file == null) ? null : p.fields.map((x: Json) => {
					const now = x.running == null ? x.default : x.running;
					const then = x.file == null ? x.default : x.file;
					const empty = emptyWords(x, serverOf(p, (s) => s.running));
					return (
						<Row key={x.id} k={x.label}>
							{now == null ? <span className="muted">{empty || "Not set"}</span> : x.kind === "model" || x.kind === "server" || x.kind === "key_file" ? <Mono>{String(now)}</Mono> : settingWords(x, now)}
							{x.running == null && x.default != null ? <span className="sub"> (the default)</span> : null}
							{String(now) === String(then) ? null : <span className="sub after">{"→ " + (then == null ? emptyWords(x, serverOf(p, (s) => s.file)) || "not set" : settingWords(x, then)) + " after restart"}</span>}
							{x.help && p.on !== false ? <Help>{x.help}</Help> : null}
						</Row>
					);
				})
			) : (
				<>
					{p.fields.map((x: Json) => {
						if (x.kind === "server" || x.kind === "key_file" || x.kind === "model") return <ModelFieldRow key={x.id} p={p} x={x} />;
						const input = x.kind === "yesno"
							? <label className="chk"><input type="checkbox" checked={!!ui.ed.form[x.id]} data-key={fieldKey(x.id)} onChange={(ev) => ui.setForm({ [x.id]: ev.target.checked })} />{" " + x.label}</label>
							: x.kind === "choice" || x.kind === "persona"
								? <Pick k={x.id} label={x.label} opts={[...(x.required ? [] : [["", x.default != null ? "The default (" + settingWords(x, x.default) + ")" : "Not set"] as [string, string]]), ...(x.kind === "persona" ? personaChoices(ui.ed.form[x.id]) : x.choices)]} />
								: <Field k={x.id} inputMode={x.kind === "int" ? "numeric" : "text"} placeholder={x.default != null ? String(x.default) : ""} label={x.label} />;
						return (
							<Row key={x.id} k={x.label}>
								{input}
								{x.help ? <Help>{x.help}</Help> : null}
								{!x.required && x.kind !== "yesno" && x.kind !== "choice" && x.kind !== "persona" ? <Help>{"Empty uses " + (x.default != null ? "the default." : "nothing.")}</Help> : null}
							</Row>
						);
					})}
					<FormActions save={() => void save()} />
				</>
			)}
		</>
	);
}

/** A plugin's own server, its key, and its model with List models, as the house model's form draws them. */
function ModelFieldRow({ p, x }: { p: Json; x: Json }) {
	const ui = useUi();
	const f = ui.ed.form;
	const note = x.help ? <Help>{x.help}</Help> : null;
	const server = p.fields.find((y: Json) => y.kind === "server");
	const keyF = p.fields.find((y: Json) => y.kind === "key_file");
	const ownServer = server && String(f[server.id] || "").trim();
	if (x.kind === "server") return <Row k={x.label}><Field k={x.id} placeholder="Empty: the house model's server" label={x.label} />{note}</Row>;
	if (x.kind === "key_file") {
		return (
			<Row k={x.label}>
				<Pick k={"pick:" + x.id} opts={[["none", ownServer ? "None: the server does not ask for one" : "The house model's key"], ["file", "A key, kept in a file only you can read"]]} />
				{f["pick:" + x.id] === "file" ? (
					<>
						<KeyPaste k={"paste:" + x.id} label={x.label + ": paste the key"} saved={!!f["saved:" + x.id]} />
						<Help>{"bots saves it in ~/.config/bots/" + (String(f[x.id] || "").trim() || "…") + ", readable only by you, and never shows it again. Leave it empty to keep the file as it is."}</Help>
						<details><summary className="muted">File name</summary><Field k={x.id} label={x.label + " file name"} /></details>
					</>
				) : null}
				{note}
			</Row>
		);
	}
	const listed = ui.ed.listed;
	const id = String(f[x.id] || "");
	return (
		<Row k={x.label}>
			{listed && listed.length
				? <Pick k={x.id} opts={[...(listed.some((y: Json) => y.id === f[x.id]) ? [] : [[id, id ? id + " (typed)" : "Choose a model…"] as [string, string]]), ...listed.map((y: Json): [string, string] => [y.id, y.id])]} />
				: <Field k={x.id} label={x.label} />}
			<div className="actions"><button className="btn" type="button" disabled={ui.ed.busy || ui.ed.listing} onClick={() => void ui.listPluginModels(p, server, keyF)}>{ui.ed.listing ? "Asking the server…" : listed ? "List again" : "List models"}</button></div>
			{ui.ed.listMsg ? <div className="error-line" role="status">{ui.ed.listMsg}</div> : null}
			{note}
		</Row>
	);
}

// ---- Model ----

/** The provider plugin whose fields the Model form draws: the default model's, or with none yet the first bots has. */
const modelProvider = (m: Json) => m.provider || (m.providers && m.providers[0]) || null;

function ModelSection({ m, e }: { m: Json; e: Json }) {
	const ui = useUi();
	const open = ui.ed.open === "model";
	const head = <Head title="Model" aside={e && canEdit(e) && !open ? <EditLink which="model" /> : null} />;
	if (open && e && e.fields) return <>{head}<ModelForm e={e} /></>;
	if (!m.configured)
		return (
			<>
				{head}
				<Row k="Model">None yet</Row>
				<p className="setup-note">bots needs a model to think with. Press Edit to choose one: your ChatGPT plan, Claude with an Anthropic key, a model on this computer through LM Studio or Ollama, or a hosted one through OpenRouter. Until then your messages wait, and nothing is lost.</p>
			</>
		);
	const state = m.state === "ok" ? ["Ready", "ok"] : m.state === "checking" ? ["Checking…", ""] : ["Not answering", "accent"];
	return (
		<>
			{head}
			<Row k="State">
				<span className={state[1] ? "tone-" + state[1] : ""}>{state[0]}</span>
				{m.why ? <Sub>{m.why}</Sub> : null}
				{m.state === "ok" || m.state === "checking" ? null : <Sub>{m.hosted ? "Press Check now to ask " + (m.kind_label || "the provider") + " again." : "Is the server running at " + m.base_url + "? Press Check now to ask it."}</Sub>}
			</Row>
			<Row k="Model"><Mono>{m.id}</Mono>{m.name && m.name !== "default" ? <Sub>{"The default model, " + m.name + ", in bots.yaml's models: list."}</Sub> : null}</Row>
			<Row k="Provider">{m.kind_label || "OpenAI-compatible server"}</Row>
			{m.hosted ? null : <Row k="Server"><Mono>{m.base_url}</Mono></Row>}
			<KeyRow k={m.key} />
			<Row k="Context window">{kTokens(m.context_window) + " tokens"}<Sub>Only describes the server; set its own context length to match.</Sub></Row>
			<Row k="Longest reply">{kTokens(m.max_tokens) + " tokens"}</Row>
			<Row k="Thinking">{cap(m.thinking)}</Row>
			<Row k="Pictures">{m.images ? "It can look at pictures" : "Text only"}</Row>
			{/* The provider label is a name every saved conversation keeps: shown only when it is not the default, in words, since it never needs changing. */}
			{m.provider && m.provider !== "house" ? <Row k="Conversations saved as"><Mono>{m.provider}</Mono><Sub>A name stored with each saved conversation. Keep it as it is, so the bots go on finding what they talked about.</Sub></Row> : null}
			<Row k="When runs stop">{"A run stops at " + kTokens(m.run_stops_at_tokens) + " tokens, and a session compacts past " + kTokens(m.session_compact_tokens) + "."}</Row>
			<CheckRow m={m} />
		</>
	);
}

function KeyRow({ k }: { k: Json }) {
	if (k.source === "signin") return k.found ? <Row k="Sign-in">Signed in<Sub>Kept in bots' config folder, readable only by you.</Sub></Row> : <Row k="Sign-in"><span className="tone-accent">Not signed in</span><Sub>Press Edit, then sign in. Runs wait until then.</Sub></Row>;
	if (k.source === "none") return <Row k="Key">None: this server does not ask for one</Row>;
	if (k.found) return <Row k="Key">Key file <Mono>{k.file}</Mono><Sub>Found. The key itself is never shown here.</Sub></Row>;
	return <Row k="Key"><span className="tone-accent">The key file </span><Mono>{k.file}</Mono><span className="tone-accent"> is missing or empty</span><Sub>Put the model's key in that file, in bots' config folder. bots reads it on every call, so no restart is needed.</Sub></Row>;
}

/** The button and what it found, in a live region. */
function CheckRow({ m }: { m: Json }) {
	const ui = useUi();
	const { check } = ui;
	const r = check.result;
	let said: ReactNode = null;
	if (check.busy) said = "Asking the server…";
	else if (check.error) said = <span className="tone-accent">{check.error}</span>;
	else if (r && r.ok) said = <>{r.held ? "The server answered, but runs still wait: " + r.held + "." : "The server answered and lists " + m.id + "."}<Sub>{"Checked at " + clock(new Date(r.checked_at)) + ". This proves the server answers and knows the model. It does not prove that the model can call tools, or that the server was given a context length of at least 98,304 tokens. Set those by hand (docs/model.md)."}</Sub></>;
	else if (r)
		said = (
			<>
				<span className="tone-accent">{"The server is not ready: " + r.said + "."}</span>
				{r.listed ? <Sub>{r.listed.length ? "It lists: " + r.listed.join(", ") + " (" + r.listed.length + " of " + r.listed_count + ")." : "It lists no models."}</Sub> : null}
				<Sub>{r.kind === "refused" || r.kind === "key" ? "bots reads the key file on every call, so fix the file and press Check now again." : "bots.yaml itself is fine. The server, its address or the model id needs a look."}</Sub>
				<Sub>{"Checked at " + clock(new Date(r.checked_at)) + "."}</Sub>
			</>
		);
	return <Row k="Check now"><button className="btn" disabled={check.busy} onClick={() => void ui.checkNow()}>Check now</button><div role="status" aria-live="polite">{said}</div></Row>;
}

type Preset = { label: string; base_url: string; key: string | false };
/** The servers most owners start from: each fills the address and the key choice, and the context the page recommends. */
const PRESETS: Preset[] = [
	{ label: "LM Studio", base_url: "http://127.0.0.1:1234/v1", key: false },
	{ label: "Ollama", base_url: "http://127.0.0.1:11434/v1", key: false },
	{ label: "OpenRouter", base_url: "https://openrouter.ai/api/v1", key: "openrouter_key" },
	{ label: "OpenAI API", base_url: "https://api.openai.com/v1", key: "openai_key" },
	{ label: "Gemini API", base_url: "https://generativelanguage.googleapis.com/v1beta/openai", key: "gemini_key" },
];
const PRESET_HELP = "Fills in the address. LM Studio and Ollama run on this computer; start the server there and give the model a context length of at least 131072. OpenRouter, the OpenAI API and the Gemini API are hosted and need a key from their sites.";

function ModelForm({ e }: { e: Json }) {
	const ui = useUi();
	const m = e.fields.model;
	const f = ui.ed.form;
	const prov = ui.formProvider(m);
	const all: Json[] = m.providers || [];
	const hosted = !!(prov && prov.catalog);
	const listed = ui.ed.listed;
	const id = String(f.id || "");
	// A hosted model chosen from the list: its own pictures and thinking, so the form does not offer what it cannot do.
	const onModelPicked = () => {
		const x = (ui.edRef.current.listed || []).find((y: Json) => y.id === ui.edRef.current.form.id);
		if (!x || !prov || !prov.catalog) return;
		if (x.pictures === false) ui.setForm({ images: false });
		else if (x.pictures) ui.setForm({ images: true });
		if (x.thinks === false) ui.setForm({ thinking: "off" });
	};
	const save = async () => {
		if (!(await ui.saveKey())) return;
		const form = ui.edRef.current.form;
		const signin = ui.edRef.current.signin;
		if (prov && prov.sign_in && !(signin && signin.signed_in)) { ui.setEd({ msg: "Sign in first: bots needs it to use your plan." }); return; }
		if (!String(form.id || "").trim()) { ui.setEd({ msg: hosted ? "Choose a model." : "Type the model id, or press List models and choose one." }); return; }
		const win = form.window === "other" ? String(form.window_other || "").trim() : String(form.window);
		if (win !== "auto" && !/^\d+$/.test(win)) { ui.setEd({ msg: "The context window must be a whole number of tokens." }); return; }
		const mt = String(form.max_tokens || "").trim();
		if (mt && !/^\d+$/.test(mt)) { ui.setEd({ msg: "The longest reply must be a whole number of tokens, or empty." }); return; }
		const block: Record<string, unknown> = {};
		if (prov && prov.kind !== (m.configured ? m.kind : "openai")) block.kind = prov.kind;
		for (const x of prov ? prov.fields : []) {
			const v = String(form[x.key] || "").trim();
			if (x.kind === "file" && !x.required) block[x.key] = form["pick_" + x.key] === "file" ? v : null;
			else if (!v && !x.required) block[x.key] = null;
			else block[x.key] = v;
		}
		Object.assign(block, { id: String(form.id).trim(), thinking: form.thinking, images: !!form.images });
		if (win === "auto") { if (form.explicit_window || block.kind) block.context_window = null; } else block.context_window = Number(win);
		if (mt) block.max_tokens = Number(mt); else if (form.explicit_max) block.max_tokens = null;
		ui.setEd({ ask: null });
		void ui.stage("/api/settings/model", { block });
	};
	return (
		<>
			<p className="setup-note">{m.configured ? "Change the model. A new model or provider takes effect when bots restarts." : "Add a model. Until then your messages wait, and nothing is lost."}</p>
			{all.length > 1 ? (
				<Row k="Provider">
					<div className="choice-list" role="radiogroup" aria-label="Provider">
						{all.map((p) => (
							<label key={p.kind} className="chk">
								<input type="radio" name="model-provider" value={p.kind} checked={!!prov && p.kind === prov.kind} onChange={() => ui.switchProvider(m, p.kind)} />
								{" "}<b>{p.label}</b>{p.line ? <span className="sub">{" " + p.line}</span> : null}
							</label>
						))}
					</div>
				</Row>
			) : prov ? <Row k="Provider">{prov.label}{prov.line ? <Help>{prov.line}</Help> : null}</Row> : null}
			{prov && prov.kind === "openai" ? (
				<>
					{ui.ed.found && ui.ed.found.length ? (
						<Row k="Found on this computer">
							<div className="actions">{ui.ed.found.map((x: Json) => <button key={x.base_url} className="btn primary" type="button" onClick={() => { ui.usePreset({ label: x.label, base_url: x.base_url, key: false }); void ui.listModels(); }}>{"Use " + x.label + " (" + x.models + (x.models === 1 ? " model)" : " models)")}</button>)}</div>
							<Help>It answers on this computer now. bots will list its models for you.</Help>
						</Row>
					) : null}
					<Row k="Start from"><div className="actions">{PRESETS.map((p) => <button key={p.label} className="btn" type="button" onClick={() => ui.usePreset(p)}>{p.label}</button>)}</div><Help>{PRESET_HELP}</Help></Row>
				</>
			) : null}
			{prov && prov.sign_in ? <SignInRow prov={prov} /> : null}
			{(prov ? prov.fields : []).map((x: Json) => <ProviderRow key={x.key} x={x} />)}
			<Row k="Model">
				{listed && listed.length
					? <Pick k="id" then={onModelPicked} opts={[...(listed.some((x: Json) => x.id === f.id) ? [] : [[id, id ? id + " (typed)" : "Choose a model…"] as [string, string]]), ...listed.map((x: Json): [string, string] => [x.id, x.id + (x.context ? " · " + kTokens(x.context) + " context" : "")])]} />
					: hosted ? <span className="muted">{ui.ed.listing ? "Loading the models…" : "No models"}</span> : <Field k="id" label="Model id" />}
				{hosted ? null : <div className="actions"><button className="btn" type="button" disabled={ui.ed.busy} onClick={() => void ui.listModels()}>{ui.ed.listing ? "Asking the server…" : listed ? "List again" : "List models"}</button></div>}
				{ui.ed.listMsg ? <div className="error-line" role="status">{ui.ed.listMsg}</div> : null}
				<Help>{hosted ? "Every model " + prov.label + " offers that can work as a persona." : listed && ui.ed.hidden ? ui.ed.hidden + " that the server says cannot call tools are left out: they answer, but never use their tools." : "List models asks the server which models it has. Pick one that can call tools."}</Help>
			</Row>
			<Row k="Thinking"><Pick k="thinking" opts={["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((v): [string, string] => [v, cap(v)])} /><Help>{"More thinking is slower" + (hosted ? " and costs more." : ". A level above off needs a context window of at least 131,072.")}</Help></Row>
			<Row k="Context window">
				<Pick k="window" opts={[...(hosted ? [["auto", "The model's own, up to 262,144 (recommended)"] as [string, string]] : []), ["98304", "98,304"], ["131072", "131,072" + (hosted ? "" : " (recommended)")], ["262144", "262,144"], ["other", "Other…"]]} />
				{f.window === "other" ? <Field k="window_other" inputMode="numeric" label="Context window in tokens" /> : null}
				<Help>{hosted ? "How much of a conversation the model sees at once. More costs more per run." : "Only describes the server; set its own context length to match."}</Help>
			</Row>
			<Row k="Longest reply"><Field k="max_tokens" inputMode="numeric" placeholder="the default" label="Longest reply in tokens" /><Help>Leave empty for the default.</Help></Row>
			<Row k="Pictures"><label className="chk"><input type="checkbox" checked={!!f.images} onChange={(ev) => ui.setForm({ images: ev.target.checked })} /> The model can look at pictures</label></Row>
			<p className="setup-note">{m.models > 1 ? "This changes the default model, " + m.name + ". The other entries of models:, the provider label and the compatibility flags are changed in bots.yaml by hand." : hosted ? "bots keeps the key and the sign-in in its config folder, readable only by you." : "The provider label and the compatibility flags are changed in bots.yaml by hand."}</p>
			<FormActions save={() => void save()} />
		</>
	);
}

/** Sign in with the provider (ChatGPT): a button that opens its page, then a box for the address the browser ends on when this computer's callback is out of the browser's reach (a phone on the tailnet). */
function SignInRow({ prov }: { prov: Json }) {
	const ui = useUi();
	const st = ui.ed.signin || { state: "idle", signed_in: false };
	const busy = ui.ed.signinBusy;
	if (st.state === "waiting")
		return (
			<Row k="Sign-in">
				<p role="status">{st.said || "Waiting for the sign-in…"}</p>
				{st.url ? <p><a className="btn primary" href={st.url} target="_blank" rel="noopener">Open OpenAI's sign-in page</a></p> : null}
				<input type="text" className="app-in" value={String(ui.ed.form.signin_code || "")} autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:1455/auth/callback?…" aria-label="The address the browser ended on" onChange={(ev) => ui.setForm({ signin_code: ev.target.value })} />
				<div className="actions">
					<button className="btn" type="button" disabled={busy} onClick={() => void ui.signIn("code", { code: String(ui.edRef.current.form.signin_code || "").trim() })}>Use this address</button>
					<button className="link" type="button" onClick={() => void ui.signIn("cancel")}>Cancel</button>
				</div>
			</Row>
		);
	return (
		<Row k="Sign-in">
			{st.signed_in ? <><p className="tone-ok">Signed in.</p>{st.state === "done" ? <Help>{st.said}</Help> : null}</> : st.state === "failed" ? <p className="error-line" role="status">{st.said}</p> : null}
			<div className="actions">
				<button className={st.signed_in ? "btn" : "btn primary"} type="button" disabled={busy} onClick={() => void ui.signIn("start")}>{st.signed_in ? "Sign in again" : prov.sign_in.button}</button>
				{st.signed_in ? <button className="link" type="button" disabled={busy} onClick={() => void ui.signIn("out")}>Sign out</button> : null}
			</div>
			<Help>{prov.sign_in.line}</Help>
		</Row>
	);
}

/** One field a provider plugin declares, drawn from its description: a line, an address, a choice, or a key file (its name, and a box the key is pasted into once). */
function ProviderRow({ x }: { x: Json }) {
	const ui = useUi();
	const f = ui.ed.form;
	const note = x.help ? <Help>{x.help}</Help> : null;
	if (x.kind === "choice") return <Row k={x.label}><Pick k={x.key} opts={(x.choices || []).map((c: [string, string]): [string, string] => [c[0], c[1]])} />{note}</Row>;
	if (x.kind === "file")
		return (
			<Row k={x.label}>
				{x.required ? null : <Pick k={"pick_" + x.key} opts={[["none", "None: this server does not ask for one"], ["file", "A key, kept in a file only you can read"]]} />}
				{f["pick_" + x.key] === "file" ? (
					<>
						<KeyPaste k="key_paste" label="Paste the key" saved={!!f.key_saved} />
						<Help>{"bots saves it in ~/.config/bots/" + (String(f[x.key] || "").trim() || "…") + ", readable only by you, and never shows it again. Leave it empty to keep the file as it is."}</Help>
						<details><summary className="muted">File name</summary><Field k={x.key} label={x.label + " file name"} />{note}</details>
					</>
				) : null}
			</Row>
		);
	return <Row k={x.label}><Field k={x.key} placeholder={x.placeholder || undefined} label={x.label} />{note}</Row>;
}

// ---- Plugins ----
// Each plugin is a card with a switch. Off keeps its folder in bots.yaml (plugins_off) and stops its code running from the next restart; Remove takes it out.

function PluginsSection({ p, e }: { p: Json; e: Json }) {
	return (
		<>
			<p className="set-lede">A plugin runs inside bots as you, with your files and secrets, so add only code you have read. Turning one off stops its code running from the next restart and keeps it here to turn back on.</p>
			{/* The model providers are always there, so "none yet" is about the plugins the owner adds. */}
			{p.items.length ? <div className="plug-list">{p.items.map((x: Json) => <PluginCard key={x.path || x.spec} x={x} e={e} />)}</div> : null}
			{!p.items.some((x: Json) => x.how !== "always") ? <section className="set-card set-empty"><p>{p.key === "empty" ? "bots.yaml lists no plugins." : p.items.length ? "No other plugins yet." : "No plugins yet."}</p><p className="sub">Add one below, or see docs/plugins.md.</p></section> : null}
			{p.missing.length ? (
				<section className="set-card" aria-label="Needs a look">
					<div className="set-card-h"><h2>Needs a look</h2></div>
					{p.missing.map((m: Json) => (
						<Row key={m.persona} k={cap(m.name)}>
							{m.name + " names " + list(m.tools) + ", which no plugin gives. It still runs, without " + (m.tools.length === 1 ? "that tool" : "those tools") + ". Turn " + (m.tools.length === 1 ? "it" : "them") + " off on its Setup page, or add the plugin that gives " + (m.tools.length === 1 ? "it" : "them") + "."}
							<span className="acts"><a className="link" href={"#/p/" + encodeURIComponent(m.persona) + "/setup"}>Open Setup</a></span>
						</Row>
					))}
				</section>
			) : null}
			{e && e.picker && canEdit(e) ? <section className="set-card" aria-label="Add a plugin"><div className="set-card-h"><h2>Add a plugin</h2></div><AddPlugin e={e} /></section> : null}
		</>
	);
}

/** Whether the plugin will be on after the next restart: what the staged file (or the file) says, else what runs. */
const stagedOn = (x: Json, e: Json) => (e && Array.isArray(e.plugins_off) ? !e.plugins_off.includes(x.path) : x.on);

const People = ({ us }: { us: Json[] }) => <>{us.map((u, i) => <span key={u.id}>{i ? (i === us.length - 1 ? " and " : ", ") : ""}<a className="link" href={"#/p/" + encodeURIComponent(u.id) + "/setup"}>{cap(u.name)}</a></span>)}</>;

function PluginCard({ x, e }: { x: Json; e: Json }) {
	const ui = useUi();
	const { plug } = ui;
	const name: string = x.name || x.spec;
	// Fields only ever get added: a server without the switch has no `on`, `pages` or `how`, and every plugin it lists is on.
	const on = x.on !== false;
	const pages: Json[] = x.pages || [];
	const will = stagedOn({ ...x, on }, e);
	const failed = on && x.state !== "loaded";
	// Loaded, with a part that did not start (its house hooks or its service): older servers send no `problems`.
	const problems: string[] = on && !failed ? x.problems || [] : [];
	const always = x.how === "always";
	const own = x.tools.filter((t: Json) => !t.gives);
	const chips = [
		x.in_repo ? "Comes with bots" : x.path && x.path.startsWith("./plugins/") ? "In your house" : null,
		x.how === "bundled" ? "Loads because bots.yaml has its block" : null,
		x.how === "kept" ? "On because this house already has tasks" : null,
		always ? "Always on" : null,
		x.provides ? "Gives models: " + x.provides.label : null,
		x.provides && x.provides.used ? "Your model runs through it" : null,
		// An opt-in is one switch for several of its tools: counted as what it is, and its tools as tools.
		on && own.length ? plural(own.length, "tool") : null,
		on && x.tools.some((t: Json) => t.gives) ? x.tools.filter((t: Json) => t.gives).map((t: Json) => "Switch: " + t.name).join(", ") : null,
		...pages.map((pg) => "Page: " + pg.label),
		x.claims ? "Settings: " + x.claims + ": in bots.yaml" : null,
		x.service ? "Runs while bots runs" : null,
		problems.length ? "Partly loaded" : null,
	].filter((c): c is string => !!c);
	const swId = "plug-sw-" + name.replace(/[^a-z0-9-]/gi, "-");
	const details: ReactNode[] = [];
	if (failed) details.push(<Row key="state" k="State"><span className="tone-accent">Did not load</span>{x.error ? <Sub>{x.error}</Sub> : null}</Row>);
	if (problems.length) details.push(<Row key="state" k="State"><span className="tone-accent">Partly loaded</span>{problems.map((p, i) => <Sub key={i}>{cap(p) + "."}</Sub>)}<Sub>The rest of it works. bots' log has the details.</Sub></Row>);
	if (x.path) details.push(<Row key="folder" k="Folder"><Mono>{x.path}</Mono></Row>);
	for (const t of x.tools) details.push(<ToolRow key={"t:" + t.name} t={t} />);
	if (x.tools.some((t: Json) => !t.used_by.length)) details.push(<p key="unused" className="set-hint">A tool that is not used yet is turned on from a persona's Setup page.</p>);
	for (const k of x.skipped) details.push(<Row key={"s:" + k.name} k="Left out">{"Not installed: " + k.name + ", because " + k.why + "."}</Row>);
	if (e && canEdit(e) && x.how !== "bundled" && x.how !== "kept" && !always) details.push(<RemoveRow key="remove" x={x} name={name} />);
	if (x.how === "kept") details.push(<p key="kept" className="set-hint">It comes with bots. This house had tasks before they became a plugin, so it stays on without a line in bots.yaml. Turn it off here; the tasks stay in the house for when it is on again.</p>);
	if (always) details.push(<p key="always" className="set-hint">It comes with bots and every house has it: a model entry in bots.yaml with no kind: is read by it, so it cannot be turned off or removed. Change the model on the Model tab.</p>);
	if (x.how === "bundled") details.push(<p key="bundled" className="set-hint">{"It comes with bots and loads because bots.yaml has its " + (x.claims || name) + ": block. Turn it off here, or take the block out of bots.yaml by hand to remove it."}</p>);
	return (
		<section className={"plug" + (will ? "" : " off")} aria-label={name}>
			<div className="plug-head">
				<span className="plug-mark" style={{ ["--h" as string]: String(hue(name)) }} aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
				<div className="plug-main">
					<div className="plug-name"><label htmlFor={swId}>{name}</label>{will !== on ? <span className="chip wait">{will ? "On after restart" : "Off after restart"}</span> : null}</div>
					<p className="plug-about">{on ? x.description || "No description." : "Off. Its code does not run, so bots knows only its folder."}</p>
					{chips.length ? <div className="chips">{chips.map((c, i) => <span key={i} className="chip">{c}</span>)}</div> : null}
				</div>
				<div className="plug-switch">
					{/* A button drawn as a track and a knob, not a checkbox: Safari draws a checkbox marked as a switch its own way. It never flips on the
					    click itself: the server stages the change (or asks first), and the page draws what it answered. */}
					<button type="button" role="switch" className="switch" id={swId} aria-checked={will ? "true" : "false"} disabled={always || !canEdit(e) || plug.busy || failed} aria-label={(will ? "Turn off " : "Turn on ") + name} onClick={() => void ui.switchPlugin(x, will ? "off" : "on", false)}>
						<span className="knob" aria-hidden="true" />
					</button>
				</div>
			</div>
			{plug.off && plug.off.path === x.path ? <OffConfirm x={x} name={name} /> : null}
			{plug.msg && plug.at === x.path ? <div className="error-line" role="status">{plug.msg}</div> : null}
			{details.length ? <Disclose k={"settings:plugin:" + name} className="set-more" summary={on ? "Tools and details" : "Its folder"}>{details}</Disclose> : null}
		</section>
	);
}

function OffConfirm({ x, name }: { x: Json; name: string }) {
	const ui = useUi();
	const holders: Json[] = ui.plug.off!.holders;
	return (
		<div className="confirm" role="group" aria-label={"Turn off " + name}>
			<p><b>{"Turn " + name + " off?"}</b></p>
			<p className="muted">{"From the next restart its code does not run" + ((x.pages || []).length ? ", its page leaves the sidebar" : "") + " and its tools are not offered. It stays in bots.yaml, ready to turn back on."}</p>
			{holders.length ? <p className="muted">{list(holders.map((u) => cap(u.name))) + (holders.length === 1 ? " uses" : " use") + " its tools (" + list([...new Set(holders.flatMap((u) => u.tools as string[]))]) + ") and will work without them."}</p> : null}
			<div className="actions">
				<button className="btn primary" disabled={ui.plug.busy} onClick={() => void ui.switchPlugin(x, "off", true)}>Turn off</button>
				<button className="link" onClick={() => ui.setPlug({ off: null })}>Cancel</button>
			</div>
		</div>
	);
}

/** A tool is one group: its name and what it says, what it does, then one line of whether it works here and who uses it. */
function ToolRow({ t }: { t: Json }) {
	return (
		<Row k={t.label}>
			<Mono>{t.name}</Mono>{" · " + t.says}
			{t.line ? <Sub>{t.line}</Sub> : null}
			<span className="sub">{t.available === null ? <span className="tone-ok">Works on this computer</span> : <span className="tone-accent">{"Not available here: " + t.available}</span>}{" · "}{t.used_by.length ? <>Used by <People us={t.used_by} /></> : "Not used yet"}</span>
			{t.warning ? <Sub>{"Its author adds: " + t.warning}</Sub> : null}
			{t.min_timeout ? <Sub>{"Needs runs of at least " + t.min_timeout}</Sub> : null}
			{t.helpers_of.length ? <span className="sub">Helpers of <People us={t.helpers_of} /> may use it</span> : null}
		</Row>
	);
}

function RemoveRow({ x, name }: { x: Json; name: string }) {
	const ui = useUi();
	const { plug } = ui;
	if (plug.remove && plug.remove.spec === x.spec) {
		const r = plug.remove;
		return (
			<div className="confirm" role="group" aria-label={"Remove " + name}>
				<p><b>{"Remove " + name + "?"}</b></p>
				{r.holders.length ? <p className="muted">{list(r.holders.map((u) => cap(u.name))) + (r.holders.length === 1 ? " uses" : " use") + " its tools (" + list([...new Set(r.holders.flatMap((u) => u.tools as string[]))]) + "). They keep the name, the tool stops being offered, and you get a notice. You can turn it off on their Setup pages first."}</p> : <p className="muted">No persona uses its tools.</p>}
				{r.lost.length ? <p className="muted">This also removes a comment: {r.lost.map((c, i) => <span key={i} className="mono">{c + " "}</span>)}</p> : null}
				{plug.msg ? <div className="error-line" role="status">{plug.msg}</div> : null}
				<div className="actions">
					<button className="btn primary" disabled={plug.busy} onClick={() => void ui.removePlugin(x.spec, true)}>{"Remove " + name}</button>
					<button className="link" onClick={() => ui.setPlug({ remove: null })}>Cancel</button>
				</div>
			</div>
		);
	}
	return <div className="set-row"><div className="k">Plugin</div><div className="v"><button className="link" onClick={() => void ui.removePlugin(x.spec, false)}>{"Remove " + name}</button>{plug.msg && !plug.remove ? <div className="error-line" role="status">{plug.msg}</div> : null}</div></div>;
}

function AddPlugin({ e }: { e: Json }) {
	const ui = useUi();
	const { plug } = ui;
	if (!canEdit(e)) return null;
	if (plug.step === "") {
		const offers: Json[] = e.picker;
		const choices = offers.flatMap((o) => o.choices.map((c: Json) => ({ ...c, from: o.label })));
		return (
			<>
				<p className="sub">Folders in plugins/ in your house, and the plugins that come with bots. You look inside one before it is added.</p>
				{choices.length ? (
					<div className="plug-offers">
						{choices.map((c) => (
							<div key={c.choice} className="plug-offer">
								<span className="plug-mark" style={{ ["--h" as string]: String(hue(c.name)) }} aria-hidden="true">{c.name.charAt(0).toUpperCase()}</span>
								<div className="plug-main"><div className="plug-name">{c.name}</div><p className="plug-about">{c.from}</p></div>
								<button className="btn" onClick={() => ui.setPlug({ choice: c.choice, step: "ask", look: null, typed: "", msg: "" })}>Look inside…</button>
							</div>
						))}
					</div>
				) : <p className="sub">Nothing to add yet. A plugin is a folder with an index.ts in it, in plugins/ in your house or among the plugins that come with bots. Put it there, then come back.</p>}
				{offers.filter((o) => !o.usable).map((o) => <Sub key={o.label}>{o.label + " is left out: " + o.why + "."}</Sub>)}
				{plug.msg && !plug.at ? <div className="error-line" role="status">{plug.msg}</div> : null}
			</>
		);
	}
	const name = plug.choice.slice(plug.choice.indexOf(":") + 1);
	if (plug.step === "ask")
		return (
			<Row k={"Look inside " + name}>
				<div className="confirm" role="group" aria-label={"Look inside " + name}>
					<p><b>{"See what " + name + " gives?"}</b></p>
					<p className="muted">bots runs this plugin's code once, as you, to list its tools. Do this only for code you have read or trust. It may load code from outside its folder, which bots does not check.</p>
					{plug.msg ? <div className="error-line" role="status">{plug.msg}</div> : null}
					<div className="actions">
						<button className="btn primary" disabled={plug.busy} onClick={() => void ui.lookAt()}>{plug.busy ? "Running it…" : "Run it and show me its tools"}</button>
						<button className="link" disabled={plug.busy} onClick={ui.stopAdding}>Cancel</button>
					</div>
				</div>
			</Row>
		);
	const L = plug.look;
	return (
		<>
			<Row k={"Look at " + L.name}>
				{L.description ? L.description : null}
				<Sub>{plural(L.files.count, "file") + ": " + L.files.names.join(", ") + (L.files.count > L.files.names.length ? ", …" : "")}</Sub>
				{L.tools.map((t: Json) => <span key={t.name} className="sub"><Mono>{t.name}</Mono>{" · " + t.says + (t.available ? " · Not available here: " + t.available : "") + (t.warning ? " · Its author adds: " + t.warning : "")}</span>)}
				{L.tools.length ? null : <Sub>It gives no tools.</Sub>}
				{L.skipped.map((k: Json) => <Sub key={k.name}>{"Left out: " + k.name + ", because " + k.why + "."}</Sub>)}
				{L.problem ? <div className="error-line" role="status">{L.problem}</div> : null}
			</Row>
			{!L.problem ? (
				<Row k={"Add " + L.name}>
					<div className="confirm" role="group" aria-label={"Add " + L.name}>
						<p><b>{"Add " + L.name + " to your house?"}</b></p>
						<p className="muted">{"From the next restart its code runs inside bots, as you. Type " + L.name + " to add it."}</p>
						<input type="text" className="app-in" value={plug.typed} autoComplete="off" spellCheck={false} aria-label={"Type " + L.name + " to add it"} data-key={fieldKey("typed")} onChange={(ev) => ui.setPlug({ typed: ev.target.value })} />
						{plug.msg ? <div className="error-line" role="status">{plug.msg}</div> : null}
						<div className="actions">
							<button className="btn primary" disabled={plug.busy || plug.typed !== L.name} onClick={() => void ui.addNow()}>{"Add " + L.name}</button>
							<button className="link" disabled={plug.busy} onClick={ui.stopAdding}>Cancel</button>
						</div>
					</div>
				</Row>
			) : <div className="actions"><button className="link" onClick={ui.stopAdding}>Close</button></div>}
		</>
	);
}

// ---- System: who can open this page, updates, notifications, this computer ----

function AccessSection({ e }: { e: Json }) {
	const a = e.access;
	return (
		<>
			<Head title="Who can open this page" />
			<Row k="Address"><Mono>{a.bind + ":" + a.port}</Mono><Sub>{a.bind === "127.0.0.1" || a.bind === "localhost" ? "Only this computer can reach bots at this address." : "Other computers can reach bots at this address."}</Sub></Row>
			<Row k="Other names it answers to">{a.allowed_hosts.length ? a.allowed_hosts.map((x: string) => <Mono key={x}>{x + " "}</Mono>) : "None"}<Sub>Extra Host names, for something like Tailscale Serve.</Sub></Row>
			<p className="setup-note">Change these in bots.yaml by hand, since a wrong value could lock you out. Another browser is let in under Devices, below.</p>
		</>
	);
}

function UpdatesSection({ d }: { d: Json }) {
	const ui = useUi();
	const { upd } = ui;
	const v = upd.view || d.update;
	if (!v) return <Head title="Updates" />;
	if (v.why_not) return <><Head title="Updates" /><p className="muted">{v.why_not}</p></>;
	const here = v.tag || "v" + v.version;
	const status = upd.phase ? <p className={upd.phase === "back" ? "" : "muted"} role="status">{upd.said}</p> : null;
	if (upd.phase && upd.phase !== "back") return <><Head title="Updates" /><Row k="Running"><Mono>{here}</Mono></Row>{status}</>;
	return (
		<>
			<Head title="Updates" />
			<Row k="Running"><Mono>{here}</Mono></Row>
			{status}
			{v.latest && v.available ? (
				<>
					<Row k="New version"><span><Mono>{v.latest.tag}</Mono>{v.latest.url ? <span>{" · "}<a href={v.latest.url} target="_blank" rel="noopener">What changed</a></span> : null}</span></Row>
					{upd.confirm === v.latest.tag ? (
						<div className="confirm" role="group" aria-label="Update">
							<p><b>{"Update to " + v.latest.tag + " now?"}</b></p>
							<p className="muted">{"bots downloads it next to the version you run, waits until nothing is running, and restarts on it. Your house, personas and settings stay as they are. If it does not start, bots goes back to " + here + " by itself."}</p>
							<div className="actions">
								<button className="btn primary" disabled={upd.busy} onClick={() => void ui.updateNow(v.latest.tag)}>Update and restart</button>
								<button className="link" disabled={upd.busy} onClick={() => ui.setUpd({ confirm: "" })}>Not now</button>
							</div>
						</div>
					) : <div className="actions"><button className="btn primary" onClick={() => ui.setUpd({ confirm: v.latest.tag })}>{"Update to " + v.latest.tag}</button></div>}
				</>
			) : v.latest ? <p className="muted">{"This is the newest version" + (v.checked_at ? ", checked " + clock(new Date(v.checked_at)) : "") + "."}</p> : null}
			{v.error ? <p className="error-line">{"Could not check: " + v.error}</p> : null}
			{upd.msg ? <p className="error-line">{upd.msg}</p> : null}
			<div className="actions">
				<button className="btn" disabled={upd.busy} onClick={() => void ui.checkUpdates()}>{upd.busy ? "Checking…" : "Check for updates"}</button>
				{v.previous && v.previous !== here && !v.previous_blocked ? (upd.confirm === "back:" + v.previous
					? <span><button className="btn" disabled={upd.busy} onClick={() => void ui.updateNow(v.previous)}>{"Go back to " + v.previous + " and restart"}</button>{" "}<button className="link" onClick={() => ui.setUpd({ confirm: "" })}>Not now</button></span>
					: <button className="link" onClick={() => ui.setUpd({ confirm: "back:" + v.previous })}>{"Go back to " + v.previous}</button>) : null}
			</div>
			{v.previous && v.previous !== here && v.previous_blocked ? <p className="muted">{"Going back to " + v.previous + " is not offered: " + here + " changed how your house keeps its data, and " + v.previous + " cannot read it."}</p> : null}
		</>
	);
}

// Notifications on this device (Web Push, src/push.ts). The service worker is /sw.js; a subscription is sent to bots, which pushes when the
// number of waiting approvals rises.
type PushState = "" | "insecure" | "unsupported" | "denied" | "on" | "off";
async function pushState(): Promise<PushState> {
	if (typeof window === "undefined" || !window.isSecureContext) return "insecure";
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
	if (Notification.permission === "denied") return "denied";
	const reg = await navigator.serviceWorker.getRegistration("/");
	const sub = reg && (await reg.pushManager.getSubscription());
	return sub ? "on" : "off";
}
const bytesOf = (b64u: string) => Uint8Array.from(atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (b64u.length % 4)) % 4)), (c) => c.charCodeAt(0));
const deviceLabel = () => { const u = navigator.userAgent || ""; return /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac OS X/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "a browser"; };
const PUSH_WORDS: Record<string, string> = {
	insecure: "This browser opened bots over plain http from another computer, so it cannot get notifications. Open bots through Tailscale Serve (an https address), or on the computer bots runs on.",
	unsupported: "This browser cannot get notifications from a page. On an iPhone or iPad, add this page to the Home Screen first (Share, Add to Home Screen), open it from there, and come back here.",
	denied: "Notifications for this page are blocked in the browser's settings. Allow them there, then reload.",
	off: "Get a notification on this device when an approval is waiting, even with the page closed. It says how many wait, never what a card holds.",
	on: "This device gets a notification when an approval is waiting.",
};

export function PushSection() {
	const [push, setPush, pushRef] = useStore<{ state: PushState; busy: boolean; msg: string }>(() => ({ state: "", busy: false, msg: "" }));
	useEffect(() => {
		if (pushRef.current.state) return;
		pushState().then((st) => setPush({ state: st }), () => setPush({ state: "unsupported" }));
	}, [pushRef, setPush]);
	const run = async (f: () => Promise<void>) => {
		setPush({ busy: true, msg: "" });
		try { await f(); } catch (e) { setPush({ msg: (e as Error).message }); } finally { setPush({ busy: false }); }
	};
	const on = () => run(async () => {
		if ((await Notification.requestPermission()) !== "granted") { setPush({ state: "denied" }); return; }
		const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
		await navigator.serviceWorker.ready;
		const { key } = (await api("/api/push")) as { key: string };
		const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytesOf(key) });
		await post("/api/push/subscribe", { subscription: sub.toJSON(), label: deviceLabel() });
		setPush({ state: "on" });
	});
	const off = () => run(async () => {
		const reg = await navigator.serviceWorker.getRegistration("/");
		const sub = reg && (await reg.pushManager.getSubscription());
		if (sub) { await post("/api/push/unsubscribe", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
		setPush({ state: "off" });
	});
	const test = () => run(async () => {
		const r = await post("/api/push/test", {});
		setPush({ msg: r.ok ? "Sent. It arrives in a few seconds." : "bots sent it, but the push service did not take it. Turn notifications off and on again." });
	});
	if (!push.state) return <><Head title="Notifications" /><p className="muted">Checking this browser…</p></>;
	return (
		<>
			<Head title="Notifications" />
			<p className={push.state === "on" ? "" : "muted"}>{PUSH_WORDS[push.state] || PUSH_WORDS.unsupported}</p>
			{push.state === "off" ? <div className="actions"><button className="btn primary" disabled={push.busy} onClick={() => void on()}>Turn on notifications</button></div> : null}
			{push.state === "on" ? <div className="actions"><button className="btn" disabled={push.busy} onClick={() => void test()}>Send a test</button><button className="link" disabled={push.busy} onClick={() => void off()}>Turn off on this device</button></div> : null}
			{push.msg ? <p className="muted" role="status">{push.msg}</p> : null}
		</>
	);
}

const SECRETS: Record<string, string> = {
	keychain: "Kept in your login Keychain.",
	file: "Kept in encrypted files in bots' config folder, with their key beside them (or where BOTS_STORE_KEY points). Anything running as you, and root, can read them. Use full-disk encryption.",
	memory: "Kept in memory only, so they are gone when bots stops.",
};
function ComputerSection({ c }: { c: Json }) {
	const v = c.version ? "bots " + c.version : "Unknown";
	return (
		<>
			<Head title="This computer" />
			<Row k="bots version">{c.sha ? <span>{v}{" · "}<Mono>{c.sha.slice(0, 7)}</Mono></span> : v}</Row>
			<Row k="House folder"><Mono>{c.house}</Mono></Row>
			<Row k="Secrets">{SECRETS[c.secrets.kind] || c.secrets.kind}</Row>
		</>
	);
}
