// The Approvals page: every card that waits on the owner, folded to one line until it is opened, and the standing grants. A card is where a
// persona's action is allowed, so it shows exactly what is approved: every string as text, never as Markdown unless the old page did too,
// and the hash of what was shown goes with the answer.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ago, api, clock, needsApproval, opened, plural, runLink, scrollPage, soon, who } from "../lib/index.ts";
import { useGrants, useHouse } from "../data/queries.ts";
import { loadApprovals } from "../data/server.ts";
import { ui, useUi } from "../state/ui.ts";
import { addFromCard, addGitFromCard } from "../apps/actions.ts";
import { SecretField, secretField } from "../apps/secret.tsx";
import { Avatar } from "../shell/Avatar.tsx";
import { DomHost } from "../shell/DomHost.tsx";
import { Disclose } from "../ui/Disclose.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { render } from "../ui/rerender.ts";
import { Time } from "../ui/Time.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Card = Record<string, any> & { id: string; kind?: string; persona: string; asked_at: string; hash?: string; run?: string };
type Origin = { via?: string; quote?: string; from?: string; inherited?: boolean; senders?: unknown; thread?: string };

const small = { fontSize: 14 };

/** Posts an answer for a card; a refusal of the post is said on the card (the server's own words). Returns the server's answer, or undefined when it failed. */
async function post(a: Card, body: object, failed: string): Promise<any> {
	try {
		return (await api("/api/approvals/" + encodeURIComponent(a.id), { method: "POST", body: JSON.stringify(body) })) ?? {};
	} catch (err) {
		ui.cardError[a.id] = failed + (err as Error).message;
		return undefined;
	}
}

/** The card a button answers, given by CardView: every button of one card shares one answer in flight, wherever the card is drawn. */
const CardId = createContext<string | null>(null);

/**
 * A button that answers its card. From the press until the cards are read again, every button of the card is off (on the Approvals page and
 * in the chat alike), so two answers, or an answer and a second step of the first, never go together. Then they come back: the card is gone,
 * or drawn in its new state, or (a refused press, a read that failed) as it was, to press again. Outside a card (a grant) it is off alone.
 */
function Btn({ className = "btn", onPress, disabled, children }: { className?: string; onPress(): Promise<boolean | void>; disabled?: boolean; children: ReactNode }) {
	useUi();
	const card = useContext(CardId);
	const [busy, setBusy] = useState(false);
	const press = async () => {
		if (!card) {
			setBusy(true);
			if ((await onPress()) === false) setBusy(false);
			return;
		}
		if (ui.answering[card]) return;
		ui.answering[card] = true;
		delete ui.cardError[card];
		render();
		try {
			if ((await onPress()) !== false) await loadApprovals();
		} finally {
			delete ui.answering[card];
			render();
		}
	};
	return <button className={className} disabled={disabled || busy || (!!card && !!ui.answering[card])} onClick={() => void press()}>{children}</button>;
}

/** Asks for a reason to give the persona: null when the owner cancelled, which answers nothing. */
const reasonFor = (name: string) => prompt("Reason to give " + name + " (optional)");

const SeeRun = ({ a, at }: { a: Card; at?: string }) => (a.run ? <a href={runLink(a.run, at ?? a.asked_at)} className="link">See the run</a> : null);
const Title = ({ id, children }: { id: string; children: ReactNode }) => <div className="title"><Avatar id={id} /><span>{children}</span></div>;
const lineClass = (l: string) => (l.startsWith("+") ? "a" : l.startsWith("-") ? "d" : l.startsWith("@@") ? "h" : "");
const Diff = ({ text, empty }: { text?: string; empty?: string }) => (
	<div className="diff" role="figure" aria-label="Changes">
		{text ? text.replace(/\n$/, "").split("\n").map((l, i) => <span key={i} className={lineClass(l)}>{l}</span>) : <span>{empty}</span>}
	</div>
);
const quotedHead = (o: Origin) => (o.via === "schedule" ? "What the schedule said" : o.inherited ? "The earlier request this comes from" : o.senders ? "What they wrote" : o.from === "bots" ? "What woke it" : "What " + who(o.from!) + " wrote");

// ---- what woke it ----

/**
 * An answer on a question or form keeps its words as encoded data (the model reads that line). The persona wrote both the question and the
 * button's words, so the card draws each as its own labelled, quoted element and builds no sentence from them. Any other quote is shown as it is.
 */
export function surfaceWords(o: Origin): { asked: string; pressed: string } | null {
	const data = o.via === "surface" ? /quoted as data: (\{.*\})$/s.exec(o.quote || "") : null;
	if (data) {
		try {
			const d = JSON.parse(data[1]);
			// Every run of whitespace is one space, so a line break in an older surface file cannot lay out a label of the card inside the quoted block.
			const flat = (x: string) => x.replace(/\s+/g, " ").trim();
			if (typeof d.asked === "string" && typeof d.pressed === "string") return { asked: flat(d.asked), pressed: flat(d.pressed) };
		} catch {
			/* shown as it is */
		}
	}
	return null;
}

export function Woke({ o, persona }: { o: Origin; persona: string }) {
	const w = surfaceWords(o);
	if (!w) return <pre>{o.quote}</pre>;
	return (
		<div className="origin">
			<div className="origin-label">{who(persona) + " asked:"}</div>
			<blockquote className="origin-words">{w.asked}</blockquote>
			<div className="origin-label">You pressed:</div>
			<blockquote className="origin-words">{w.pressed}</blockquote>
		</div>
	);
}
const WokeBlock = ({ a }: { a: Card }) => (a.origin.via === "hand" || a.origin.via === "none" ? null : <><h3>{quotedHead(a.origin)}</h3><Woke o={a.origin} persona={a.persona} /></>);

// ---- persona proposals ----

/** A delete proposal: who asks to delete which persona, why, what goes to the archive, and the persona.md that goes; approving sends its hash. */
function DeleteCard({ a, answer }: { a: Card; answer(d: "once" | "reject"): Promise<boolean | void> }) {
	const l = a.loses || {};
	const last = useHouse().runs.find((r) => r.persona === a.target);
	const senders: string[] = a.requested_by || [];
	return (
		<section className="prop">
			<Title id={a.persona}>{who(a.persona) + " wants to "}<span className="verb">delete</span>{" " + who(a.target)}</Title>
			<div className="facts">
				<span>asked <Time at={a.asked_at} /></span>
				<span>{senders.length ? "requested by " + senders.map(who).join(", ") : "no message asked for it"}</span>
				{last ? <a className="link" href={runLink(last.id, last.started)}>{who(a.target) + " last ran " + ago(last.started)}</a> : null}
			</div>
			<Markdown text={a.reason} className="reason" />
			{(a.warnings || []).map((w: string, i: number) => <div key={i} className="error-line">{w}</div>)}
			{a.approved ? <div className="error-line">{"Approved. " + who(a.target) + " is deleted when its current run ends."}</div> : a.running ? <div className="error-line">{who(a.target) + " is running now; approving deletes it when that run ends."}</div> : null}
			<h3>What goes</h3>
			<div className="goes">
				<div>{"memory.md, " + plural(l.memory_lines || 0, "line")}</div>
				{(l.own_schedules || []).map((sc: any) => <div key={sc.id}>its schedule <span className="mono">{sc.id}</span>{", " + sc.what + ": "}<span className="muted">{sc.note}</span></div>)}
				{l.alex_schedules ? <div>{plural(l.alex_schedules, "schedule") + " of yours in persona.md"}</div> : null}
				<div>{plural(l.inbox_waiting || 0, "message") + " waiting unread"}</div>
			</div>
			<p className="muted" style={small}>Its folder moves to archive/personas/; nothing is erased.</p>
			<Disclose k={"base:" + a.id} summary="The persona.md that goes"><pre>{a.base || ""}</pre></Disclose>
			{/* An approved delete waits for the run to end; rejecting it still keeps the persona. */}
			<div className="actions">
				{a.approved ? null : <Btn className="btn danger" onPress={() => answer("once")}>{"Delete " + who(a.target)}</Btn>}
				<Btn onPress={() => answer("reject")}>{a.approved ? "Cancel, keep " + who(a.target) : "Keep it"}</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

/** An import's own lines: what was left out, and each skill that comes with it, whole, since approving writes them too. */
function ImportFacts({ a }: { a: Card }) {
	const skills: { name: string; summary: string; body: string }[] = a.skills || [];
	const notes: string[] = a.notes || [];
	return (
		<>
			{notes.length ? <Disclose k={"notes:" + a.id} summary={"Left out (" + notes.length + ")"}><ul className="import-notes">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul></Disclose> : null}
			{skills.length ? <Disclose k={"skills:" + a.id} summary={"With " + plural(skills.length, "skill") + ": " + skills.map((k) => k.name).join(", ")}>{skills.map((k) => <div key={k.name}><h3 className="mono">{k.name}</h3><p className="reason">{k.summary}</p><pre>{k.body}</pre></div>)}</Disclose> : <p className="sub">No skills come with it.</p>}
		</>
	);
}

/** A persona proposal: who asks for which file, why, the diff line by line, and the whole new file. Approving sends the hash of what is shown. */
export function ProposalCard({ a }: { a: Card }) {
	const answer = async (decision: "once" | "reject") => {
		// Cancel in the reason prompt (null) rejects nothing; OK with no text rejects without one.
		const reason = decision === "reject" ? reasonFor(who(a.persona)) : "";
		if (reason === null) return false;
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }, "Could not answer " + who(a.persona) + "’s proposal for " + who(a.target) + ": ");
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	if (a.action === "delete") return <DeleteCard a={a} answer={answer} />;
	const senders: string[] = a.requested_by || [];
	return (
		<section className="prop">
			<Title id={a.persona}>{a.import ? "You asked to import " + a.target : who(a.persona) + " wants to " + (a.new ? "create " + a.target : "change " + who(a.target) + "’s persona")}</Title>
			<div className="facts">
				<span>asked <Time at={a.asked_at} /></span>
				<span>{senders.length ? "requested by " + senders.map(who).join(", ") : "no message asked for it"}</span>
				<span className="mono"><span className="ok">{"+" + a.additions}</span> <span className="accent">{"−" + a.deletions}</span></span>
				<span className="mono">{a.resources[0]}</span>
			</div>
			<Markdown text={a.reason} className="reason" />
			{(a.warnings || []).map((w: string, i: number) => <div key={i} className="error-line">{w}</div>)}
			{a.import ? <ImportFacts a={a} /> : null}
			<Diff text={a.diff} />
			<Disclose k={"content:" + a.id} summary="The whole new file"><pre>{a.content}</pre></Disclose>
			<div className="actions">
				<Btn className="btn primary" onPress={() => answer("once")}>Approve</Btn>
				<Btn onPress={() => answer("reject")}>Reject</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

// ---- Always allow, and the standing grants ----

/** How often a grant runs in an hour before asking again: the server's GRANT_PER_HOUR. */
const GRANT_HOUR = 30;
// A freed argument can still refuse values: "but never TRASH, SPAM". Gmail's label lists start with those two filled in.
const NEVER_FIRST = (k: string) => (/labelids$/i.test(k) ? "TRASH, SPAM" : "");
const neverOf = (st: { never: Record<string, string> }, k: string) => (st.never[k] ?? NEVER_FIRST(k)).split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);

/**
 * "Always allow" on a card: which of the call's arguments must keep the value they have here. Every one is kept until the owner frees it, so a
 * grant is never wider than chosen. What is ticked lives in ui.always, so it survives the page being drawn again while the owner decides.
 */
export function alwaysBody(a: Card) {
	const st = ui.always[a.id];
	if (!st || !st.on) return undefined;
	const keys = Object.keys(a.args || {});
	const deny = Object.fromEntries(st.free.filter((k) => keys.includes(k)).map((k) => [k, neverOf(st, k)]).filter(([, v]) => v.length));
	return { keys: keys.filter((k) => !st.free.includes(k)), ...(Object.keys(deny).length ? { deny } : {}) };
}

function Always({ a }: { a: Card }) {
	const st = ui.always[a.id] || (ui.always[a.id] = { on: false, free: [], never: {} });
	const keys = Object.keys(a.args || {});
	const toggle = (
		<label className="check">
			<input type="checkbox" checked={st.on} onChange={(e) => { st.on = e.currentTarget.checked; render(); }} />
			{" Always allow " + who(a.persona) + " this call, without asking"}
		</label>
	);
	if (!st.on) return <div className="always">{toggle}</div>;
	const short = (v: unknown) => { const t = JSON.stringify(v); return t.length > 80 ? t.slice(0, 77) + "…" : t; };
	return (
		<div className="always">
			{toggle}
			<p className="muted">{"Ticked arguments must have exactly this value; untick the ones that may change from call to call, and name any values an unticked one may never hold. It also runs in runs you did not start and after it read outside text, never after it opened a web page, and at most " + GRANT_HOUR + " times an hour. You can revoke it under Allowed without asking, on this page."}</p>
			{keys.length ? (
				<ul className="pins">
					{keys.map((k) => (
						<li key={k}>
							<label className="check">
								<input type="checkbox" checked={!st.free.includes(k)} onChange={(e) => { st.free = e.currentTarget.checked ? st.free.filter((x) => x !== k) : [...st.free, k]; render(); }} />
								{" "}<span className="mono">{k}</span>{" = "}<span className="mono">{short(a.args[k])}</span>
							</label>
							{st.free.includes(k) ? (
								<label className="never">but never <input type="text" className="mono" defaultValue={st.never[k] ?? NEVER_FIRST(k)} placeholder="values, comma-separated" aria-label={"Values " + k + " may never hold"} onInput={(e) => { st.never[k] = e.currentTarget.value; }} /></label>
							) : null}
						</li>
					))}
				</ul>
			) : <p className="muted">This call takes no arguments.</p>}
		</div>
	);
}

/** The standing grants: what runs without asking, and Revoke. */
export function Grants() {
	const grants = useGrants().data;
	if (!grants.length) return null;
	const revoke = async (g: any) => {
		try {
			await api("/api/grants/" + encodeURIComponent(g.id), { method: "DELETE" });
			ui.flash = "";
		} catch (err) {
			ui.flash = "Could not revoke: " + (err as Error).message;
		}
		soon("grants");
	};
	return (
		<section className="prop grants">
			<h3>Allowed without asking</h3>
			<ul>
				{grants.map((g) => (
					<li key={g.id}>
						<Avatar id={g.persona} />
						<span className="grant-text">
							{who(g.persona) + " may " + (g.via === "connection" ? "call " : "run ")}<span className="mono">{g.server + "/" + g.tool}</span>
							{g.pinned.length ? <>{" when "}{g.pinned.map((p: any, i: number) => <span key={i}>{i ? ", " : ""}<span className="mono">{p.key + " = " + p.value}</span></span>)}</> : " with any arguments"}
							{(g.deny || []).map((d: any, i: number) => <span key={"d" + i}>{", and "}<span className="mono">{d.key}</span>{" never holds "}<span className="mono">{d.values.join(", ")}</span></span>)}
							<span className="muted">{" · " + (g.uses_today ? plural(g.uses_today, "use") + " today" : "not used today")}</span>
						</span>
						<Btn onPress={() => revoke(g)}>Revoke</Btn>
					</li>
				))}
			</ul>
		</section>
	);
}

// ---- held notes ----

const NOTE_WHY: Record<string, (n: string) => string> = {
	browsed: (n) => n + " had opened a web page in that run.",
	tainted: (n) => n + " had read text from outside in that run.",
	untrusted: () => "You did not start that run alone.",
};
/** The held notes whose "from now on" box is ticked, by card id: kept across renders. */
const noteAlways: Record<string, boolean> = {};

/** A memory note a run could not write itself (src/notes.ts): the exact line, what the run had read, who asked. Keep appends it to memory.md. */
export function NoteCard({ a }: { a: Card }) {
	const [always, setAlways] = useState(!!noteAlways[a.id]);
	const answer = async (decision: "once" | "reject") => {
		const out = await post(a, { decision, hash: decision === "once" ? a.hash : undefined, ...(decision === "once" && noteAlways[a.id] ? { always: true } : {}) }, "Could not answer " + who(a.persona) + "’s note: ");
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	const o = a.origin;
	return (
		<section className="prop">
			<Title id={a.persona}>{who(a.persona) + " wants to remember"}</Title>
			<div className="facts">
				<span>asked <Time at={a.asked_at} /></span>
				<span>{a.asked}</span>
				<span>{(NOTE_WHY[a.why] || NOTE_WHY.untrusted)(who(a.persona))}</span>
			</div>
			<pre>{a.line}</pre>
			{o.via === "hand" || o.via === "none" ? null : <Disclose k={"note-" + a.id} summary="What started that run"><Woke o={o} persona={a.persona} /></Disclose>}
			{a.why === "browsed" ? null : (
				<label className="check">
					<input type="checkbox" checked={always} onChange={(e) => { noteAlways[a.id] = e.currentTarget.checked; setAlways(e.currentTarget.checked); }} />
					{" Keep " + who(a.persona) + "’s notes from now on without asking"}
				</label>
			)}
			<div className="actions">
				<Btn className="btn primary" onPress={() => answer("once")}>Keep</Btn>
				<Btn onPress={() => answer("reject")}>Drop</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

// ---- held skill and schedule changes ----

/** The card's head: what the persona would do to its own skill or schedule. */
const SAVE_WHAT: Record<string, (c: Card) => string> = {
	created: (c) => "save a new skill, " + c.name,
	updated: (c) => "change its skill " + c.name,
	deleted: (c) => "delete its skill " + c.name,
	set: (c) => "set itself a schedule, " + c.name,
	changed: (c) => "change its schedule " + c.name,
	removed: (c) => "remove its schedule " + c.name,
};

/** A change to a persona's own skill or schedule from a run that could not make it itself (src/held-saves.ts): exactly what changes. Keep makes it. */
export function SaveCard({ a }: { a: Card }) {
	const answer = async (decision: "once" | "reject") => {
		const out = await post(a, { decision, hash: decision === "once" ? a.hash : undefined }, "Could not answer " + who(a.persona) + "’s change: ");
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	const o = a.origin;
	return (
		<section className="prop">
			<Title id={a.persona}>{who(a.persona) + " wants to " + (SAVE_WHAT[a.action] || SAVE_WHAT.changed)(a)}</Title>
			<div className="facts">
				<span>asked <Time at={a.asked_at} /></span>
				<span>{a.asked}</span>
				<span>{(NOTE_WHY[a.why] || NOTE_WHY.untrusted)(who(a.persona))}</span>
			</div>
			{a.what === "schedule" ? (
				<ul>
					<li><b>Now:</b>{" "}{a.was ?? <span className="muted">no such schedule</span>}</li>
					<li><b>After Keep:</b>{" "}{a.will ?? <span className="muted">removed</span>}</li>
				</ul>
			) : a.action === "updated" ? (
				<>
					<Diff text={a.diff} empty="No change to the text." />
					<Disclose k={"save-text:" + a.id} summary="The whole new skill"><pre>{a.text}</pre></Disclose>
				</>
			) : (
				<pre>{a.text}</pre>
			)}
			{o.via === "hand" || o.via === "none" ? null : <Disclose k={"save-" + a.id} summary="What started that run"><Woke o={o} persona={a.persona} /></Disclose>}
			<div className="actions">
				<Btn className="btn primary" onPress={() => answer("once")}>Keep</Btn>
				<Btn onPress={() => answer("reject")}>Drop</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

// ---- a gated call ----

/** A gated MCP call: who wants what, on whose request, the exact arguments, and for a workflow what it is. */
function McpCard({ a }: { a: Card }) {
	const answer = async (decision: "once" | "reject") => {
		const reason = decision === "reject" ? reasonFor(who(a.persona)) : "";
		if (reason === null) return false;
		const always = decision === "once" ? alwaysBody(a) : undefined;
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined, unknown: decision === "once" && a.unknown ? true : undefined, always }, "Could not answer " + who(a.persona) + "’s call: ");
		if (out !== undefined) delete ui.always[a.id];
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	const d = a.details;
	const o = a.origin;
	return (
		<section className="prop">
			<Title id={a.persona}>{who(a.persona) + (a.via === "connection" ? " wants to call " : " wants to run ")}<span className="mono">{a.server + "/" + a.tool}</span></Title>
			<div className="facts">
				<span>asked <Time at={a.asked_at} /></span>
				<span>{a.asked}</span>
				{o.thread ? <span className="mono">{o.thread}</span> : null}
			</div>
			{a.request ? <div className="goes"><div>Sends <span className="mono">{a.request}</span></div></div> : null}
			{d ? <div className="goes"><div>{"Workflow “" + d.name + "”, last changed "}<Time at={d.updatedAt} /></div><div className="muted">{d.nodes.length ? d.nodes.join(", ") : "no nodes listed"}</div></div> : null}
			{a.unknown ? <div className="error-line">{"What this runs could not be read: " + a.unknown + ". Approving runs it without knowing what it does."}</div> : null}
			<h3>The arguments it runs with</h3>
			<pre>{a.args_text}</pre>
			<WokeBlock a={a} />
			{a.approved || a.unknown ? null : <Always a={a} />}
			<div className="actions">
				{a.approved ? <span className="muted">Approved, running.</span> : <Btn className="btn primary" onPress={() => answer("once")}>{a.unknown ? "Run it without knowing" : ui.always[a.id]?.on ? "Run it and always allow" : "Run it"}</Btn>}
				{a.approved ? null : <Btn onPress={() => answer("reject")}>Refuse</Btn>}
				<SeeRun a={a} />
			</div>
		</section>
	);
}

// ---- a form or a step in the browser ----

// Every string on it comes from the page or the persona and is escaped by the server; it is drawn as text, never as Markdown. Times come
// from the server in the 24-hour form the notices use.
const BROWSER_LATER: Record<string, (n: string, a: Card) => string> = {
	away: (n) => n + " did not wait: you were not in this run.",
	time: (n) => n + " had no time left to wait.",
	timeout: (n, a) => n + " waited until " + a.wait_at + ", then went on.",
	steer: (n) => "You wrote to " + n + " while it waited.",
	closed: () => "The browser closed while it waited.",
	stopped: () => "The run was stopped while it waited.",
	restart: (n) => "bots restarted while " + n + " waited; nothing was sent.",
};

/** A form a persona wants to send that the owner's words do not cover: exactly what the browser would send, every value, and who put it there. */
export function BrowserCard({ a }: { a: Card }) {
	const name = who(a.persona);
	const answer = async (decision: "once" | "reject") => {
		const reason = decision === "reject" && a.state !== "allowed" ? reasonFor(name) : "";
		if (reason === null) return false;
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined, sends: decision === "once" ? a.sends : undefined }, "Could not answer " + name + "’s form: ");
		if (out !== undefined) ui.note = out.message || "";
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	const by = (f: any) => (f.by === "persona" ? "typed by " + name : f.by === "chosen" ? "chosen by " + name : f.hidden ? "hidden, filled by the page" : "filled by the page");
	const sending = a.state === "pressing" || a.state === "live";
	const state = sending ? "Sending now."
		: a.state === "allowed" ? "Allowed until " + a.allowed_until + ". " + name + " sends it when it redoes the form."
		: a.state === "waiting" ? name + " waits for you until " + a.wait_at + ", then goes on without it."
		: BROWSER_LATER[a.why_later] ? BROWSER_LATER[a.why_later](name, a) : "";
	const click = a.click || null;
	const consequence = a.state === "allowed" || sending ? null
		: a.sendable === false ? name + " is gone or has no browser any more; this card cannot be sent."
		: a.state === "waiting" ? (click ? "Lets " + name + " take this step, once, now." : "Sends exactly this, once, now.")
		: name + " gets a message and does it again; if anything differs, you are asked again.";
	const Field = ({ f, withName }: { f: any; withName: boolean }) => (
		<div>
			<span className="muted">{f.label + "  "}</span>
			<span className="mono val">{f.value === "" ? "(empty)" : f.value}</span>
			{!click && f.shown != null && f.shown !== f.value ? <span className="muted">{" (“" + f.shown + "”)"}</span> : null}
			{withName ? <span className="mono">{"  (" + f.name + ")"}</span> : null}
			<span className="muted">{" · " + by(f)}</span>
		</div>
	);
	const step = click ? (click.action === "select" ? "Choose “" + (click.option || "") + "” in “" + a.control.label + "”" : click.action === "press" ? "Press the key " + a.control.label : "Press “" + a.control.label + "”") : "";
	return (
		<section className="prop">
			<Title id={a.persona}>{name + (click ? " wants to take a step on " : " wants to send a form on ")}<span className="mono">{a.site}</span></Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span>{a.asked_line ? <span>{a.asked_line}</span> : null}</div>
			{state ? <p className="reason">{state}</p> : null}
			{a.older ? <p className="muted" style={small}>{"Asked " + a.asked_day + "; prices and dates may have changed."}</p> : null}
			{a.site_ascii ? <div className="error-line">{"Lookalike letters: the address is " + a.site_ascii + ". Check it is the site you mean."}</div> : null}
			{click ? (
				<>
					{/* A step on a control the page's scripts handle: what goes out is the scripts' to choose, and the card says so. */}
					<h3>The step</h3>
					<div className="goes">
						<div>{step}<span className="muted">{" (" + a.control.role + ")"}</span></div>
						<div>On <span className="mono">{a.form.to}</span></div>
						{a.form.fields.length ? <><div className="muted">{"What " + name + " entered on " + a.site + ":"}</div>{a.form.fields.map((f: any, i: number) => <Field key={i} f={f} withName={!!f.name} />)}</> : <div className="muted">{name + " entered nothing on " + a.site + "."}</div>}
					</div>
					<p className="reason">{"The page’s own scripts decide what this sends, and bots cannot show it. Allow lets " + name + " take exactly this step once, with exactly these values; a form the page then sends may go to " + a.site + " only."}</p>
				</>
			) : (
				<>
					<h3>What it sends, exactly</h3>
					<div className="goes">
						<div>{"Button “" + a.control.label + "”"}</div>
						{a.form.fields.map((f: any, i: number) => <Field key={i} f={f} withName />)}
						<div>Goes to <span className="mono">{a.form.to}</span>{" (" + a.form.method + ")"}</div>
					</div>
				</>
			)}
			<h3>Why you are asked</h3>
			<p className="reason">{a.reason}</p>
			{a.words ? <><h3>What you asked</h3><pre>{a.words}</pre></> : null}
			<p className="muted" style={small}>{"Labels come from the page. The site may already have what " + name + " typed."}</p>
			{consequence ? <p className="muted" style={small}>{consequence}</p> : null}
			<div className="actions">
				{sending ? null : a.state === "allowed" ? <Btn onPress={() => answer("reject")}>Cancel</Btn> : (
					<>
						{a.sendable === false ? null : <Btn className="btn primary" onPress={() => answer("once")}>{a.state === "waiting" ? (click ? "Allow now" : "Send now") : "Allow once"}</Btn>}
						<Btn onPress={() => answer("reject")}>Refuse</Btn>
					</>
				)}
				<SeeRun a={a} />
			</div>
		</section>
	);
}

// ---- About you, a port, an app, settings, a git connection ----

/** A line a persona wants added to the profile every persona sees: the exact line, why, who asked and whether that can be trusted. Plain text, never rendered. */
function AboutCard({ a }: { a: Card }) {
	const answer = async (decision: "once" | "reject") => {
		const reason = decision === "reject" ? reasonFor(who(a.persona)) : "";
		if (reason === null) return false;
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }, "Could not answer " + who(a.persona) + "’s line: ");
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	return (
		<section className="prop">
			<Title id={a.persona}>{who(a.persona) + " wants to add a line to "}<a href="#/settings/about">About you</a></Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span><span>{a.asked}</span></div>
			{a.untrusted ? <div className="error-line">{a.untrusted}</div> : null}
			<h3>The exact line every persona would see</h3>
			<pre>{a.line}</pre>
			<h3>Why</h3>
			<p className="reason">{a.reason}</p>
			<WokeBlock a={a} />
			<div className="actions">
				<Btn className="btn primary" onPress={() => answer("once")}>Add it</Btn>
				<Btn onPress={() => answer("reject")}>Refuse</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

/** A persona asks to open a port of its workspace (a dev server) on this Mac; approving serves it on a loopback address until the workspace stops. */
function PortCard({ a }: { a: Card }) {
	const answer = async (decision: "once" | "reject") => {
		const reason = decision === "reject" ? reasonFor(who(a.from)) : "";
		if (reason === null) return false;
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }, "Could not answer " + who(a.from) + "’s card: ");
		if (out && out.url) ui.note = "Port " + a.port + " of " + who(a.from) + "’s workspace is at " + out.url;
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	return (
		<section className="prop">
			<Title id={a.from}>{who(a.from) + " asks to open port "}<b>{String(a.port)}</b>{" of its workspace on this Mac"}</Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span></div>
			<h3>Why</h3>
			<p className="reason">{a.why}</p>
			<p className="muted">Open serves that port on an address on this Mac only (127.0.0.1), until its workspace stops or you close it on its Setup page. Whatever runs there is the bot’s own code: open it in your browser like any site you do not know.</p>
			<div className="actions">
				<Btn className="btn primary" onPress={() => answer("once")}>Open it</Btn>
				<Btn onPress={() => answer("reject")}>Refuse</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

/** Admin asks to add an MCP server. Add does what the MCP & APIs tab's Add does, from this card, then approves it; nothing of a credential is on it. */
function AppCard({ a }: { a: Card }) {
	const answer = async (decision: "once" | "reject") => {
		const reason = decision === "reject" ? reasonFor(who(a.from)) : "";
		if (reason === null) return false;
		if (decision === "once") {
			const out = await addFromCard({ name: a.name, url: a.url, description: a.description, give: a.give });
			if (!out.ok) {
				ui.cardError[a.id] = "Could not add " + a.name + ": " + out.msg;
				soon("approvals");
				return false;
			}
			ui.note = out.msg ? a.name + " is added. " + out.msg : a.name + " is added.";
		}
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }, "Could not answer " + who(a.from) + "’s card: ");
		soon("approvals", "status", "connections");
		return out !== undefined;
	};
	let host = a.url;
	try { host = new URL(a.url).host; } catch { /* the url as it is */ }
	return (
		<section className="prop">
			<Title id={a.from}>{who(a.from) + " asks to add the MCP server "}<b>{a.name}</b></Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span><span>{host}</span></div>
			<h3>Server</h3>
			<p><span className="mono">{a.url}</span>{a.description ? <span className="sub">{a.description}</span> : null}</p>
			<h3>Given to</h3>
			<p>{a.give.length ? a.give.map((p: any) => p.name).join(", ") : "No bot yet: you turn it on per bot on the MCP & APIs tab of Settings."}</p>
			<h3>Why</h3>
			<p className="reason">{a.why}</p>
			<p className="muted">Add asks the server what sign-in it needs. Where it has one, bots registers itself and opens the provider's page for you to approve; a token is typed on the MCP & APIs tab of Settings. Tools that change something ask you first.</p>
			<div className="actions">
				<Btn className="btn primary" onPress={() => answer("once")}>Add it</Btn>
				<Btn onPress={() => answer("reject")}>Refuse</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

const settingWord = (v: unknown) => (v === null || v === undefined ? "not set" : v === true ? "yes" : v === false ? "no" : String(v));
/** Admin asks to change settings. Stage it does what the Settings page's Save does (only from your own device); Refuse answers the card. */
function SettingsCard({ a }: { a: Card }) {
	const stageIt = async (confirm: boolean): Promise<boolean> => {
		try {
			await api("/api/settings/card", { method: "POST", body: JSON.stringify({ id: a.id, hash: a.hash, ...(confirm ? { confirm: true } : {}) }) });
			ui.note = "Staged. It waits on the Settings page until you apply it with a restart.";
		} catch (err) {
			const e = err as Error & { data?: { needs_confirm?: boolean; comments_lost?: string[] } };
			if (e.data && e.data.needs_confirm && !confirm) {
				if (window.confirm("This removes a line of bots.yaml that has a comment on it: " + (e.data.comments_lost || []).join(" ") + "\nStage it anyway?")) return stageIt(true);
				soon("approvals", "status");
				return false;
			}
			ui.cardError[a.id] = "Could not stage " + who(a.from) + "’s card: " + e.message;
			soon("approvals", "status");
			return false;
		}
		soon("approvals", "status");
		return true;
	};
	const refuse = async () => {
		const reason = reasonFor(who(a.from));
		if (reason === null) return false;
		const out = await post(a, { decision: "reject", message: reason || undefined }, "Could not answer " + who(a.from) + "’s card: ");
		soon("approvals", "status");
		return out !== undefined;
	};
	return (
		<section className="prop">
			<Title id={a.from}>{who(a.from) + " asks to change "}<b>{a.lines.length === 1 ? a.lines[0].label : a.lines.length + " settings"}</b></Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span></div>
			<h3>The change</h3>
			<ul>{a.lines.map((l: any, i: number) => <li key={i}><b>{l.label + ":"}</b>{" "}<span className="mono">{settingWord(l.from)}</span>{" → "}<span className="mono">{settingWord(l.to)}</span></li>)}</ul>
			{a.warnings.map((w: string, i: number) => <div key={i} className="error-line">{w}</div>)}
			<h3>Why</h3>
			<p className="reason">{a.why}</p>
			<p className="muted">Stage it puts the change on the Settings page, as your own Save there would; nothing runs differently until you apply it there with a restart. It works from this computer or your own devices on your tailnet.</p>
			<div className="actions">
				<Btn className="btn primary" onPress={() => stageIt(false)}>Stage it</Btn>
				<Btn onPress={refuse}>Refuse</Btn>
				<a href="#/settings" className="link">Open Settings</a>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

/** Admin asks for a git connection a shell can use: what a shell could reach; Add writes it and stores the token typed here. */
function GitCard({ a }: { a: Card }) {
	// The field is the apps tabs' own secret input (web/apps/secret.tsx): one node kept by key, never React state; read only when sent.
	const key = "git-card:" + a.id;
	const label = "Token for " + a.name;
	const unfold = useContext(Unfold);
	const answer = async (decision: "once" | "reject") => {
		const reason = decision === "reject" ? reasonFor(who(a.from)) : "";
		if (reason === null) return false;
		if (decision === "once") {
			const out = await addGitFromCard({ id: a.id, name: a.name }, secretField(label, key));
			if (!out.ok) {
				ui.cardError[a.id] = "Could not add " + a.name + ": " + out.msg;
				soon("approvals");
				return false;
			}
			ui.note = a.name + " is added and its token is stored.";
		}
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }, "Could not answer " + who(a.from) + "’s card: ");
		soon("approvals", "status", "connections");
		return out !== undefined;
	};
	return (
		<section className="prop">
			<Title id={a.from}>{who(a.from) + " asks for the git connection "}<b>{a.name}</b></Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span><span>github.com</span></div>
			<h3>What a shell could reach</h3>
			<p><span className="mono">{a.url}</span></p>
			<p>{a.reach[0].toUpperCase() + a.reach.slice(1) + "."}</p>
			<h3>What it is for</h3>
			<p>{a.description}</p>
			<h3>Why</h3>
			<p className="reason">{a.why}</p>
			<h3>Token</h3>
			<p><SecretField label={label} k={key} /><span className="sub">A GitHub fine-grained token with Contents read and write, limited to the repositories it is for: the token is what decides which ones a push can reach. It goes to this Mac's Keychain; no bot sees it.</span></p>
			<p className="muted">Adding it gives no bot anything yet: Admin proposes the bots that get it on a card of its own.</p>
			<div className="actions">
				<Btn className="btn primary" onPress={() => answer("once")}>Add it</Btn>
				<Btn onPress={() => answer("reject")}>Refuse</Btn>
				<SeeRun a={a} />
			</div>
		</section>
	);
}

// ---- a script ----

/**
 * A script a persona asks to install, as the program it would be. Everything here is what the owner approves, down to the script itself, in
 * full, above the buttons: Approve is enabled only after the end of the script has been on screen. Approving posts the hash of this card.
 */
function ScriptCard({ a }: { a: Card }) {
	const end = useRef<HTMLDivElement>(null);
	// Read from the page's state on every draw, by this card's hash: a card proposed again with another script asks to be read again, even
	// when the page keeps this component for it. The state only makes the card draw again once the end was seen.
	const [, saw] = useState(0);
	const seen = ui.scriptSeen[a.id] === a.hash;
	useEffect(() => {
		if (seen || a.stale || !end.current) return;
		const io = new IntersectionObserver((es) => {
			if (!es.some((e) => e.isIntersecting)) return;
			ui.scriptSeen[a.id] = a.hash!;
			saw((n) => n + 1);
			io.disconnect();
		});
		io.observe(end.current);
		return () => io.disconnect();
	}, [seen, a.id, a.hash, a.stale]);
	// A stale card is dismissed without a reason: the persona hears it went stale, not that it was refused.
	const answer = async (decision: "once" | "reject") => {
		const reason = decision === "reject" && !a.stale ? reasonFor(who(a.persona)) : "";
		if (reason === null) return false;
		ui.note = "";
		const out = await post(a, { decision, message: reason || undefined, hash: decision === "once" ? a.hash : undefined }, "Could not answer " + who(a.persona) + "’s script " + a.name + ": ");
		// From the server's answer, not the page's: the card may have gone stale between the two.
		if (out !== undefined) ui.note = decision === "once" ? "Installed scripts/" + a.name + (a.job ? " and added job " + a.job.id + "." : ".") + (out.note ? " " + out.note + "." : "") : out.stale ? "The card for " + a.name + " was out of date; " + who(a.persona) + " is told it went stale." : "Refused " + a.name + "; " + who(a.persona) + " is told.";
		// Back to the top, where the outcome shows: the next card must not land, already scrolled to its end, under the pointer.
		scrollPage(0);
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	const o = a.origin;
	const verb = a.job_only ? "add a job for" : a.new ? "install" : "replace";
	const lines: string[] = a.content.replace(/\n$/, "").split("\n");
	return (
		<section className="prop">
			<Title id={a.persona}>{who(a.persona) + " wants to "}<span className="verb">{verb}</span>{" script "}<span className="mono">{a.name}</span></Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span><span>{a.asked}</span>{o.thread ? <span className="mono">{o.thread}</span> : null}</div>
			<div className="error-line">This runs as you, with no sandbox. It can read and change your files, including the token that approves these cards.</div>
			{a.untrusted ? <div className="error-line">This run was untrusted: you did not start it. Read every line as if an attacker wrote it.</div>
				: <p className="muted" style={small}>{a.continuous ? "You started this run, but its conversation carries earlier text it may have read from others. Read every line as if an attacker wrote it." : "You started this run, but it may have read text from the web, files or other personas. Read every line as if an attacker wrote it."}</p>}
			{a.not_executable_now ? <p className="muted" style={small}>{"scripts/" + a.name + " is not executable now; approving makes it executable."}</p> : null}
			{a.stale ? <div className="error-line">{"Out of date: " + a.stale + ". Dismiss it; " + who(a.persona) + " can propose again."}</div> : null}
			{a.job ? (
				<>
					<h3>{"The job it adds to " + who(a.persona)}</h3>
					<div className="goes">
						<div>Job <span className="mono">{a.job.id}</span> on cron <span className="mono">{a.job.cron}</span></div>
						<div>{a.job.next_run ? <>Next run <Time at={a.job.next_run} /></> : "No next run"}</div>
						<div>{"Output goes to " + who(a.job.to)}</div>
						<div>{"Timeout " + a.job.timeout}</div>
					</div>
				</>
			) : null}
			{a.jobs_using.length ? <><h3>Jobs that already name this script, and would run this text</h3><div className="goes">{a.jobs_using.map((j: any, i: number) => <div key={i}>{who(j.persona) + ", job "}<span className="mono">{j.job}</span>{", cron "}<span className="mono">{j.cron}</span></div>)}</div></> : null}
			{a.mentioned_by.length ? <><h3>Other scripts that name it, and may load or run this text</h3><div className="goes">{a.mentioned_by.map((n: string) => <div key={n} className="mono">{"scripts/" + n}</div>)}</div></> : null}
			{!a.job && !a.jobs_using.length && !a.mentioned_by.length ? <p className="muted" style={small}>No job runs it yet: it only runs once a job names it.</p> : null}
			{a.new ? null : <><h3>{"What changes in scripts/" + a.name}</h3><Diff text={a.diff} empty="No change to the text." /></>}
			<h3>{a.new ? "The script" : "The whole new script"}</h3>
			<div className="script" role="figure" aria-label="The script">{lines.map((l, i) => <span key={i}>{l}</span>)}</div>
			<div ref={end} aria-hidden="true" />
			<div className="script-sum">{plural(a.lines, "line") + ", " + plural(a.bytes, "byte") + " · sha256 " + a.sha256}</div>
			<h3>{"Why " + who(a.persona) + " says it needs this"}</h3>
			<p className="reason">{a.why}</p>
			<WokeBlock a={a} />
			<div className="actions">
				{a.approved ? <span className="muted">Approved, finishing.</span> : a.stale ? null : <Btn className="btn primary" disabled={!seen} onPress={() => answer("once")}>{a.job_only ? "Add the job" : (a.new ? "Install" : "Replace") + (a.job ? " and schedule" : " it")}</Btn>}
				{a.approved ? null : <Btn onPress={() => answer("reject")}>{a.stale ? "Dismiss" : "Refuse"}</Btn>}
				{a.approved || a.stale ? null : <span className="muted">{seen ? "" : "Read to the end of the script to approve."}</span>}
				<SeeRun a={a} />
			</div>
		</section>
	);
}

// ---- a limit ----

/** A limit a persona hit: Continue a run that stopped, or a pause that ends by itself. */
function LimitCard({ a }: { a: Card }) {
	const answer = async (decision: "once" | "reject") => {
		const out = await post(a, { decision }, "Could not answer for " + who(a.persona) + ": ");
		soon("approvals", "status", "personas");
		return out !== undefined;
	};
	if (a.limit === "continue")
		return (
			<section className="prop">
				<Title id={a.persona}>{who(a.persona) + (a.stopped === "timeout" ? " ran out of time" : " used all its tool rounds")}</Title>
				<div className="facts"><span>stopped <Time at={a.asked_at} /></span>{a.attempt > 1 ? <span>{"attempt " + a.attempt}</span> : null}</div>
				{a.origin_line ? <p className="reason clamp c2">{a.origin_line}</p> : null}
				{a.summary ? <p className="muted clamp c2" style={small}>{a.summary}</p> : null}
				<p className="reason">{a.picks_up ? "Picks up where it stopped." : "Starts over; " + plural(a.tool_calls, "tool call") + " already ran."}</p>
				{a.asks_for_gated ? <p className="muted" style={small}>Calls that change things still ask you on a card.</p> : null}
				{a.stalled ? <p className="reason accent">{"Stalled: " + a.stalled + ". Another Continue will likely go the same way unless something changes."}</p> : null}
				<div className="actions">
					{a.approved ? <span className="muted">Continuing.</span> : <Btn className="btn primary" onPress={() => answer("once")}>Continue</Btn>}
					{a.approved ? null : <Btn onPress={() => answer("reject")}>Dismiss</Btn>}
					<SeeRun a={a} at={a.run_started} />
				</div>
			</section>
		);
	return (
		<section className="prop">
			<Title id={a.persona}>{who(a.persona) + " hit its run limit"}</Title>
			<div className="facts"><span>asked <Time at={a.asked_at} /></span><span>{plural(a.runs, "run") + " in the last hour"}</span></div>
			<p className="reason">{"Paused until " + clock(new Date(a.until)) + ", resumes by itself."}</p>
			<p className="muted" style={small}>Messages from other personas wait in its inbox. Yours still start runs.</p>
			<div className="actions"><Btn className="btn primary" onPress={() => answer("once")}>Keep going</Btn></div>
		</section>
	);
}

// ---- every card ----

export { needsApproval };

/** One line for a card: what it is. */
export function approvalLine(a: Card): string {
	if (a.kind === "about") return "Add a line to About you";
	if (a.kind === "app") return "Add the MCP server " + a.name;
	if (a.kind === "settings") return "Change " + (a.lines.length > 2 ? a.lines.length + " settings" : a.lines.map((l: any) => l.label).join(", "));
	if (a.kind === "git") return "Add the git connection " + a.name;
	if (a.kind === "mcp") return "Run " + a.server + "/" + a.tool;
	if (a.kind === "note") return "Keep a note for " + who(a.persona);
	if (a.kind === "save") return (a.action === "created" || a.action === "set" ? "Add " : a.action === "updated" || a.action === "changed" ? "Change " : "Remove ") + (a.what === "skill" ? "a skill" : "a schedule") + " for " + who(a.persona);
	if (a.kind === "browser") return (a.state === "waiting" ? "Waiting for you until " + a.wait_at + ": " + (a.click ? "a step on " : "a form on ") : a.click ? "Allow a step on " : "Send a form on ") + a.site;
	if (a.kind === "script") return (a.stale ? "Out of date: " : "") + (a.job_only ? "Add a job for" : a.new ? "Install" : "Replace") + " script " + a.name;
	if (a.kind === "limit") return a.limit === "continue" ? "Continue a run that stopped" : "Paused until " + clock(new Date(a.until));
	return a.action === "delete" ? "Delete " + who(a.target) : a.import ? "Import " + a.target : a.new ? "Create " + a.target : "Change " + who(a.target) + "’s persona";
}

function CardBody({ a }: { a: Card }) {
	switch (a.kind) {
		case "mcp": return <McpCard a={a} />;
		case "browser": return <BrowserCard a={a} />;
		case "script": return <ScriptCard a={a} />;
		case "limit": return <LimitCard a={a} />;
		case "about": return <AboutCard a={a} />;
		case "app": return <AppCard a={a} />;
		case "git": return <GitCard a={a} />;
		case "settings": return <SettingsCard a={a} />;
		case "port": return <PortCard a={a} />;
		case "note": return <NoteCard a={a} />;
		case "save": return <SaveCard a={a} />;
		default: return <ProposalCard a={a} />;
	}
}

/** A few words of what a card is about, so two cards of one kind tell apart while folded: the note, the call's arguments, the reason given. */
function cardHint(a: Card) {
	const t = a.kind === "note" || a.kind === "about" ? a.line : a.kind === "save" ? (a.what === "skill" ? "skill " : "schedule ") + a.name : a.kind === "mcp" ? a.args_text : a.kind === "limit" ? a.summary : a.kind === "settings" ? a.why : a.reason;
	const one = String(t || "").replace(/\s+/g, " ").trim();
	return one.length > 120 ? one.slice(0, 119) + "…" : one;
}

/** Opens the card it is drawn in: a press that needs a field from the details (a git token) shows them. */
const Unfold = createContext<() => void>(() => {});

/**
 * A card that waits on the owner: a raised card whose head says who wants what and when, with its answer (the body's own buttons) always on
 * it. The rest of the body (the diff, the form, the script, the arguments) is folded under Show details until opened. A browser card whose run
 * waits for the answer now is drawn open, since it has minutes. What is open stays open, on the Approvals page and in the chat alike.
 */
export function CardView({ a, inChat = false }: { a: Card; inChat?: boolean }) {
	useUi(); // what is ticked under Always allow, how far a script was read
	const k = "card:" + a.id;
	const [open, setOpen] = useState(() => opened.has(k) || (a.kind === "browser" && a.state === "waiting"));
	const show = (on: boolean) => { if (on) opened.add(k); else opened.delete(k); setOpen(on); };
	const hint = cardHint(a);
	return (
		<article className={"ask" + (open ? " open" : "")}>
			<div className="ask-head" onClick={(e) => { if (!(e.target as Element).closest("button, a")) show(!open); }}>
				{a.persona && !inChat ? <Avatar id={a.persona} /> : null}
				<span className="card-what">
					<span>{(a.persona && !inChat ? who(a.persona) + ": " : "") + approvalLine(a)}</span>
					{hint && !open ? <span className="card-hint">{hint}</span> : null}
				</span>
				{a.asked_at ? <span className="card-when"><Time at={a.asked_at} /></span> : null}
			</div>
			<CardId.Provider value={a.id}><Unfold.Provider value={() => show(true)}><CardBody a={a} /></Unfold.Provider></CardId.Provider>
			{ui.cardError[a.id] ? <div className="error-line" role="status">{ui.cardError[a.id]}</div> : null}
			<button className="ask-more" aria-expanded={open} onClick={() => show(!open)}>{open ? "Hide details" : "Show details"}</button>
		</article>
	);
}

export function ApprovalsBar() {
	const h = useHouse();
	return (
		<div className="bar">
			<div className="row">
				<div className="t">
					<h1>Approvals</h1>
					<div className="line"><span>{h.approvals.length ? "Personas propose changes and ask to run tools that act on real systems; nothing happens until you approve." : "Nothing waits on you."}</span></div>
				</div>
			</div>
		</div>
	);
}

export function ApprovalsMain() {
	const h = useHouse();
	useUi();
	return (
		<main>
			{ui.flash ? <div className="error-line">{ui.flash}</div> : null}
			{ui.note ? <p className="muted" style={small}>{ui.note}</p> : null}
			{(h.approvals as Card[]).map((a) => <CardView key={a.id} a={a} />)}
			<Grants />
		</main>
	);
}
