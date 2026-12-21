// A persona's Setup page (docs/setup-page.md), in tabs of cards: Overview (now, limits, the danger zone), Schedule, Tools (web/setup/Tools.tsx)
// and Knowledge (instructions, memory, skills, corrections). Its schedule, limits, instructions, memory and tools are changed here; for anything else
// the page sends the owner to Admin.
import { useState, type ReactNode } from "react";
import { ago, api, archivedBody, type ApiError, clock, focusOnRender, fullDate, kTokens, load, loadSetup, opened, plural, route, runLink, runStatus, S, shortDay, soon, soonAt, tokensShort, usdWords, useWords, who } from "../lib/index.ts";
import { Avatar } from "../shell/Avatar.tsx";
import { Bar, Card, Row, Sub, TabsNav } from "../ui/Card.tsx";
import { useEscape } from "../ui/escape.ts";
import { Slot } from "../plugins/Slot.tsx";
import { render } from "../ui/rerender.ts";
import { Time } from "../ui/Time.tsx";
import { KeepNotesRow, SetBlock, ToolsTab } from "./Tools.tsx";
import { ExportCard } from "./Share.tsx";
import { canEditSetup, forgetSetup, setupError, setupOf, skillsOf, spanOf as spanIn, type Edit, type Problem, type Schedule, type SetupData, type SetupPersona, type Skill } from "./types.ts";
import { useConnections, useHouse, useSetup, useSkills } from "../data/queries.ts";
import { useEditing, useUi } from "../state/ui.ts";

const spanOf = (s: number) => spanIn(s, plural);
const personaOf = (id: string) => S.personas.find((x) => x.id === id) as SetupPersona | undefined;
const setupHref = (id: string, tab: string) => "#/p/" + encodeURIComponent(id) + "/setup" + (tab === "overview" ? "" : "/" + tab);
/** What the page calls the record of what it was corrected on (personas/<id>/problems.jsonl); one place to change it. */
export const CORRECTIONS = "Corrections";
const PROBLEM_STATE: Record<string, string> = { waiting: "Waiting to see", helped: "It says helped", "did not help": "It says did not help", "came back": "Came back" };
const SETUP_TABS = [["overview", "Overview"], ["schedule", "Schedule"], ["tools", "Tools"], ["knowledge", "Knowledge"]] as const;
const kb = (n: number) => (n < 1024 ? n + " bytes" : (n / 1024).toFixed(1) + " KB");
const lineCount = (t: string) => (t.trim() ? t.replace(/\n$/, "").split("\n").length : 0);

// ---- the page's own forms: when it runs, its limits and its instructions ----

type Which = "schedule" | "limits" | "instructions";
type Form = { schedule: string; runs_per_hour: string; turns: string; timeout: string; daily_tokens: string; session: string; model: string; instructions: string };
/** One form open per persona, with what is typed, whether it is saving, its refusal, and the line a save leaves. */
type EditState = { open: Which | ""; form: Form; busy: boolean; err: string; msg: string };
const blank: EditState = { open: "", form: { schedule: "", runs_per_hour: "", turns: "", timeout: "", daily_tokens: "", session: "", model: "", instructions: "" }, busy: false, err: "", msg: "" };
/** The house offers a choice of model: two entries or more in bots.yaml's models:. */
const choosesModel = (e: Edit | undefined) => (e?.models?.length ?? 0) > 1;
/** A model as the page names it: its name and the model id. */
const modelLine = (m: { name: string; id: string }) => m.name + " (" + m.id + ")";

/** The form's values, from the setup JSON's `edit` block (persona.md as written). */
function formOf(e: Edit, which: Which): Form {
	const f = { ...blank.form };
	if (which === "schedule") f.schedule = e.schedule.join("\n");
	else if (which === "limits") Object.assign(f, { runs_per_hour: e.runs_per_hour == null ? "" : String(e.runs_per_hour), turns: e.turns == null ? "" : String(e.turns), timeout: e.timeout || "", daily_tokens: e.daily_tokens == null ? "" : String(e.daily_tokens), session: e.session, model: e.model ?? "" });
	else f.instructions = e.instructions;
	return f;
}

/** What the form asks the server to set: only what differs from the file, or a sentence when a value is not one the page can send. */
export function editChanges(e: Edit, which: Which, form: Form): Record<string, unknown> | string {
	if (which === "schedule") {
		const list = form.schedule.split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter(Boolean);
		return JSON.stringify(list) === JSON.stringify(e.schedule) ? {} : { schedule: list };
	}
	if (which === "instructions") {
		if (!form.instructions.trim()) return "The instructions cannot be empty: they are what it is told it is.";
		return form.instructions.replace(/\s+$/, "") === e.instructions.replace(/\s+$/, "") ? {} : { instructions: form.instructions };
	}
	const set: Record<string, unknown> = {};
	const num = (k: "runs_per_hour" | "turns", label: string, eff: number | null) => {
		const t = String(form[k]).trim();
		if (t === "" || t === String(e[k] == null ? eff : e[k])) return null;
		if (!/^\d+$/.test(t) || Number(t) < 1) return label + " must be a whole number of 1 or more.";
		set[k] = Number(t);
		return null;
	};
	const bad = num("runs_per_hour", "Runs per hour", e.runs_per_hour) || num("turns", "Tool rounds", e.turns);
	if (bad) return bad;
	const t = String(form.timeout).trim();
	if (t !== "" && t !== (e.timeout || "")) {
		if (!/^\d+[smh]$/.test(t) || /^0+[smh]$/.test(t)) return "The longest run is a number and a unit: 90s, 25m or 2h.";
		set.timeout = t;
	}
	// Its own token cap: empty is none of its own (only the house's caps hold it).
	const d = String(form.daily_tokens).trim();
	if (d !== (e.daily_tokens == null ? "" : String(e.daily_tokens))) {
		if (d === "") set.daily_tokens = null;
		else if (!/^\d+$/.test(d) || Number(d) < 1) return "Tokens a day must be a whole number of 1 or more, or empty for no cap of its own.";
		else set.daily_tokens = Number(d);
	}
	if (form.session !== e.session) set.session = form.session;
	// Its model: empty is the house's default (no bots.model of its own).
	if (choosesModel(e) && form.model !== (e.model ?? "")) set.model = form.model || null;
	return set;
}

type Edits = { st: EditState; open(which: Which): void; close(): void; put(p: Partial<Form>): void; save(): Promise<void> };

function useEdits(id: string): Edits {
	const [st, setSt] = useState<EditState>(blank);
	// An open form holds the page from reloading itself after an update (web/app/controller.ts).
	useEditing(!!st.open);
	const c = setupOf(id);
	const open = (which: Which) => {
		if (!c || !c.edit) return;
		setSt({ open: which, form: formOf(c.edit, which), busy: false, err: "", msg: "" });
		redrawFocus("setup-edit-" + which);
	};
	const close = () => setSt((x) => ({ ...x, open: "", err: "" }));
	const put = (p: Partial<Form>) => setSt((x) => ({ ...x, form: { ...x.form, ...p } }));
	// A save sends only what changed, with the hash the page loaded, and reads the setup back.
	const save = async () => {
		if (st.busy || !st.open || !c || !c.edit) return;
		const set = editChanges(c.edit, st.open, st.form);
		if (typeof set === "string") { setSt((x) => ({ ...x, err: set })); return; }
		if (!Object.keys(set).length) { close(); return; }
		setSt((x) => ({ ...x, busy: true, err: "" }));
		let next: Partial<EditState> = {};
		try {
			await api("/api/personas/" + encodeURIComponent(id) + "/settings", { method: "POST", body: JSON.stringify({ hash: c.edit.hash, set }) });
			next = { open: "", msg: "Saved. It applies from " + who(id) + "’s next run." };
		} catch (err) {
			next = { err: (err as { status?: number }).status ? (err as Error).message : "Bots did not answer, so this page cannot tell whether it was saved. Reload the page to see." };
		} finally {
			await Promise.all([loadSetup(id), load(new Set(["personas"])).catch(() => {})]);
			setSt((x) => ({ ...x, busy: false, ...next }));
			render();
		}
	};
	return { st, open, close, put, save };
}

/** Draws the page now, and puts the focus on an element of it after the draw. */
function redrawFocus(id: string) { focusOnRender(id); render(); }

function EditForm({ which, e, children }: { which: string; e: Edits; children: ReactNode }) {
	return (
		<div className="set-edit" role="group" aria-label={"Edit " + which}>
			{children}
			{e.st.err ? <div className="error-line" role="alert">{e.st.err}</div> : null}
			<div className="actions">
				<button className="btn primary" disabled={e.st.busy} onClick={() => void e.save()}>{e.st.busy ? "Saving…" : "Save"}</button>
				<button className="link" disabled={e.st.busy} onClick={e.close}>Cancel</button>
			</div>
		</div>
	);
}
const EditLink = ({ c, e, which, label }: { c: SetupData | undefined; e: Edits; which: Which; label: string }) =>
	canEditSetup(c) && e.st.open !== which ? <button className="link" aria-label={label} onClick={() => e.open(which)}>Edit</button> : null;
const Saved = ({ e }: { e: Edits }) => (!e.st.open && e.st.msg ? <span className="sub" role="status">{e.st.msg}</span> : null);

function EditInput({ pid, e, k, attrs }: { pid: string; e: Edits; k: "runs_per_hour" | "turns" | "timeout" | "daily_tokens"; attrs: React.InputHTMLAttributes<HTMLInputElement> }) {
	return <input type="text" className="app-in" value={e.st.form[k]} autoComplete="off" spellCheck={false} data-key={"setup-edit:" + pid + ":" + k} onChange={(ev) => e.put({ [k]: ev.target.value })} {...attrs} />;
}

const shortSpan = (s: number) => (s % 3600 === 0 ? s / 3600 + "h" : s % 60 === 0 ? s / 60 + "m" : s + "s");

function LimitsForm({ id, c, e }: { id: string; c: SetupData & { edit: Edit }; e: Edits }) {
	const d = c.edit.defaults;
	return (
		<EditForm which="limits" e={e}>
			<Row k="Runs per hour"><EditInput pid={id} e={e} k="runs_per_hour" attrs={{ id: "setup-edit-limits", inputMode: "numeric", placeholder: String(d.runs_per_hour), "aria-label": "Runs per hour" }} /><Sub>{"It pauses and asks you past this. The house uses " + d.runs_per_hour + "."}</Sub></Row>
			<Row k="Tool rounds"><EditInput pid={id} e={e} k="turns" attrs={{ inputMode: "numeric", placeholder: String(d.turns), "aria-label": "Tool rounds per run" }} /><Sub>{"Per run. The house uses " + d.turns + "."}</Sub></Row>
			<Row k="Longest run"><EditInput pid={id} e={e} k="timeout" attrs={{ placeholder: shortSpan(d.timeout_secs), "aria-label": "Longest run" }} /><Sub>{"Like 90s, 25m or 2h. The house uses " + spanOf(d.timeout_secs) + "."}</Sub></Row>
			<Row k="Tokens a day"><EditInput pid={id} e={e} k="daily_tokens" attrs={{ inputMode: "numeric", placeholder: "No cap of its own", "aria-label": "Tokens a day" }} /><Sub>Past this, its schedules, jobs, messages from other bots, goals and agents’ requests wait until midnight; your own messages still run. Empty: only the house’s caps.</Sub></Row>
			<Row k="Conversation">
				<select className="app-in" aria-label="Conversation" data-key={"setup-edit:" + id + ":session"} value={e.st.form.session} onChange={(ev) => e.put({ session: ev.target.value })}>
					{[["continuous", "Keeps one conversation from run to run"], ["fresh", "Starts each run fresh"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
				</select>
			</Row>
			{choosesModel(c.edit) ? (
				<Row k="Model">
					<select className="app-in" aria-label="Model" data-key={"setup-edit:" + id + ":model"} value={e.st.form.model} onChange={(ev) => e.put({ model: ev.target.value })}>
						{c.edit.models!.filter((m) => m.default).map((m) => <option key="" value="">{"The house’s default, " + modelLine(m)}</option>)}
						{c.edit.models!.map((m) => <option key={m.name} value={m.name}>{modelLine(m) + (m.provider ? " · " + m.provider : "")}</option>)}
					</select>
					<Sub>For its runs, helpers and upkeep. Browser checks, goal checks and builds stay on the house’s default.</Sub>
				</Row>
			) : null}
		</EditForm>
	);
}

/** The model it runs on, as the Limits card says it: its own, or the house's default. */
function modelNow(e: Edit): string {
	const own = e.model ? e.models!.find((m) => m.name === e.model) : undefined;
	if (own) return modelLine(own);
	const def = e.models!.find((m) => m.default);
	return "The house’s default" + (def ? ", " + modelLine(def) : "");
}

// ---- Overview ----

type Confirms = { newSession: boolean; setNewSession(v: boolean): void };

async function sessionAction(id: string, action: "new" | "compact") {
	try {
		await api("/api/personas/" + encodeURIComponent(id) + "/session", { method: "POST", body: JSON.stringify({ action }) });
	} catch (err) {
		alert((err as Error).message);
	}
	soon("personas", "sessions", "status");
}

function Busy({ className, onPress, children, ...rest }: { className: string; onPress(): Promise<void>; children: ReactNode; "aria-expanded"?: "true" | "false" }) {
	const [busy, setBusy] = useState(false);
	return <button className={className} disabled={busy} onClick={async () => { setBusy(true); await onPress(); }} {...rest}>{children}</button>;
}

function NowCard({ id, p, c, conf }: { id: string; p: SetupPersona; c: SetupData | undefined; conf: Confirms }) {
	const last = useHouse().runs.find((r) => r.persona === id);
	const s = p.session;
	const canSession = !!s && s.mode === "continuous" && s.conv != null && !s.upkeep && !s.compacting;
	return (
		<Card title="Now">
			{p.name ? <Row k="Id"><span className="mono">{id}</span></Row> : null}
			<Row k="This hour"><b>{p.runs_last_hour}</b>{" of " + p.bots.runs_per_hour + " runs"}</Row>
			{p.owner_paused || S.housePaused ? <Row k="Paused by you"><span className="accent">{(p.owner_paused ? "since " + clock(new Date(p.owner_paused)) : "with every bot, since " + clock(new Date(S.housePaused!))) + "; resume it in its chat"}</span></Row> : null}
			{p.muted ? <Row k="Muted"><span className="accent">{"after 5 failures in an hour, since " + clock(new Date(p.muted.at)) + "; unmute it in its chat"}</span></Row> : null}
			{p.paused ? <Row k="Paused"><span className="accent">{"until " + clock(new Date(p.paused)) + ", for its hourly runs"}</span></Row> : null}
			{p.spend ? <Row k="Today"><span className={p.spend.level === "ok" ? "" : "accent"}>{useWords(p.spend) + usdWords(p.spend.cost)}</span>{p.spend.level === "reached" ? <Sub>Its unattended work waits until midnight; your messages still run.</Sub> : p.spend.level === "near" ? <Sub>Near its cap for today.</Sub> : null}</Row> : null}
			<Row k="Next run">{p.next_fire ? <b><Time at={p.next_fire} as={soonAt} /></b> : "Wakes only for messages"}</Row>
			{last ? <Row k="Last run"><a className="link" href={runLink(last.id, last.started)}>{runStatus(last).text + " " + ago(last.started)}</a></Row> : null}
			{c ? <Row k="Conversation">{c.session === "fresh" ? "Starts each run fresh, with only its memory, skills and files" : "Keeps one conversation from run to run, and summarizes it when it gets long"}</Row> : null}
			{s && (s.mode === "fresh" || (s.mode === "continuous" && s.tokens != null) || canSession) ? (
				<Row k="Session">
					{s.mode === "fresh" ? "Starts every run afresh" : s.tokens != null ? <>Context <b>{kTokens(s.tokens)}</b>{(s.window ? " of " + kTokens(s.window) : "") + ", compacts past " + kTokens(s.compact_at ?? 0)}</> : null}
					{canSession ? (
						<span className="sub">
							<Busy className="link" onPress={() => sessionAction(id, "compact")}>Compact now</Busy>{" "}
							<button className="link" aria-expanded={conf.newSession ? "true" : "false"} onClick={() => conf.setNewSession(!conf.newSession)}>New session</button>
						</span>
					) : null}
				</Row>
			) : null}
			{conf.newSession ? (
				// What a new session keeps and what it does not, before it starts.
				<div className="confirm" role="group" aria-label="Start a new session">
					<p><b>{"Start a new session for " + who(id) + "?"}</b></p>
					<p className="muted">{who(id) + " first gets one turn to save what matters to its memory. Then it starts over with its memory and persona.md; nothing else of this conversation comes along. The conversation stays readable here."}</p>
					<div className="actions">
						<Busy className="btn primary" onPress={async () => { await sessionAction(id, "new"); conf.setNewSession(false); }}>Start new session</Busy>
						<button className="link" onClick={() => conf.setNewSession(false)}>Cancel</button>
					</div>
				</div>
			) : null}
		</Card>
	);
}

function LimitsCard({ id, p, c, e }: { id: string; p: SetupPersona; c: SetupData | undefined; e: Edits }) {
	return (
		<Card title="Limits" aside={<EditLink c={c} e={e} which="limits" label="Edit limits" />}>
			{e.st.open === "limits" && c && c.edit ? <LimitsForm id={id} c={c as SetupData & { edit: Edit }} e={e} /> : (
				<>
					<Saved e={e} />
					<Row k="Runs per hour">{"Pauses and asks you past " + p.bots.runs_per_hour}</Row>
					<Row k="Each run">{"Up to " + plural(p.bots.turns, "tool round") + " and " + spanOf(p.bots.timeout_secs)}</Row>
					<Row k="Tokens a day">{p.spend && p.spend.cap != null ? "Its unattended work waits past " + tokensShort(p.spend.cap) + " tokens" : "No cap of its own"}</Row>
					{c && choosesModel(c.edit) ? <Row k="Model">{modelNow(c.edit!)}</Row> : null}
				</>
			)}
		</Card>
	);
}

// ---- Schedule ----

function ScheduleRow({ sc }: { sc: Schedule }) {
	const own = sc.source === "own";
	return (
		<div className="sched">
			<div className="head">
				<span className="name">{own ? sc.id : "Yours"}</span>
				<span>{sc.kind === "cron" ? "repeats" : "once"}</span>
				<span className="mono">{sc.kind === "cron" ? sc.cron : fullDate(sc.at!) || sc.at}</span>
				{sc.fired ? <span>already fired</span> : sc.next_fire ? <span>next <Time at={sc.next_fire} as={soonAt} /></span> : null}
			</div>
			<div className={"text" + (own ? "" : " muted")}>{own ? sc.note : "Set in persona.md."}</div>
		</div>
	);
}

function ScheduleTab({ id, p, c, e }: { id: string; p: SetupPersona; c: SetupData | undefined; e: Edits }) {
	return (
		<>
			<Card title="When it runs" aside={<EditLink c={c} e={e} which="schedule" label="Edit when it runs" />}>
				{e.st.open === "schedule" && c && c.edit ? (
					<EditForm which="schedule" e={e}>
						<Row k="Schedule">
							<textarea className="app-in" id="setup-edit-schedule" rows={4} placeholder="45 6 * * *" aria-label="Schedule, one cron line per line" data-key={"setup-edit:" + id + ":schedule"} value={e.st.form.schedule} onChange={(ev) => e.put({ schedule: ev.target.value })} />
							<Sub>One line per time it runs: minute, hour, day of month, month, day of week. 45 6 * * * is 6:45 every day; 0 9 * * 1-5 is 9:00 on weekdays. Leave it empty and it wakes only for messages.</Sub>
						</Row>
					</EditForm>
				) : null}
				<Saved e={e} />
				<Row k="Schedule">{p.schedules.length ? p.schedules.map((sc, i) => <ScheduleRow key={i} sc={sc} />) : "Wakes only for messages"}</Row>
				{p.schedule_errors.map((x, i) => <div key={i} className="error-line">{"Not firing: " + x}</div>)}
				<Row k="Next run">{p.next_fire ? <b><Time at={p.next_fire} as={soonAt} /></b> : "Wakes only for messages"}</Row>
				{c ? <Row k="Weekly review">{c.reflect === "weekly" ? "Reviews its own week once a week" : "Off"}</Row> : null}
			</Card>
			{c && c.jobs.length ? (
				<Card title="Scripts" aside={plural(c.jobs.length, "script")}>
					{c.jobs.map((j, i) => (
						<Row key={i} k="Script">
							<span className="mono">{j.script}</span>
							<Sub>{j.cron + ", " + (j.to === "persona" ? "its output comes here" : "its output goes to you") + ", stops after " + spanOf(j.timeout_secs)}</Sub>
							{j.problem ? <span className="sub" style={{ color: "var(--accent)" }}>{"Not running: " + j.problem}</span> : null}
						</Row>
					))}
				</Card>
			) : null}
		</>
	);
}

// ---- Knowledge ----

const SKILL_STATE: Record<string, string> = { active: "Active", stale: "Stale", archived: "Archived" };
/** An archived skill's text, fetched when its block is opened; the setup JSON carries only the active ones. */
const archivedAsked = new Set<string>();
async function askArchived(id: string, name: string) {
	const key = id + "/" + name;
	if (archivedAsked.has(key)) return;
	archivedAsked.add(key);
	try {
		const r = (await api("/api/personas/" + encodeURIComponent(id) + "/skills/" + encodeURIComponent(name))) as { body?: string };
		archivedBody[key] = r.body || "(empty)";
	} catch (e) {
		archivedBody[key] = "Could not read it: " + (e as Error).message;
	}
	archivedAsked.delete(key);
	if (route().view === "setup") render();
}

function SkillBlock({ id, c, sk, confirm, setConfirm }: { id: string; c: SetupData; sk: Skill; confirm: boolean; setConfirm(v: boolean): void }) {
	const key = id + "/" + sk.name;
	const blockKey = "setup:" + id + ":skill:" + sk.name;
	const archived = sk.state === "archived";
	let body = (c.skills.find((x) => x.name === sk.name) || ({} as Skill)).body;
	if (archived) {
		body = archivedBody[key];
		if (body === undefined && opened.has(blockKey)) void askArchived(id, sk.name);
	}
	const act = async (path: string, method: string) => {
		try {
			await api("/api/personas/" + encodeURIComponent(id) + "/skills/" + encodeURIComponent(sk.name) + path, { method });
		} catch (err) {
			alert((err as Error).message);
		}
		setConfirm(false);
		soon("skills");
	};
	return (
		<SetBlock k={blockKey} title={"Skill: " + sk.name + (sk.state && sk.state !== "active" ? ", " + sk.state : "")} note={sk.summary} onOpen={() => { if (archived && archivedBody[key] === undefined) void askArchived(id, sk.name); }}>
			{sk.state ? <div className="set-row"><div className="k">Use</div><div className="v">{(SKILL_STATE[sk.state] || sk.state) + ", " + plural(sk.reads ?? 0, "read") + " in 30 days, "}{sk.last_read ? <>last read <Time at={sk.last_read} /></> : "never read"}</div></div> : null}
			{body ? <pre className="setup-text">{body}</pre> : null}
			{archived ? <p className="muted">{archivedBody[key] === undefined ? "Archived: out of its prompt until you restore it. Reading it…" : "Archived: out of its prompt until you restore it."}</p> : null}
			{archived ? <div className="actions"><Busy className="link" onPress={() => act("/restore", "POST")}>Restore</Busy></div>
				: confirm ? (
					<div className="confirm" role="group" aria-label={"Delete " + sk.name}>
						<p><b>{"Delete " + sk.name + "?"}</b></p>
						<p className="muted">{who(id) + " loses this playbook from its next context on. The change shows in Activity."}</p>
						<div className="actions">
							<Busy className="btn primary" onPress={() => act("", "DELETE")}>Delete skill</Busy>
							<button className="link" onClick={() => setConfirm(false)}>Cancel</button>
						</div>
					</div>
				) : <div className="actions"><button className="link" onClick={() => setConfirm(true)}>Delete</button></div>}
		</SetBlock>
	);
}

/** The record of what the owner corrected and what it changed for it: read-only, one disclosure, the persona's words as it wrote them. */
function Corrections({ id, c }: { id: string; c: SetupData }) {
	const list = c.problems || [];
	if (!list.length) return <><p>None recorded yet.</p><p className="muted">When it fixes something you marked Not right, it records what went wrong, what it changed and what it expected, and later what happened.</p></>;
	// A quiet problem is counted under its own words, not as waiting.
	const kind = (x: Problem) => (x.quiet ? "quiet" : x.state);
	const count = (st: string) => list.filter((x) => kind(x) === st).length;
	const WORDS: Record<string, string> = { helped: "helped", "did not help": "did not help", "came back": "came back", waiting: "waiting", quiet: "no sign since" };
	const note = list.length + " recorded: " + ["helped", "did not help", "came back", "waiting", "quiet"].filter((st) => count(st)).map((st) => count(st) + " " + WORDS[st]).join(", ");
	const change = (a: Problem["attempts"][number]) => (a.change.tool === "bots_remember" ? "Added a memory line: " + a.change.line
		: a.change.action === "created" ? "Saved a new skill " + a.change.skill : a.change.action === "updated" ? "Changed skill " + a.change.skill : "Kept skill " + a.change.skill + " as it was");
	return (
		<SetBlock k={"setup:" + id + ":problems"} title={CORRECTIONS} note={note}>
			<div className="problems">
				{list.map((pr) => (
					<div key={pr.id} className="pr">
						<div><b>{pr.text}</b><span className="pid">{pr.id}</span></div>
						<div className="st">{pr.quiet ? "No sign of it since " + shortDay(pr.quiet) : PROBLEM_STATE[pr.state]}</div>
						<ol className="attempts">
							{pr.attempts.map((a, i) => (
								<li key={i}>
									{shortDay(a.at) + " · " + change(a) + (a.model !== c.model ? " · under " + a.model : "")}
									<span className="sub">{"Why: " + a.why}</span>
									<span className="sub">{"Expected: " + a.expect}</span>
									{a.outcomes.length ? null : <span className="sub">No outcome yet</span>}
									{a.outcomes.map((o, j) => <span key={j} className="sub">{shortDay(o.at) + " · " + (o.result === "later not right" ? "a later reply that used this skill was marked Not right (not counted: it may be about something else)" : o.by === "bots" ? "came back (its fix for a later Not right named this problem)" : "it says: " + o.result + " — " + o.seen)}</span>)}
								</li>
							))}
						</ol>
					</div>
				))}
			</div>
		</SetBlock>
	);
}

// ---- its memory: read, and the owner's edit of the whole of memory.md ----

/** The memory form: what is typed, the hash the save sends, and after a refusal for a stale hash, what the file holds now. */
type MemoryEdit = { open: boolean; text: string; hash: string; fresh: string | null; busy: boolean; err: string; msg: string };
const noMemoryEdit: MemoryEdit = { open: false, text: "", hash: "", fresh: null, busy: false, err: "", msg: "" };

/** Memory, read-only until Edit memory: then the whole file in a text box, saved with the hash the page loaded (POST .../memory). */
function MemoryBlock({ id, c }: { id: string; c: SetupData }) {
	const [st, setSt] = useState<MemoryEdit>(noMemoryEdit);
	useEditing(st.open);
	const m = c.memory_edit;
	const can = !!(m && m.hash !== null && !m.blocked);
	// A run may write memory.md and its rewrite would replace the edit: Save waits until it ends (the server refuses it too).
	const running = personaOf(id)?.running === true;
	const open = () => {
		if (!m || m.hash === null) return;
		opened.add("setup:" + id + ":memory");
		setSt({ ...noMemoryEdit, open: true, text: m.text, hash: m.hash });
		redrawFocus("setup-edit-memory");
	};
	const save = async () => {
		if (st.busy) return;
		setSt((x) => ({ ...x, busy: true, err: "" }));
		let next: Partial<MemoryEdit> = {};
		try {
			const r = await api("/api/personas/" + encodeURIComponent(id) + "/memory", { method: "POST", body: JSON.stringify({ hash: st.hash, text: st.text }) });
			const moved = r.moved ? " " + plural(r.moved, "older dated note") + " moved to its archive, so the rest fits." : "";
			const over = r.over ? " Its undated lines alone are over " + (m?.max_chars ?? 0) + " characters, so its prompt shows only the end of it." : "";
			next = { open: false, fresh: null, msg: r.already ? "Nothing changed." : "Saved. " + who(id) + " sees it from its next run." + moved + over };
		} catch (err) {
			const e = err as ApiError;
			// A stale hash: the box keeps what was typed, the file as it is now shows under it, and the next Save is against that.
			if (e.status === 409 && e.data?.running) next = { err: e.message };
			else if (e.status === 409 && typeof e.data?.text === "string" && typeof e.data?.hash === "string") next = { err: e.message, fresh: e.data.text, hash: e.data.hash };
			else next = { err: e.status ? e.message : "Bots did not answer, so this page cannot tell whether it was saved. Reload the page to see." };
		} finally {
			await loadSetup(id).catch(() => {});
			setSt((x) => ({ ...x, busy: false, ...next }));
			render();
		}
	};
	if (st.open)
		return (
			<Row k="Memory">
				<div className="set-edit" role="group" aria-label="Edit memory">
					<textarea className="app-in" id="setup-edit-memory" rows={18} spellCheck aria-label="Memory" data-key={"setup-edit:" + id + ":memory"} value={st.text} onChange={(ev) => { const text = ev.target.value; setSt((x) => ({ ...x, text })); }} />
					<Sub>{"Its notes, in every run's prompt up to " + (m?.max_chars ?? 0) + " characters; past that its oldest dated notes move to its archive. A change applies from its next run."}</Sub>
					{st.err ? <div className="error-line" role="alert">{st.err}</div> : null}
					{st.fresh !== null ? (
						<div className="set-fresh">
							<Sub>What its memory holds now</Sub>
							<pre className="setup-text" aria-label="Its memory now">{st.fresh || "(empty)"}</pre>
						</div>
					) : null}
					<div className="actions">
						<button className="btn primary" disabled={st.busy || running} onClick={() => void save()}>{st.busy ? "Saving…" : "Save"}</button>
						<button className="link" disabled={st.busy} onClick={() => setSt(noMemoryEdit)}>Cancel</button>
						{running ? <span className="sub" role="status">{who(id) + " is running; save when it finishes."}</span> : null}
					</div>
				</div>
			</Row>
		);
	const edit = can ? <div className="actions"><button className="link" onClick={open}>Edit memory</button></div> : null;
	const saved = st.msg ? <span className="sub" role="status">{st.msg}</span> : null;
	if (!c.memory.trim())
		return <><Row k="Memory">Nothing saved yet{edit}</Row>{saved}</>;
	return (
		<>
			<SetBlock k={"setup:" + id + ":memory"} title="Memory" note={plural(lineCount(c.memory), "line") + ", " + kb(new Blob([c.memory]).size)}>
				<pre className="setup-text">{c.memory}</pre>
				{edit}
			</SetBlock>
			{saved}
		</>
	);
}

function KnowledgeTab({ id, c, e, confirmSkill, setConfirmSkill }: { id: string; c: SetupData | undefined; e: Edits; confirmSkill: string | null; setConfirmSkill(k: string | null): void }) {
	if (!c) return <p className="muted">Loading.</p>;
	const skills = skillsOf(id) || c.skills;
	return (
		<>
			<Card title="Instructions and memory">
				{e.st.open === "instructions" ? (
					<Row k="Instructions">
						<EditForm which="instructions" e={e}>
							<textarea className="app-in" id="setup-edit-instructions" rows={18} spellCheck aria-label="Instructions" data-key={"setup-edit:" + id + ":instructions"} value={e.st.form.instructions} onChange={(ev) => e.put({ instructions: ev.target.value })} />
							<Sub>What it is told it is, in every run's prompt. A change applies from its next run.</Sub>
						</EditForm>
					</Row>
				) : (
					<SetBlock k={"setup:" + id + ":instructions"} title="Instructions" note={plural(lineCount(c.instructions), "line")}>
						<pre className="setup-text">{c.instructions}</pre>
						{canEditSetup(c) ? <div className="actions"><button className="link" onClick={() => { opened.add("setup:" + id + ":instructions"); e.open("instructions"); }}>Edit instructions</button></div> : null}
					</SetBlock>
				)}
				<Saved e={e} />
				<MemoryBlock id={id} c={c} />
				{c.memory_archive && c.memory_archive.trim() ? <SetBlock k={"setup:" + id + ":memory-archive"} title="Archived memory" note={plural(lineCount(c.memory_archive), "line") + ", " + kb(new Blob([c.memory_archive]).size)}><Sub>Older notes moved out of its memory when it was full or past their until date. It no longer sees them in every run, and finds them with recall.</Sub><pre className="setup-text">{c.memory_archive}</pre></SetBlock> : null}
				{c.keep_notes && c.keep_notes.applies ? <KeepNotesRow id={id} on={c.keep_notes.on} /> : null}
				<Row k="About you">Your profile applies to it too, and it can only add to that through a card you approve. <a className="link" href="#/settings/about">Open About you</a></Row>
			</Card>
			<Card title="Skills" aside={skills.length ? plural(skills.length, "skill") : ""}>
				{skills.length ? skills.map((sk) => <SkillBlock key={sk.name} id={id} c={c} sk={sk} confirm={confirmSkill === id + "/" + sk.name} setConfirm={(v) => setConfirmSkill(v ? id + "/" + sk.name : null)} />) : <p className="muted">None yet.</p>}
			</Card>
			<Card title={CORRECTIONS}><Corrections id={id} c={c} /></Card>
		</>
	);
}

// ---- the danger zone ----

type DelDraft = { text: string; busy: boolean; err: string };
/** A delete in flight, by persona: leaving the page closes what it left open, except this, which is there again on coming back until it ends. */
const deleting = new Map<string, DelDraft>();
export function resetForTest() { deleting.clear(); }

/** The delete, in full view: what goes, what stays, and the persona's id typed before the button works. */
function DeleteDialog({ p, c, del, d, setD }: { p: SetupPersona; c: SetupData; del: NonNullable<SetupData["delete"]>; d: DelDraft; setD(v: DelDraft | null): void }) {
	const id = p.id;
	const l = del.loses || {};
	const name = who(id);
	const loseRows: [string, ReactNode][] = [
		["Memory", l.memory_lines ? plural(l.memory_lines, "line") + ", " + plural(l.memory_bytes ?? 0, "byte") : "Empty"],
		["Instructions", "Its persona.md"],
		["Skills", c.skills.length ? c.skills.map((s) => s.name).join(", ") : "None"],
		[CORRECTIONS, (c.problems || []).length ? plural((c.problems || []).length, "correction") + " recorded, with what it changed for each" : "None"],
		["Its own schedules", (l.own_schedules || []).length ? (l.own_schedules || []).map((sc, i) => <span key={i} className="sub" style={{ color: "var(--fg)", fontSize: 15 }}>{sc.id + ", " + sc.what}</span>) : "None"],
		["Your schedules", l.alex_schedules ? plural(l.alex_schedules, "schedule") + " in persona.md" : "None"],
		["Unread messages", l.inbox_waiting ? plural(l.inbox_waiting, "message") + " waiting in its inbox" : "None"],
		["Conversation", "Ends; a persona made later under this id starts a new one"],
	];
	const go = async () => {
		if (d.text !== id || d.busy) return;
		const busy = { ...d, busy: true, err: "" };
		deleting.set(id, busy);
		setD(busy);
		try {
			await api("/api/personas/" + encodeURIComponent(id), { method: "DELETE", body: JSON.stringify({ confirm: id }) });
			forgetSetup(id);
			await load(new Set(["personas", "status", "approvals", "runs", "messages"]));
			deleting.delete(id);
			setD(null);
			location.hash = "#/";
			render();
		} catch (e) {
			deleting.delete(id);
			setD({ ...d, busy: false, err: (e as Error).message });
		}
	};
	return (
		<div className="tk-modal" role="dialog" aria-modal="true" aria-label={"Delete " + name}>
			<div className="in">
				<div className="top-row"><span className="hot">Danger zone</span><button className="link" onClick={() => setD(null)}>Cancel</button></div>
				<h1>{"Delete " + name + "?"}</h1>
				<p className="muted" style={{ margin: "4px 0 0" }}>It stops running now. This cannot be undone from the web page.</p>
				<h2 className="set-h">What is lost</h2>
				{loseRows.map(([k, v]) => <Row key={k} k={k}>{v}</Row>)}
				<h2 className="set-h">What stays</h2>
				<Row k="The files">Its whole folder moves to archive/personas/ in the house, not erased. Putting it back is a manual step on the machine.</Row>
				<Row k="Run history">Its past runs stay in the runs list.</Row>
				<h2 className="set-h">Confirm</h2>
				<label htmlFor="del-confirm">Type <span className="mono">{id}</span> to enable the button.</label>
				<input className="del-in" id="del-confirm" type="text" data-key="del-confirm" autoComplete="off" autoCapitalize="off" spellCheck={false} aria-label={"Type " + id + " to confirm"} value={d.text} onChange={(e) => setD({ ...d, text: e.target.value })} />
				{d.err ? <div className="error-line">{d.err}</div> : null}
				<div className="actions">
					<button className="btn danger" disabled={d.busy || d.text !== id} onClick={() => void go()}>{d.busy ? "Deleting…" : "Delete " + name}</button>
					<button className="btn" onClick={() => setD(null)}>{"Keep " + name}</button>
				</div>
			</div>
		</div>
	);
}

// ---- the page ----

export function SetupBar({ id }: { id: string }) {
	const h = useHouse();
	const p = personaOf(id);
	if (!p) return <Bar title={id} />;
	return (
		<Bar lead={<Avatar id={id} />} title={"How " + who(id) + " is set up"} line={p.description ? <span>{p.description}</span> : null}
			acts={<>
				<a className="link" href={"#/p/" + encodeURIComponent(id)}>Back to chat</a>
				{h.personas.some((x) => x.id === "admin") ? <a className="btn primary" style={{ textDecoration: "none" }} href="#/p/admin">{"Ask " + who("admin")}</a> : null}
			</>} />
	);
}

export function SetupMain({ id, tab }: { id: string; tab: string }) {
	// What the page shows, each read when the page opens: the persona's setup, its skills, and the apps (connections) its rows name.
	useHouse();
	useUi();
	const loaded = useSetup(id);
	useSkills(id);
	useConnections();
	const e = useEdits(id);
	const [newSession, setNewSession] = useState(false);
	const [confirmSkill, setConfirmSkill] = useState<string | null>(null);
	const [del, setDel] = useState<DelDraft | null>(() => deleting.get(id) ?? null);
	useEditing(!!del);
	// Escape closes one thing at a time: a session or skill confirm first, then a tool's (Tools.tsx, rank 2), then the delete dialog unless it is deleting.
	useEscape(newSession || !!confirmSkill, 3, () => { setNewSession(false); setConfirmSkill(null); render(); });
	useEscape(!!del && !del.busy, 1, () => { setDel(null); render(); });
	const p = personaOf(id);
	if (!p) return <main><p className="sub">There is no persona by that name.</p></main>;
	const c = setupOf(id);
	const skills = skillsOf(id) || (c ? c.skills : []);
	const count = (n: number) => (n ? <span className="count">{String(n)}</span> : null);
	const marks: Record<string, ReactNode> = {
		schedule: p.schedule_errors.length ? <span className="dot warn" aria-label="not firing" /> : count(p.schedules.length + (c ? c.jobs.length : 0)),
		knowledge: count(skills.length),
	};
	const d = c && c.delete;
	const err = setupError() || loaded.error;
	return (
		<main className="set-page">
			{err ? <div className="error-line">{err}</div> : null}
			<TabsNav label="Setup sections" tabs={SETUP_TABS.map(([t, label]) => [t, label, setupHref(id, t), marks[t]])} on={tab} />
			<p className="set-lede">{c && c.edit && c.edit.blocked ? c.edit.blocked : "Its schedule, limits, instructions, memory and tools are changed here, and the session and skill actions work here too; for anything else, ask " + who("admin") + "."}</p>
			{tab === "schedule" ? <ScheduleTab id={id} p={p} c={c} e={e} />
				: tab === "tools" ? <ToolsTab id={id} p={p} c={c} />
				: tab === "knowledge" ? <KnowledgeTab id={id} c={c} e={e} confirmSkill={confirmSkill} setConfirmSkill={setConfirmSkill} />
				: (
					<>
						<NowCard id={id} p={p} c={c} conf={{ newSession, setNewSession }} />
						<Slot place="setup-section" persona={id} />
						<LimitsCard id={id} p={p} c={c} e={e} />
						{id !== "admin" ? <ExportCard id={id} /> : null}
						{d && (d.allowed || /running/.test(d.why || "")) ? (
							<section className="set-danger">
								<h2>Danger zone</h2>
								{d.allowed ? (
									<>
										<p>{"Delete " + who(id) + " and everything it keeps. Its folder moves to the archive, and nothing can bring it back from this page."}</p>
										<button className="btn danger" onClick={() => setDel({ text: "", busy: false, err: "" })}>{"Delete " + who(id) + "…"}</button>
									</>
								) : <p className="muted">{d.why + "."}</p>}
							</section>
						) : null}
					</>
				)}
			{del && c && d && d.allowed ? <DeleteDialog p={p} c={c} del={d} d={del} setD={setDel} /> : null}
		</main>
	);
}

