// The home page: the greeting and a message to any bot, what needs you in groups that each say why a row is there and how it leaves, what is
// working now and what is coming up. And the Bots place: every bot with what it is doing. A plugin's section on Home is its module's DOM.
import { useState, type ReactNode } from "react";
import {
	api, ask, canReply, clock, faceOf, FAILED_PREFIX, firstLine, focusOnRender, hopLine, isFailedNotice, kindLabel, needsApproval, ownerOf,
	passedHere, pluginSections, plural, plainLine, plainNotice, replyTo, runLink, runOwner, runWho, S, scrollToMessage, sendTo, setPaused, soon, soonAt, unmute, spendNotes, stateOf, statusWord,
	today, ulidDay, unreadFailures, unreadNotices, who, type Message, type PersonaFull, type Spend, type SurfaceRow,
} from "../lib/index.ts";
import { BotLinks } from "../shell/Navigation.tsx";
import { Avatar } from "../shell/Avatar.tsx";
import { Icon } from "../shell/Icon.tsx";
import { DomHost } from "../shell/DomHost.tsx";
import { useViewSections } from "../plugins/View.tsx";
import { Files } from "../ui/Files.tsx";
import { PassButton } from "../ui/Actions.tsx";
import { Composer } from "../chat/Composer.tsx";
import type { Card } from "../approvals/Approvals.tsx";
import { CardStacks } from "../approvals/Stacks.tsx";
import { drawable, Surface } from "../surface/Surface.tsx";
import type { SurfaceView } from "../surface/model.ts";
import { Clamped } from "../ui/Markdown.tsx";
import { render } from "../ui/rerender.ts";
import { useHouse } from "../data/queries.ts";
import { draft, ui, useUi } from "../state/ui.ts";
import { DigestOffer } from "./Digest.tsx";
import { pickBot } from "./pick.ts";
import { proposeStarter, STARTERS, type Starter } from "./starters.ts";
import { Time } from "../ui/Time.tsx";
import { ImportForm } from "../setup/Share.tsx";

// The system's "<id> has an error in persona.md" message while that persona is still in the errors list: its To fix row says the same.
const loadError = (m: Message) => m.from === "bots" && m.id.startsWith("load-") && !!m.about && m.about in S.errors;
// A card's note ("<persona> asks for ... on your approval") while the card waits: its Approvals row is where it is answered.
const ABOUT_CARD = "about-card-";
const cardNote = (m: Message) => m.from === "bots" && m.id.startsWith(ABOUT_CARD) && S.approvals.some((a) => needsApproval(a) && a.id === m.id.slice(ABOUT_CARD.length));
// A call's note ("<bot> asks to run ...", src/mcp-cards.ts) is never a row here: the card is, while it waits, and once it is answered the note asks nothing.
const callNote = (m: Message) => m.from === "bots" && /^card-mcp_/.test(m.id);
// A run that stopped at its timeout or turn cap while its Continue card waits: that card, under Approvals, is where it is dealt with.
const continueCard = (m: Message) => S.approvals.some((a) => needsApproval(a) && a.kind === "limit" && a.run && a.run === m.id.slice(FAILED_PREFIX.length));

/** What a schedule's own run sent that asks nothing (the server marks it, src/web-messages.ts). */
const isReport = (m: Message) => !!m.routine && !!ownerOf(m) && canReply(m) && !m.surface_view && !m.agent_thread && !m.rerouted_from;

/** Home lists every message about no persona (it leaves by its Dismiss) and the five newest persona messages; the rest wait in their chats. */
export function homeUnread(unread: Message[], owner: (m: Message) => string | null) {
	let owned = 0;
	const shown: Message[] = [];
	const rest: Record<string, number> = {};
	for (const m of unread) {
		const o = owner(m);
		if (!o) shown.push(m);
		else if (owned++ < 5) shown.push(m);
		else rest[o] = (rest[o] || 0) + 1;
	}
	return { shown, rest };
}

export function greeting() {
	const hr = new Date().getHours();
	const to = S.owner.name ? ", " + S.owner.name : "";
	return (hr < 5 ? "Still up" : hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening") + to;
}

// ---- Dismiss ----
// A Dismiss in flight, by message id, or by a bulk key: "*" (Dismiss all of the Notices), "failed*" (all Failed runs), "failed:<persona>" (one
// persona's). Its button stays on the page, marked aria-disabled, so it keeps its focus. This is the page's own state, across renders.
const dismissing = new Set<string>();
const dismissErr: Record<string, string> = {};
/** The ids of the Dismiss buttons as the last render drew them: where the focus goes when one leaves. */
let order: string[] = [];
/** The personas whose folded Failed runs are open. */
const openFailed = new Set<string>();
let homeTo = "";
// What he chose himself; without it the default is worked out at every drawing, since the bots can come after the first.
let picked = "";
/** The composer's "Anyone": the bot is picked from what is written (pick.ts). No persona id has a star. */
const ANYONE = "*";
/** The bot the owner wrote to last, by the messages the page has. */
const lastTo = () => (S.messages as Message[]).filter((m) => m.from === S.owner.id && m.to !== S.owner.id && m.to !== "admin").sort((a, b) => b.created.localeCompare(a.created))[0]?.to ?? "";
/** Who the composer's message goes to as it is written now. */
const goesTo = () => (homeTo === ANYONE ? pickBot(draft.home || "", S.personas as PersonaFull[], lastTo()) : homeTo);

export function resetForTest() {
	picked = "";
	homeTo = "";
	order = [];
	openFailed.clear();
	dismissing.clear();
	for (const k of Object.keys(dismissErr)) delete dismissErr[k];
}

const failedOwner = (m: Message) => {
	const run = S.runs.find((r) => r.id === m.id.slice(FAILED_PREFIX.length));
	return run ? runOwner(run) : m.about || m.from;
};
const busyFor = (m: Message) => dismissing.has(m.id) || (isFailedNotice(m) ? dismissing.has("failed*") || dismissing.has("failed:" + failedOwner(m)) : m.from === "bots" && dismissing.has("*"));
// The Failed runs group's own button has a double hyphen in its id: a persona id starts with a letter or digit, so no persona has it.
const buttonOf = (key: string) => (key === "*" ? "dismiss-all" : key === "failed*" ? "dismiss-failed--all" : key.startsWith("failed:") ? "dismiss-failed-" + key.slice(7) : "dismiss-" + key);

/** The bulk buttons that go with these rows: a persona's folded line when none of its failed runs is left, and the Failed runs' Dismiss all when fewer than two are. */
function goneBulk(ms: Message[]) {
	const left = unreadFailures().filter((m) => !continueCard(m)).filter((m) => !ms.includes(m) || !m.done);
	const owners = new Set(left.map(failedOwner));
	return [...new Set(ms.filter(isFailedNotice).map(failedOwner))].filter((o) => !owners.has(o)).map((o) => buttonOf("failed:" + o)).concat(left.length < 2 ? [buttonOf("failed*")] : []);
}
/** Where the focus goes when these Dismiss buttons are gone: the next one, else the one before, else the heading. A button still working is not a place to go. */
function focusTarget(gone: string[]) {
	const at = Math.max(0, Math.min(...gone.map((id) => order.indexOf(id)).filter((i) => i >= 0)));
	const keep = (id: string) => !gone.includes(id) && ![...dismissing].some((k) => buttonOf(k) === id);
	return order.slice(at + 1).find(keep) || order.slice(0, at).reverse().find(keep) || "needs-h";
}
/** Reads each message (POST /done, the one read state). A 404 is a message read elsewhere meanwhile. A refusal keeps the row and says why. */
export async function dismissMessages(ms: Message[], key: string) {
	if (dismissing.has(key) || ms.some(busyFor)) return;
	dismissing.add(key);
	delete dismissErr[key];
	render();
	const failed: string[] = [];
	for (const m of ms) {
		try {
			await api("/api/messages/" + encodeURIComponent(m.id) + "/done", { method: "POST" });
			m.done = true;
		} catch (e) {
			if ((e as { status?: number }).status === 404) m.done = true;
			else failed.push((e as Error).message);
		}
	}
	dismissing.delete(key);
	// Read in the cache too, so everything that counts them (the rail, the pane) draws it now, not after the refresh.
	const read = new Set(ms.filter((m) => m.done).map((m) => m.id));
	if (read.size) S.messages = S.messages.map((x) => (read.has(x.id) ? { ...x, done: true } : x));
	// Computed now, after the awaits: the page has been redrawn since the press, and other Dismisses may have finished first.
	const first = ms.find((m) => !m.done);
	const gone = [buttonOf(key), ...ms.map((m) => "dismiss-" + m.id), ...goneBulk(ms)];
	const holder = document.activeElement;
	if (!holder || holder === document.body || gone.includes(holder.id)) focusOnRender(first ? "dismiss-" + first.id : focusTarget(gone));
	if (failed.length) dismissErr[key] = ms.length === 1 ? "Could not dismiss it: " + failed[0] : "Could not dismiss " + failed.length + " of " + ms.length + ": " + failed[0];
	soon("messages", "personas");
	render();
}

function DismissButton({ m, name }: { m: Message; name: string }) {
	const id = "dismiss-" + m.id;
	const busy = busyFor(m);
	order.push(id);
	return <button className="btn sm" id={id} data-dismiss={m.id} aria-label={name} aria-disabled={busy ? "true" : undefined} onClick={() => void dismissMessages([m], m.id)}>{busy ? "Dismissing…" : "Dismiss"}</button>;
}
/** A Dismiss all over several rows: the same button wherever it is, with the number in its label for a screen reader. */
function DismissAll({ ms, k, label, words = "Dismiss all" }: { ms: Message[]; k: string; label: string; words?: string }) {
	const id = buttonOf(k);
	const busy = dismissing.has(k);
	order.push(id);
	return <button className="link" id={id} aria-label={label} aria-disabled={busy ? "true" : undefined} onClick={() => void dismissMessages(ms, k)}>{busy ? "Dismissing…" : words}</button>;
}
const ErrorLine = ({ k }: { k: string }) => (dismissErr[k] ? <div className="error-line" role="status">{dismissErr[k]}</div> : null);
const chatHref = (id: string) => "#/p/" + encodeURIComponent(id);

// ---- rows ----

/** One message of a persona, or a notice about no persona, which has its Dismiss. */
function MessageRow({ m, owner }: { m: Message; owner: string | null }) {
	const notice = !owner;
	const hop = hopLine(m);
	return (
		<div className="item">
			<Avatar id={m.from} />
			<div>
				<div className="head">
					{m.done ? null : <span className="dot" />}
					<span className="name">{owner && m.from !== "bots" ? <a href={chatHref(owner)}>{who(m.from)}</a> : who(m.from)}</span>
					{m.from === "bots" && owner ? <span>about <a href={chatHref(owner)}>{who(owner)}</a></span> : kindLabel(m) ? <span>{kindLabel(m)}</span> : null}
					<Time at={m.created} />
					{notice ? <DismissButton m={m} name={"Dismiss the notice: " + firstLine(plainNotice(m.body)).slice(0, 80)} /> : null}
				</div>
				{hop ? <div className="muted">{hop}</div> : null}
				<Clamped id={m.id} text={m.from === "bots" ? plainNotice(m.body) : m.body} lines={2} />
				<Files m={m} />
				{canReply(m) && owner ? <div className="actions"><button className="btn" onClick={() => replyTo(m)}>Reply</button><PassButton m={m} /></div> : null}
				{notice ? <ErrorLine k={m.id} /> : null}
			</div>
		</div>
	);
}

/** A failure notice (`run-failed-<run id>`): which run, why, and the two ways out. The run is in today's records when it started today. */
function FailedRow({ m }: { m: Message }) {
	const id = m.id.slice(FAILED_PREFIX.length);
	const run = useHouse().runs.find((r) => r.id === id);
	const about = m.about || m.from;
	const name = run ? runWho(run) : who(about);
	const why = run && ["failed", "timeout", "interrupted"].includes(run.status) ? "run " + statusWord(run.status) : "run did not succeed";
	return (
		<div className="item">
			<Avatar id={run ? runOwner(run) : about} />
			<div>
				<div className="head"><span className="dot" /><span className="name"><a href={chatHref(failedOwner(m))}>{name}</a></span><span className="why">{why}</span><Time at={m.created} /></div>
				{/* The run's id is in the link, not in the sentence: a clamp could cut the sentence inside its parenthesis. */}
				<Clamped id={m.id} text={plainNotice(m.body.replace(/\s*\(run [0-9A-Za-z_-]+\)\s*$/, ""))} lines={2} />
				<div className="actions">
					<DismissButton m={m} name={"Dismiss " + name + ": " + why} />
					<a className="link" href={runLink(id, run ? run.started : ulidDay(id) || today(m.created))}>See the run</a>
				</div>
				<ErrorLine k={m.id} />
			</div>
		</div>
	);
}

/** Failed runs: a persona's own rows while it has two or fewer; with more, one line that says how many and since when, which opens the rows. */
const FAILED_SHOWN = 2;
function FailedRows({ failed }: { failed: Message[] }) {
	const byOwner = new Map<string, Message[]>();
	for (const m of failed) { const o = failedOwner(m); byOwner.set(o, [...(byOwner.get(o) || []), m]); }
	return (
		<>
			{[...byOwner].map(([owner, ms]) => {
				// A folded line's Dismiss that failed in part leaves two rows or fewer, and the line with its error is gone: the reason is drawn under the rows.
				if (ms.length <= FAILED_SHOWN) return <FailedGroup key={owner} k={"failed:" + owner} ms={ms} />;
				const open = openFailed.has(owner);
				const k = "failed:" + owner;
				const since = ms.map((m) => m.created).sort()[0];
				const toggleId = "failed-more-" + owner;
				return (
					<FoldedFailed key={owner} owner={owner} ms={ms} open={open} k={k} since={since} toggleId={toggleId} />
				);
			})}
		</>
	);
}
const FailedGroup = ({ k, ms }: { k: string; ms: Message[] }) => <>{ms.map((m) => <FailedRow key={m.id} m={m} />)}<ErrorLine k={k} /></>;
function FoldedFailed({ owner, ms, open, k, since, toggleId }: { owner: string; ms: Message[]; open: boolean; k: string; since: string; toggleId: string }) {
	// Pushed as it is drawn, so the order is the page's, as a Dismiss's own button is.
	order.push(buttonOf(k));
	return (
		<>
			<div className="item collapsed">
				<Avatar id={owner} />
				<div>
					<div className="head">
						<span className="name"><a href={chatHref(owner)}>{who(owner)}</a></span>
						<span className="why">{plural(ms.length, "failed run") + " since " + clock(new Date(since))}</span>
						<button className="btn sm" id={buttonOf(k)} aria-label={"Dismiss the " + ms.length + " failed runs of " + who(owner)} aria-disabled={dismissing.has(k) ? "true" : undefined} onClick={() => void dismissMessages(ms, k)}>{dismissing.has(k) ? "Dismissing…" : "Dismiss"}</button>
						<button className="link" id={toggleId} aria-expanded={open ? "true" : "false"} onClick={() => { if (open) openFailed.delete(owner); else openFailed.add(owner); focusOnRender(toggleId); render(); }}>{open ? "Hide them" : "Show them"}</button>
						<a className="link" href="#/feed/runs">Runs</a>
					</div>
					<ErrorLine k={k} />
				</div>
			</div>
			{open ? ms.map((m) => <FailedRow key={m.id} m={m} />) : null}
		</>
	);
}

/** A question that waits: who, which, and what it was made after (the same lines the surface carries); a tap opens the chat at its message. */
function SurfaceItem({ s }: { s: SurfaceRow }) {
	const o = s.origin || {};
	return (
		<a className="item" href={chatHref(s.persona)} onClick={() => { if (s.message) scrollToMessage(s.message); }}>
			<Avatar id={s.persona} />
			<div>
				<div className="head"><span className="name">{who(s.persona)}</span><span>{s.kind === "form" ? "has a form for you" : "asks you"}</span><Time at={s.created} /></div>
				<div className="clamp c1">{s.title}</div>
				{o.browsed ? <div className="muted warn">Made in a run that read the web</div> : o.tainted ? <div className="muted warn">Made after reading text from outside</div> : null}
				{o.by ? <div className="muted">Made while working on {o.by === "bots" ? "a message from bots" : who(o.by) + "’s message"}</div> : null}
			</div>
		</a>
	);
}

/** A question answered here: the surface itself, as its chat draws it, under who asks. One the page cannot draw is a line that opens the chat. */
function QuestionItem({ s, m }: { s: SurfaceRow; m: Message | undefined }) {
	const view = m?.surface_view as SurfaceView | undefined;
	if (!m || !drawable(view, s.persona)) return <SurfaceItem s={s} />;
	return (
		<div className="item asked">
			<Avatar id={s.persona} />
			<div>
				<div className="head"><span className="name"><a href={chatHref(s.persona)} onClick={() => scrollToMessage(m.id)}>{who(s.persona)}</a></span><span>{s.kind === "form" ? "has a form for you" : "asks you"}</span><Time at={s.created} /></div>
				<Surface view={view} persona={s.persona} created={m.created} />
			</div>
		</div>
	);
}

/** What the schedules sent: a line per bot, with how many and the newest one's first words. The messages are in its chat. */
function ReportRow({ id, ms }: { id: string; ms: Message[] }) {
	return (
		<a className="item" href={chatHref(id)}>
			<Avatar id={id} />
			<div>
				<div className="head"><span className="name">{who(id)}</span><span>{plural(ms.length, "report")}</span><Time at={ms[0].created} /></div>
				<div className="muted clamp c1">{plainLine(ms[0].body)}</div>
			</div>
		</a>
	);
}

const MISSED_MS = 2 * 86_400_000;
/** What did not run in the last two days and nothing made up for: a schedule caught up on late is in its chat, so it is not told of here. */
export function missedRows(personas: PersonaFull[], now = Date.now()): { persona: string; at: string; why: string }[] {
	return personas.flatMap((p) => (p.missed_schedules ?? []).filter((m) => !m.ran && now - Date.parse(m.at) < MISSED_MS).map((m) => ({
		persona: p.id,
		at: m.last,
		why: (m.source === "review" ? "Its weekly review" : m.source === "job" ? "A script" : "A schedule") + " did not run" + (m.count > 1 ? " " + m.count + " times" : "") + ": this computer was asleep or bots was off.",
	}))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** Schedules that did not fire lately, and why: a run that never happened leaves nothing else to see. */
function Skipped({ rows }: { rows: { persona: string; at: string; why: string }[] }) {
	if (!rows.length) return null;
	return (
		<section className="needs-more" aria-labelledby="skipped-h">
			<h2 id="skipped-h">Did not run</h2>
			<div className="list">
				{rows.slice(0, 5).map((x) => <a key={x.persona + x.at} className="item" href={chatHref(x.persona)}><Avatar id={x.persona} /><div><div className="head"><span className="name">{who(x.persona)}</span><Time at={x.at} /></div><div className="muted">{x.why}</div></div></a>)}
			</div>
			{rows.length > 5 ? <p className="more-unread">{"and " + (rows.length - 5) + " more"}</p> : null}
		</section>
	);
}

const FixRow = ({ id, name, what, text }: { id: string; name: string; what: string; text: string }) => (
	<a className="item" href={chatHref(id)}>
		<Avatar id={id} />
		<div><div className="head"><span className="name">{name}</span><span className="accent">{what}</span></div><div className="muted clamp c2">{text}</div></div>
	</a>
);

/** A bot the failure mute holds: its chat, and Unmute here. */
function MutedRow({ p }: { p: PersonaFull }) {
	const [busy, setBusy] = useState(false);
	return (
		<div className="item">
			<a href={chatHref(p.id)}><Avatar id={p.id} state="asleep" /></a>
			<div>
				<div className="head"><a className="name" href={chatHref(p.id)}>{who(p.id)}</a><span className="accent">{"muted since " + clock(new Date(p.muted!.at))}</span></div>
				<div className="muted">{plural(p.muted!.runs.length, "failed run") + " in an hour. Its schedule and jobs are skipped; your messages still run."}</div>
				<div className="actions unmute">
					<button className="btn sm" aria-disabled={busy ? "true" : undefined} onClick={async () => {
						if (busy) return;
						setBusy(true);
						try { await unmute(p.id); } catch (err) { alert((err as Error).message); } finally { setBusy(false); }
					}}>Unmute</button>
				</div>
			</div>
		</div>
	);
}

/** The rest wait in their chats: a link to each, by how many. */
const MoreUnread = ({ rest }: { rest: Record<string, number> }) => (
	<div className="more-unread">
		More unread from {Object.keys(rest).map((id, i) => <span key={id}>{i ? ", " : ""}<a className="link" href={chatHref(id)}>{who(id) + " (" + rest[id] + ")"}</a></span>)}
	</div>
);

type Group = { key: string; label: string; n: number; note: string | null; rows: ReactNode; extra?: ReactNode; error?: string };

/** A group of Needs you: its heading with the count, one muted line saying why its rows are there and how they leave, its rows. */
const GroupView = ({ g }: { g: Group }) => (
	<section className="needs-group" aria-labelledby={"needs-" + g.key}>
		<div className="group-head"><h3 id={"needs-" + g.key} tabIndex={-1}>{g.label}<span className="count">{g.n}</span></h3>{g.extra || null}</div>
		{g.note ? <p className="group-note">{g.note}</p> : null}
		{g.error ? <ErrorLine k={g.error} /> : null}
		<div className="list">{g.rows}</div>
	</section>
);

/** The first thing to do in a house that has not been used: the example persona and the admin, by the names this house gave them. */
// The spend caps (docs/model.md, Spend caps): from 80% of a cap a soft note, at it a warmer one that says what waits. Each line goes where its
// cap is set: the house's to Settings, General, a bot's own to its Setup page.
function SpendNote({ spend, personas }: { spend: Spend | null; personas: PersonaFull[] }) {
	const notes = spendNotes(spend, personas);
	if (!notes.length) return null;
	const reached = notes.some((n) => n.level === "reached");
	return (
		<section className={"spend-note" + (reached ? " reached" : "")} role="status" aria-label="Token caps">
			{notes.map((n) => (
				<a key={n.key} className={"line " + n.level} href={n.persona ? "#/p/" + encodeURIComponent(n.persona) + "/setup" : "#/settings/general"}>{n.text}</a>
			))}
			<p className="why">{reached ? "Until it resets, schedules, jobs, messages between bots, goals and agents’ requests wait in the inbox. Your own messages still run." : "At the cap, work nobody asked for just now waits until it resets. Your own messages always run."}</p>
		</section>
	);
}

/** The starter bots this house has none of yet: a press leaves a card that shows the whole bot, and on Home the card is right below. */
export function StarterBots({ onHome = false }: { onHome?: boolean }) {
	const h = useHouse();
	const [busy, setBusy] = useState("");
	const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
	const asked = new Set((h.approvals as Card[]).filter((a) => a.import).map((a) => String(a.target)));
	const left = STARTERS.filter((s) => !h.personas.some((p) => p.id === s.id) && !asked.has(s.id));
	const add = async (s: Starter) => {
		if (busy) return;
		setBusy(s.id);
		setSaid(null);
		try {
			await proposeStarter(s);
			setSaid({ text: s.title + " waits for your approval" + (onHome ? " below" : " on Home") + ". Nothing is made until then.", bad: false });
			soon("approvals", "status");
		} catch (e) {
			setSaid({ text: "Could not add it: " + (e as Error).message, bad: true });
		} finally {
			setBusy("");
		}
	};
	if (!left.length && !said) return null;
	return (
		<section className="starter-bots" aria-label="Ready-made bots">
			{left.length ? <h3>Or start with one that is ready</h3> : null}
			<div className="starters">
				{left.map((s) => <button key={s.id} className="starter with-face" aria-disabled={busy ? "true" : undefined} onClick={() => void add(s)}><Avatar id={s.id} size="sm" /><span className="starter-t"><b>{s.title}</b><span>{busy === s.id ? "Adding…" : s.line}</span></span></button>)}
			</div>
			{said ? <p className={said.bad ? "error-line" : "muted"} role="status">{said.text}</p> : null}
		</section>
	);
}

function FirstRun({ ids }: { ids: string[] }) {
	// A starter writes the message into the box above and leaves the sending to the owner.
	const start = (to: string, text: string) => {
		homeTo = picked = to;
		draft.home = text;
		render();
		(document.querySelector(".composer.big textarea") as HTMLElement | null)?.focus();
	};
	return (
		<>
		<div className="starters" role="group" aria-label="To start">
			{ids.includes("admin") ? <button className="starter" onClick={() => start("admin", "I'm new here. Ask me two or three questions about what I'd like help with, then propose a bot for it.")}><b>Make my first bot</b><span>{who("admin") + " asks what you want help with and proposes one. You approve it."}</span></button> : null}
			{ids.includes("example") ? <button className="starter" onClick={() => start("example", "Hello! What can you do?")}><b>Say hello</b><span>{"Write to " + who("example") + " and see an answer come back."}</span></button> : null}
			<a className="starter" href="#/settings/plugins"><b>Look at the plugins</b><span>A task board, your apps and more.</span></a>
		</div>
		<StarterBots onHome />
		</>
	);
}

/** The first thing a house needs: what its bots think with. Each choice opens the Model form on that provider. */
const MODEL_CHOICES: [kind: string, title: string, line: string][] = [
	["chatgpt", "ChatGPT plan", "Sign in with ChatGPT Plus or Pro. No key."],
	["anthropic", "Claude", "With an API key from Anthropic, paid per use."],
	["openai", "On this computer", "LM Studio or Ollama. Nothing leaves your computer."],
	["openai", "Another service", "OpenRouter, OpenAI, Gemini or your own server."],
];
function FirstModel() {
	return (
		<section className="first-model" aria-labelledby="first-model-h">
			<h2 id="first-model-h">Choose how your bots think</h2>
			<p className="muted">bots has no model of its own. Pick one to start; you can change it at any time.</p>
			<div className="starters">
				{MODEL_CHOICES.map(([kind, title, line]) => <a key={title} className="starter" href="#/settings/model" onClick={() => { ui.modelKind = kind; }}><b>{title}</b><span>{line}</span></a>)}
			</div>
		</section>
	);
}

/** Who Home's composer writes to: the page's own homeTo, which HomeMain sets again when the bots change, so the picker never shows a stale one. */
function Picker({ ids }: { ids: string[] }) {
	const [, bump] = useState(0);
	const anyone = homeTo === ANYONE;
	// Drawn again with every key: the composer draws its picker with it (Composer.tsx).
	const to = goesTo();
	const written = !!(draft.home || "").trim();
	return (
		<>
			<label className="picker">
				To
				<span>{!anyone && to ? <Avatar id={to} size="sm" /> : null}</span>
				<select aria-label="Send to" value={homeTo} onChange={(e) => { homeTo = picked = e.target.value; bump((n) => n + 1); }}>
					{ids.length > 1 ? <option value={ANYONE}>Anyone</option> : null}
					{ids.map((id) => <option key={id} value={id}>{who(id)}</option>)}
				</select>
				<span className="chev"><Icon name="chev" size={14} /></span>
			</label>
			{/* Always there, so a reader hears it change; the bot shown is the one the message goes to. */}
			<span className="goes-to" role="status">{anyone && written && to ? <><Avatar id={to} size="sm" />{"Goes to " + who(to)}</> : null}</span>
		</>
	);
}

/** Pause all asks first: it stops every run going and starts nothing until Resume all. */
function askPauseAll() {
	ask({
		title: "Pause every bot?",
		body: ["What runs now stops, as if you pressed Stop on it, and nothing new starts. Messages wait, schedules are skipped, and it holds across a restart until you resume."],
		confirm: "Pause all",
		danger: true,
		run: () => setPaused(null, true),
	});
}

/** What Home says while every bot is paused, with the button that lifts it. */
function HousePaused({ since }: { since: string }) {
	const [busy, setBusy] = useState(false);
	return (
		<div className="paused-note" role="status">
			<Icon name="pause" size={18} />
			<div><div className="lead">Every bot is paused</div><div className="muted">{"Since " + clock(new Date(since)) + ". Messages wait, and run when you resume."}</div></div>
			<button className="btn" aria-disabled={busy ? "true" : undefined} onClick={async () => {
				if (busy) return;
				setBusy(true);
				try { await setPaused(null, false); } catch (err) { alert((err as Error).message); } finally { setBusy(false); }
			}}>Resume all</button>
		</div>
	);
}

export function HomeMain() {
	const h = useHouse();
	useUi();
	const viewed = useViewSections(h.pages, "home");
	order = [];
	const personas = h.personas as PersonaFull[];
	const ids = personas.map((p) => p.id);
	// A house nobody has written to and no run has happened in yet, by everything the page loaded.
	const ran = h.runs.length || (S.dayRuns && S.dayRuns.length) || (h.status && h.status.running && h.status.running.length) || personas.some((p) => (p.runs_last_hour ?? 0) > 0);
	const firstRun = h.owner.id !== "" && !h.messages.some((m) => m.from === h.owner.id) && !ran;
	if (!ids.includes(picked) && !(picked === ANYONE && ids.length > 1)) picked = "";
	homeTo = picked || (ids.length > 1 ? ANYONE : ids[0] || "");

	// A message that shows a surface is listed from the surface files (while it waits), and read in the chat. A failure notice is a Failed runs row.
	const unread = h.messages.filter((m) => m.to === h.owner.id && (!m.done || passedHere.has(m.id)) && !m.agent_thread && !m.surface_view && !isFailedNotice(m) && !loadError(m) && !cardNote(m) && !callNote(m) && !(m.from === "bots" && !ownerOf(m)) && !isReport(m));
	// What schedules sent and asks nothing is one quiet line per bot, under Reports.
	const reports = new Map<string, Message[]>();
	for (const m of h.messages) if (m.to === h.owner.id && !m.done && isReport(m)) reports.set(ownerOf(m)!, [...(reports.get(ownerOf(m)!) || []), m]);
	const reportN = [...reports.values()].reduce((n, ms) => n + ms.length, 0);
	const split = homeUnread(unread, ownerOf);
	const restN = Object.values(split.rest).reduce((a, b) => a + b, 0);
	const notices = unreadNotices();
	const failed = unreadFailures().filter((m) => !continueCard(m));
	// A refusal told for a persona's folded line belongs to rows that are still there.
	for (const k of Object.keys(dismissErr)) if (k.startsWith("failed:") && !failed.some((m) => failedOwner(m) === k.slice(7))) delete dismissErr[k];
	const approvals = h.approvals.filter(needsApproval);
	const fix = [
		...Object.keys(h.errors).map((id) => <FixRow key={"e" + id} id={id} name={id} what="persona.md has an error" text={String(h.errors[id])} />),
		...personas.filter((p) => p.schedule_errors && p.schedule_errors.length).map((p) => <FixRow key={"s" + p.id} id={p.id} name={who(p.id)} what="a schedule is not firing" text={p.schedule_errors!.join("; ")} />),
	];
	const muted = personas.filter((p) => p.muted);
	const byMessage = new Map(h.messages.map((m) => [m.id, m]));
	// What needs the owner is answered here; what is only worth knowing comes after it, and is not in the count (needsYou).
	const groups: Group[] = [
		{ key: "approvals", label: "Approvals", n: approvals.length, note: null, rows: <CardStacks cards={approvals as Card[]} /> },
		{ key: "questions", label: "Questions", n: h.surfaces.length, note: "They close when you answer, or after 7 days.", rows: h.surfaces.map((s) => <QuestionItem key={s.id} s={s} m={s.message ? byMessage.get(s.message) : undefined} />) },
	].filter((g) => g.n > 0);
	const known: Group[] = [
		{ key: "fix", label: "To fix", n: fix.length, note: "Clears once it is fixed.", rows: fix },
		{ key: "muted", label: "Muted", n: muted.length, note: "Muted after 5 failed runs in an hour. Unattended work waits until you unmute it.", rows: muted.map((p) => <MutedRow key={p.id} p={p} />) },
		{ key: "messages", label: "Messages", n: split.shown.length + restN, note: "Read when you open the chat.", rows: <>{split.shown.map((m) => <MessageRow key={m.id} m={m} owner={ownerOf(m)} />)}{Object.keys(split.rest).length ? <MoreUnread rest={split.rest} /> : null}</> },
		{ key: "failed", label: "Failed runs", n: failed.length, note: "Runs that went wrong. Opening the chat or Dismiss clears them.", error: "failed*", extra: failed.length > 1 ? <DismissAll ms={failed} k="failed*" label={"Dismiss all " + failed.length + " failed runs"} /> : null, rows: <FailedRows failed={failed} /> },
		{ key: "notices", label: "Notices", n: notices.length, note: "From Bots itself. They stay until you dismiss them; dismissed ones stay in Activity.", error: "*", extra: notices.length > 1 ? <DismissAll ms={notices} k="*" label={"Dismiss all " + notices.length + " notices"} /> : null, rows: notices.map((m) => <MessageRow key={m.id} m={m} owner={null} />) },
	].filter((g) => g.n > 0);

	// The plugins' sections: each is drawn only when it has something waiting, so it counts against "Nothing needs you".
	const plugged = pluginSections("home");
	const waits = !!groups.length || !!plugged.length || !!viewed.n;
	const quiet = !waits && !known.length && !reportN;
	// No model yet: the step that gives one stands where the composer goes, since nothing written now would be answered.
	const noModel = !!h.status && h.status.model === "unreachable" && h.status.model_configured === false;
	const starting = firstRun && (ids.includes("example") || ids.includes("admin"));
	const now = personas.filter((p) => p.running || p.pending);
	// Bots the owner paused one by one; while the whole house is paused its note says it for all of them.
	const held = h.housePaused ? [] : personas.filter((p) => p.owner_paused && !p.running);
	const next = personas.filter((p) => p.next_fire && !p.running && !p.pending && !p.owner_paused).sort((a, b) => a.next_fire!.localeCompare(b.next_fire!)).slice(0, 3);

	return (
		<main className="home">
			<div className="hero">
				<h1>{greeting()}</h1>
				{noModel ? <FirstModel /> : <><Composer id="home" placeholder="What should happen?" big picker={ids.length ? () => <Picker ids={ids} /> : undefined} onSend={async (text, files) => { const to = goesTo(); await sendTo(to, text, null, files); picked = ""; location.hash = chatHref(to); }} />
				<div className="hint">Enter sends · Shift+Enter for a new line</div>
				{starting ? <FirstRun ids={ids} /> : null}</>}
			</div>
			<SpendNote spend={h.spend} personas={personas} />
			<div className="needs">
				{h.housePaused ? <HousePaused since={h.housePaused} /> : null}
				{/* What answering a card here came to: a card's own words, as the Approvals page says them. */}
				{ui.note ? <p className="muted home-note" role="status">{ui.note}</p> : null}
				{/* Always there for the focus to land on, but not said over an empty first page. */}
				<h2 id="needs-h" tabIndex={-1} className={quiet && (noModel || starting) ? "sr-only" : undefined}>Needs you</h2>
				{waits ? (
					<>
						{groups.map((g) => <GroupView key={g.key} g={g} />)}
						<DomHost nodes={plugged} />
						{viewed.nodes}
					</>
				) : noModel || starting ? null : (
					<div className="needs-empty"><Icon name="check" size={20} /><div><div className="lead">Nothing needs you right now.</div></div></div>
				)}
				{known.length ? (
					<>
						<h2>Worth knowing</h2>
						{known.map((g) => <GroupView key={g.key} g={g} />)}
					</>
				) : null}
				{reportN ? (
					<section className="needs-more" aria-labelledby="reports-h">
						<div className="group-head"><h2 id="reports-h">Reports</h2><DismissAll ms={[...reports.values()].flat()} k="reports" label={"Mark all " + reportN + " reports read"} words="Mark all read" /></div>
						<p className="group-note">What your bots sent on schedule. Each is in its chat.</p>
						<ErrorLine k="reports" />
						<div className="list">{[...reports].map(([id, ms]) => <ReportRow key={id} id={id} ms={ms} />)}</div>
						<DigestOffer n={reportN} />
					</section>
				) : null}
				<Skipped rows={missedRows(personas)} />
				{h.status?.update ? <p className="muted home-note"><a href="#/settings/system">{"bots " + h.status.update.tag.replace(/^v/, "") + " is out. Update in Settings, System"}</a></p> : null}
				{now.length ? (
					<>
						<h2>Working now</h2>
						<div className="list">
							{now.map((p) => {
								const st = stateOf(p);
								return <a key={p.id} className="item" href={chatHref(p.id)}><Avatar id={p.id} busy={st.busy} /><div><div className="head"><span className="name">{who(p.id)}</span></div><div className={st.hot ? "accent" : "muted"}>{st.text}</div></div></a>;
							})}
						</div>
					</>
				) : null}
				{held.length ? (
					<>
						<h2>Paused</h2>
						<div className="list">
							{held.map((p) => <a key={p.id} className="item" href={chatHref(p.id)}><Avatar id={p.id} state="asleep" /><div><div className="head"><span className="name">{who(p.id)}</span><span>{"since " + clock(new Date(p.owner_paused!))}</span></div><div className="muted">Messages wait. Resume it in its chat.</div></div></a>)}
						</div>
					</>
				) : null}
				{next.length && !h.housePaused ? (
					<>
						<h2>Coming up</h2>
						<div className="list">
							{next.map((p) => <a key={p.id} className="item" href={chatHref(p.id)}><Avatar id={p.id} /><div><div className="head"><span className="name">{who(p.id)}</span><span>{soonAt(p.next_fire!)}</span></div><div className="muted clamp c1">{p.description || ""}</div></div></a>)}
						</div>
					</>
				) : null}
				{/* Out of the way at the foot, and it asks first: one press here stops the whole house. */}
				{ids.length && !h.housePaused && !noModel ? <p className="pause-all"><button className="link" onClick={askPauseAll}><Icon name="pause" size={14} />Pause every bot</button></p> : null}
			</div>
		</main>
	);
}

// ---- Bots ----
// The Bots place: every bot with what it is doing, its description and what it has unread. A bot's chat keeps this list beside it in the
// pane; this page is where the place opens, and on a phone it is the list itself.

export function BotsBar() {
	const h = useHouse();
	useUi();
	const n = h.personas.length;
	return (
		<div className="bar">
			<div className="row"><div className="t"><h1>Bots</h1><div className="line">{n ? plural(n, "bot") + " in this house" : "None yet"}</div></div><BotLinks house={h}>{(_, __, control) => control}</BotLinks></div>
		</div>
	);
}

/** How a bot is added: ask Admin, or import one someone shared (the form opens in place). */
function AddBot() {
	const [open, setOpen] = useState(false);
	if (open) return <ImportForm onClose={() => setOpen(false)} />;
	return <><p className="sub">To add a bot, <a href="#/p/admin">ask admin</a>, or <button className="inline-link" onClick={() => setOpen(true)}>import one</button>.</p><StarterBots /></>;
}

export function BotsMain() {
	const h = useHouse();
	useUi();
	const n = h.personas.length;
	return (
		<main className="bots">
			{/* At desktop width the pane lists the bots, so the page asks to pick one; a phone has no pane and shows the list (pages.css). */}
			<div className="bots-pick">
				{n ? <div className="faces" aria-hidden="true">{h.personas.slice(0, 5).map((p) => <Avatar key={p.id} id={p.id} size="lg" />)}</div> : null}
				<h2>{n ? "Pick a bot to talk to" : "No bots yet"}</h2>
				<p>{n ? "Choose one from the list, or write to any of them at once." : "Ask admin to make the first one."}</p>
				{n ? <a className="btn soft" href="#/"><Icon name="compose" size={16} />New message</a> : null}
				<AddBot />
			</div>
			{n || Object.keys(h.errors).length ? (
				<div className="list">
					<BotLinks house={h}>{(rows) => rows.map(({ id, name, persona: p }) => {
						if (!p) return (
							<a key={id} className="item bot-row" href={chatHref(id)}><Avatar id={id} size="lg" state="failed" live /><div><div className="head"><span className="name">{id}</span><span className="accent">persona.md has an error</span></div></div></a>
						);
						const st = stateOf(p);
						const unread = Math.max(p.unread, h.surfaces.filter((x) => x.persona === p.id).length);
						return (
							<a key={p.id} className="item bot-row" href={chatHref(p.id)}>
								<Avatar id={p.id} size="lg" state={faceOf(p, unread)} live />
								<div>
									<div className="head"><span className="name">{name}</span><span className={st.hot ? "accent" : ""}>{st.text}</span></div>
									{p.description ? <div className="muted clamp c2">{p.description}</div> : null}
								</div>
								{unread > 0 ? <span className="unread" aria-label={plural(unread, "unread message")}>{unread > 99 ? "99+" : String(unread)}</span> : null}
							</a>
						);
					})}</BotLinks>
				</div>
			) : (
				<div className="empty">No bots yet.</div>
			)}
			<div className="bots-new"><AddBot /></div>
		</main>
	);
}
