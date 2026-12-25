// A persona's chat: its bar, the goal, the cards that wait on the owner, the thread, the live working line and the composer.
// A plugin's section is its module's DOM, placed with <Legacy>.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
	api, chatState, clock, dayLabel, faceOf, draft, firstLine, hopLine, kindLabel, kTokens, modelWords, needsApproval, plainLine, plainNotice,
	pausedByOwner, pluginSections, unmute, plural, runLink, runningRun, runsPaused, runTask, S, sendTo, setPaused, soon, stateOf, statusWord,
	taskName, taskVerb, toBottom, who, workingOn, ago, type Message, type PersonaFull, type Run, type Session,
} from "../lib/index.ts";
import { Avatar } from "../shell/Avatar.tsx";
import { Icon } from "../shell/Icon.tsx";
import { DomHost } from "../shell/DomHost.tsx";
import { useViewSections } from "../plugins/View.tsx";
import { Files } from "../ui/Files.tsx";
import { PassButton, StopButton } from "../ui/Actions.tsx";
import { ReceiptUndo } from "../ui/Receipt.tsx";
import { Clamped, Markdown } from "../ui/Markdown.tsx";
import { render } from "../ui/rerender.ts";
import { useArrivals } from "../ui/motion.ts";
import { put, QK, queryClient } from "../data/cache.ts";
import { markPersonaRead } from "../data/server.ts";
import { useFeedback, useHouse, useOutcomes, usePersonaTx, useSessions, type House } from "../data/queries.ts";
import { live as liveLines, offline, useConnection, useLive, useUi } from "../state/ui.ts";
import { keepBottom } from "../lib/router.ts";
import { takeScrollTarget } from "../lib/chat.ts";
import { ownerOf, type BotState } from "../lib/status.ts";
import { Time } from "../ui/Time.tsx";
import { Composer } from "./Composer.tsx";
import { drawable, Surface } from "../surface/Surface.tsx";
import { marked as sfMarked, type SurfaceView } from "../surface/model.ts";
import { CardView } from "../approvals/Approvals.tsx";
import { NameLink } from "../ui/NameLink.tsx";
import { LiveTools, Steps, type ToolPart } from "../runs/Steps.tsx";
import { CompactionItem, Divider } from "../ui/Divider.tsx";
import { Block } from "../blocks/Block.tsx";

/** What a run button says on hover while the model does not answer: it is off, since a run would only wait. */
export const WAIT_TITLE = "Runs wait for the model, which is not answering. Messages wait too, and nothing is lost.";
/** What a run button says on hover while the page has lost bots: it is off until the page reconnects. */
export const DOWN_TITLE = "This page lost its connection to bots and is reconnecting.";

const personaOf = (h: House, id: string) => h.personas.find((x) => x.id === id) as PersonaFull | undefined;

/** A button that is off while its request is out, and says what went wrong in an alert, as every button of the page does. */
function Act({ className = "link", onClick, children, disabled, title, ...rest }: { className?: string; onClick(): Promise<unknown> | unknown; children: ReactNode; disabled?: boolean; title?: string; "aria-expanded"?: "true" | "false" }) {
	const [busy, setBusy] = useState(false);
	return (
		<button className={className} disabled={disabled || busy} title={title} {...rest} onClick={async () => {
			setBusy(true);
			try { await onClick(); } finally { setBusy(false); }
		}}>{children}</button>
	);
}

// ---- the bar ----

export function ChatBar({ id }: { id: string }) {
	const h = useHouse();
	useConnection();
	const p = personaOf(h, id);
	if (!p && !h.errors[id]) return <div className="bar plain"><div className="row"><div className="t"><h1>{id}</h1></div></div></div>;
	const st = p ? stateOf(p) : { text: "persona.md has an error", hot: true, busy: false };
	const runNow = async () => {
		try { await api("/api/runs", { method: "POST", body: JSON.stringify({ persona: id }) }); } catch (err) { alert((err as Error).message); }
		soon("status", "personas", "runs");
	};
	return (
		<div className="bar live">
			<div className="row">
				<span className="bar-who"><Avatar id={id} state={headFace(p)} /></span>
				<div className="t">
					<h1>{who(id)}</h1>
					<div className="line"><span className={"state" + (st.hot ? " hot" : "")}>{st.text}</span>{p ? <Meter p={p} /> : null}</div>
				</div>
				{p ? (
					<div className="acts">
						<a className="link" href={"#/p/" + encodeURIComponent(id) + "/setup"}>Setup</a>
						{p.owner_paused ? null : <Act onClick={() => pause(id, true)} title={"Stop what " + who(id) + " is doing and start nothing until you resume"}>Pause</Act>}
						<Act className="btn" onClick={runNow} disabled={!!p.running || !!p.pending || runsPaused() || offline() || !!pausedByOwner(p)} title={pausedByOwner(p) ? "It is paused; resume it first" : p.running ? "It is running now" : p.pending ? "It is about to start" : offline() ? DOWN_TITLE : runsPaused() ? WAIT_TITLE : undefined}>Run now</Act>
					</div>
				) : null}
			</div>
		</div>
	);
}

/** Pause or Resume, from the chat or Home; what went wrong is said in an alert, as every button of the page does. */
async function pause(id: string | null, on: boolean) {
	try { await setPaused(id, on); } catch (err) { alert((err as Error).message); }
}

/** What the chat says while the failure mute holds the persona, with the button that lifts it. */
function MutedNote({ p }: { p: PersonaFull }) {
	if (!p.muted) return null;
	return (
		<div className="paused-note" role="status">
			<Icon name="pause" size={18} />
			<div><div className="lead">{who(p.id) + " is muted after 5 failures in an hour"}</div><div className="muted">{"Since " + clock(new Date(p.muted.at)) + ". Its schedule and jobs are skipped, and messages from other bots and agents wait. Yours still run."}</div></div>
			<Act className="btn" onClick={async () => { try { await unmute(p.id); } catch (err) { alert((err as Error).message); } }}>Unmute</Act>
		</div>
	);
}

/** What the chat says while the owner's pause holds the persona, its own or the house's, with the button that lifts it. */
function PausedNote({ p }: { p: PersonaFull }) {
	const all = S.housePaused;
	if (!all && !p.owner_paused) return null;
	return (
		<>
			{p.owner_paused ? (
				<div className="paused-note" role="status">
					<Icon name="pause" size={18} />
					<div><div className="lead">{who(p.id) + " is paused"}</div><div className="muted">{"Since " + clock(new Date(p.owner_paused)) + ". Messages to it wait, and run when you resume. Its schedule is skipped meanwhile."}</div></div>
					<Act className="btn" onClick={() => pause(p.id, false)}>Resume</Act>
				</div>
			) : null}
			{all ? (
				<div className="paused-note" role="status">
					<Icon name="pause" size={18} />
					<div><div className="lead">Every bot is paused</div><div className="muted">{"Since " + clock(new Date(all)) + ". Messages wait, and run when you resume."}</div></div>
					<Act className="btn" onClick={() => pause(null, false)}>Resume all</Act>
				</div>
			) : null}
		</>
	);
}

/** The session in the bar: its context against the window (amber past the compaction threshold) and what an upkeep is doing. */
function Meter({ p }: { p: PersonaFull }) {
	const s = p.session;
	if (!s || s.mode === "fresh") return null;
	const parts: ReactNode[] = [];
	if (s.compacting) parts.push(<span key="c" className="over">compacting<span className="dots" /></span>);
	else if (s.upkeep) parts.push(<span key="u">{s.upkeep.action === "new" ? "saving before a new session" : "saving before compacting"}<span className="dots" /></span>);
	if (s.tokens != null && s.window) {
		const over = s.compact_at != null && s.tokens >= s.compact_at;
		parts.push(<span key="t" className={over ? "over" : undefined} title={"How full the memory of this chat is: " + kTokens(s.tokens) + " of " + kTokens(s.window) + " tokens." + (s.compact_at ? " Past " + kTokens(s.compact_at) + " the older part is summed up." : "")}>{"chat memory: " + Math.min(100, Math.max(s.tokens ? 1 : 0, Math.round((s.tokens / s.window) * 100))) + "% full"}</span>);
	}
	return parts.length ? <div className="meter">{parts}</div> : null;
}

/** Says a message that comes in while its chat is open, politely, for who does not see it arrive: who wrote and its first line. What was there when the chat opened is not said. */
function useSpoken(id: string, h: House): ReactNode {
	const [said, setSaid] = useState("");
	const heard = useRef<{ id: string; ids: Set<string> } | null>(null);
	useEffect(() => {
		const ms = h.messages.filter((m) => m.from === id && m.to === h.owner.id);
		const before = heard.current && heard.current.id === id ? heard.current.ids : null;
		if (before || h.messages.length) heard.current = { id, ids: new Set(ms.map((m) => m.id)) };
		if (!before) return;
		const news = ms.filter((m) => !before.has(m.id)).sort((a, b) => a.created.localeCompare(b.created));
		if (news.length) setSaid((news.length > 1 ? plural(news.length, "message") + " from " : "") + who(id) + ": " + plainLine(news[news.length - 1].body).slice(0, 200));
	}, [id, h.messages]);
	useEffect(() => setSaid(""), [id]);
	return <div className="sr-only" role="log" aria-live="polite" aria-label="New messages">{said}</div>;
}

// ---- the page ----

export function ChatMain({ id }: { id: string }) {
	const h = useHouse();
	useUi();
	const p = personaOf(h, id);
	const err = h.errors[id] as string | undefined;
	useChatScroll(id, h);
	const viewed = useViewSections(h.pages, "chat", id);
	// A message that comes in while the chat is open rises into place (web/ui/motion.ts).
	const thread = useRef<HTMLDivElement>(null);
	useArrivals(thread, id, ".msg");
	const spoken = useSpoken(id, h);
	if (!p && !err) return <main><p className="sub">There is no bot by that name.</p></main>;
	return (
		<main className="chat">
			{p && p.description ? <p className="desc">{p.description}</p> : null}
			{p ? <PausedNote p={p} /> : null}
			{p ? <MutedNote p={p} /> : null}
			{p ? <GoalView p={p} /> : null}
			{err ? <div className="error-line">{"persona.md has an error: " + err}</div> : null}
			{p && p.warnings.length ? p.warnings.map((w, i) => <div key={i} className="error-line">{w}</div>) : null}
			{p ? <DomHost nodes={pluginSections("chat", id)} /> : null}
			{p ? viewed.nodes : null}
			<Cards id={id} />
			{spoken}
			<div className="thread" ref={thread}>
				<Thread id={id} />
				{p ? <Working p={p} /> : null}
			</div>
			{p ? <Dock id={id} /> : null}
		</main>
	);
}

/** The bar's figure stands still: working shows as its plain face, since the working pose is made to move (the sidebar's figure and the bar's words say it works). */
const headFace = (p: PersonaFull | undefined): BotState => { const f = p ? faceOf(p, 0) : "failed"; return f === "working" ? "awake" : f; };

/** Whether the owner can see this page now: its tab shown and its window in front. A chat open in a background tab, a window behind another
 * or on another computer reads nothing; its messages are read when he comes back to it. */
const lookingNow = () => document.visibilityState === "visible" && document.hasFocus();

function useLooking(): boolean {
	const [on, setOn] = useState(lookingNow);
	useEffect(() => {
		const check = () => setOn(lookingNow());
		document.addEventListener("visibilitychange", check);
		window.addEventListener("focus", check);
		window.addEventListener("blur", check);
		return () => {
			document.removeEventListener("visibilitychange", check);
			window.removeEventListener("focus", check);
			window.removeEventListener("blur", check);
		};
	}, []);
	return on;
}

/**
 * What the open chat does as its data changes: it marks what it shows read; it keeps at its end when it was there as new lines come in (sampled
 * before React draws them); and, once its messages are in, it opens at the message a link named (Home's question rows).
 */
function useChatScroll(id: string, h: House) {
	const unread = h.messages.some((m) => m.to === h.owner.id && !m.done && ownerOf(m) === id);
	const looking = useLooking();
	useEffect(() => { if (unread && looking) void markPersonaRead(id); }, [id, unread, looking]);
	// Sampled as it draws, before React changes the page: a draw that grew the chat keeps it at its end only if it was there.
	const atEnd = useRef(true);
	atEnd.current = keepBottom();
	useLayoutEffect(() => { if (atEnd.current) toBottom(); });
	useLayoutEffect(() => {
		if (!h.messages.length) return;
		const to = takeScrollTarget();
		const at = to && document.getElementById("m-" + to);
		if (at) at.scrollIntoView({ block: "center" });
	}, [h.messages.length > 0]);
}

function Dock({ id }: { id: string }) {
	const reply = chatState.reply && chatState.reply.persona === id ? chatState.reply : null;
	return (
		<div className="composer-dock">
			{reply ? (
				<div className="replying">
					<span>{"Replying to “" + reply.preview + "”"}</span>
					<button className="iconbtn" style={{ width: 28, height: 28 }} aria-label="Start a new thread instead" title="New thread instead" onClick={() => { chatState.setReply(null); render(); }}><Icon name="x" size={16} /></button>
				</div>
			) : null}
			<Composer id={id} placeholder={"Message " + who(id)} onSend={async (text, files) => {
				const r = chatState.reply;
				await sendTo(id, text, r && r.persona === id ? r.thread : null, files);
				chatState.setReply(null);
				render();
				toBottom();
			}} />
		</div>
	);
}

/** The cards of this persona that wait on the owner, folded as on the Approvals page, above the thread; answered there or here alike. */
function Cards({ id }: { id: string }) {
	const cards = useHouse().approvals.filter((a) => (a as { persona?: string }).persona === id && needsApproval(a));
	if (!cards.length) return null;
	return (
		<section className="chat-cards" aria-label="Waiting on you">
			<div className="chat-cards-h">{plural(cards.length, "card") + " waiting on you"}<a className="link" href="#/approvals">All approvals</a></div>
			{cards.map((a) => <CardView key={a.id} a={a} inChat />)}
		</section>
	);
}

// ---- the thread ----

/** Why the session before this one ended, as the "New session" divider says it. */
const ENDED: Record<string, string> = { alex: "you started it", recovery: "the last one kept failing", upgrade: "sessions began", deleted: "the bot was made again", mode: "it went from fresh to continuous", browsed: "its last run used the browser", model: "it moved to a model with less room" };

type Item = { t: number; k: string; m?: Message; at?: string; session?: Session; prev?: Session; compaction?: Session["compactions"] extends (infer C)[] | undefined ? C : never; upkeep?: Run; goalRun?: Run };

/** Messages, the persona's session changes and its upkeep and goal runs, in time order. */
export function threadItems(h: House, sessions: Session[], id: string): Item[] {
	const items: Item[] = h.messages.filter((m) => m.to === id || m.from === id || (m.from === "bots" && m.to === h.owner.id && m.about === id)).map((m) => ({ t: Date.parse(m.created) || 0, k: m.id, m }));
	sessions.forEach((s, i) => {
		// At the moment the last session ended: the owner's message that started the new one comes after it.
		const at = i > 0 ? sessions[i - 1].ended || s.started : null;
		// A fresh persona starts over every run anyway: that its conversation was replaced for retention says nothing to the owner.
		if (at && sessions[i - 1].reason !== "age") items.push({ t: Date.parse(at), k: "s" + s.conv, at, session: s, prev: sessions[i - 1] });
		for (const c of s.compactions || []) if (c.at) items.push({ t: Date.parse(c.at), k: "c" + c.entry, compaction: c });
	});
	for (const r of h.runs) if (r.persona === id && r.upkeep && r.status !== "running") items.push({ t: Date.parse(r.started) || 0, k: r.id, upkeep: r });
	for (const r of h.runs) if (r.persona === id && r.goal) items.push({ t: Date.parse(r.started) || 0, k: "g" + r.id, goalRun: r });
	items.sort((a, b) => a.t - b.t || a.k.localeCompare(b.k));
	return items;
}

const Sys = ({ children }: { children: ReactNode }) => <div className="msg house sys">{children}</div>;

function Thread({ id }: { id: string }) {
	const h = useHouse();
	const items = threadItems(h, useSessions(id), id);
	if (!items.length) return <div className="empty" style={{ textAlign: "center", padding: "40px 0" }}>No messages yet. Say hello.</div>;
	const out: ReactNode[] = [];
	let lastDay = "";
	let lastWho = "";
	for (const it of items) {
		const d = new Date(it.t);
		const dk = it.t ? d.toDateString() : "";
		if (dk && dk !== lastDay) { out.push(<div key={"d" + dk} className="day">{dayLabel(d)}</div>); lastDay = dk; lastWho = ""; }
		if (it.session) {
			out.push(<Divider key={it.k}>New session · <Time at={it.at!} /> · {ENDED[it.prev!.reason ?? ""] || "the last one ended"}</Divider>);
			lastWho = "";
			continue;
		}
		if (it.compaction) { out.push(<CompactionItem key={it.k} c={it.compaction} />); lastWho = ""; continue; }
		if (it.upkeep) { out.push(<Upkeep key={it.k} r={it.upkeep} />); lastWho = ""; continue; }
		if (it.goalRun) { out.push(<GoalRun key={it.k} r={it.goalRun} />); lastWho = ""; continue; }
		const m = it.m!;
		if (m.from === "bots" && m.kind === "reflect") { out.push(<ReflectItem key={m.id} m={m} />); lastWho = ""; continue; }
		// The owner's answer on a surface shows on the surface itself, answered, not as a line of its own.
		if (m.from === "bots" && m.kind === "ui-action") continue;
		// A persona's own change to a skill or schedule: one line, with Undo while it is as the change left it.
		if (m.from === "bots" && m.to === h.owner.id && m.receipt) {
			out.push(<Sys key={m.id}><div className="receipt"><span>{firstLine(m.body)}</span>{" · "}<Time at={m.created} /> <ReceiptUndo id={m.receipt} state={m.receipt_undo} what={m.receipt.startsWith("skill_") ? "the skill" : "the schedule"} link /></div></Sys>);
			lastWho = "";
			continue;
		}
		if (m.from === "bots" && m.to === h.owner.id) {
			out.push(<Sys key={m.id}><div>Notice · <Time at={m.created} /></div><Clamped id={m.id} text={plainNotice(m.body)} lines={2} /></Sys>);
			lastWho = "";
			continue;
		}
		if (m.from === h.owner.id && m.to === id) {
			out.push(<Mine key={m.id} m={m} />);
			lastWho = h.owner.id;
		} else if (m.from === id && m.to === h.owner.id) {
			out.push(<Theirs key={m.id} id={id} m={m} first={lastWho !== id} />);
			lastWho = id;
		} else if (m.from === "bots") {
			out.push(<Sys key={m.id}><div className="clamp c2">{m.kind === "schedule" ? "Scheduled run · " : m.kind === "job" ? "Script output · " : ""}<Time at={m.created} />{" · " + firstLine(m.body)}</div></Sys>);
			lastWho = "";
		} else {
			out.push(<HouseTraffic key={m.id} id={id} m={m} />);
			lastWho = "";
		}
	}
	return <>{out}</>;
}


function Mine({ m }: { m: Message }) {
	return (
		<div className="msg me">
			{m.kind === "feedback" || m.kind === "goal" ? <div className="label">{m.kind}</div> : null}
			<div className="bubble">{m.kind === "feedback" ? <FeedbackBody body={m.body} /> : <Markdown text={m.body} />}</div>
			<Files m={m} />
			<div className="when"><Time at={m.created} /></div>
		</div>
	);
}

function Theirs({ id, m, first }: { id: string; m: Message; first: boolean }) {
	const [fbOpen, setFbOpen] = useState(false);
	// A question or form it made: drawn from its file in place of the text; the text stays for a page that cannot draw it.
	const view = m.surface_view as SurfaceView | undefined;
	const surface = drawable(view, id) ? view : null;
	const hop = hopLine(m);
	return (
		<div className="msg them" id={m.surface_view ? "m-" + m.id : undefined}>
			{first ? <Avatar id={id} /> : <span />}
			<div>
				<div className="who">{first ? <span>{who(id)}</span> : null}{kindLabel(m) ? <span className="k">{kindLabel(m)}</span> : null}</div>
				{m.rerouted_from ? <div className={m.passed_on ? "note muted" : "note accent"}>{hop}</div> : m.note ? <div className="note accent">{m.note}</div> : null}
				{surface ? <Surface view={surface} persona={id} created={m.created} /> : m.block ? <Block block={m.block} persona={id} /> : <Markdown text={m.body} />}
				<Files m={m} />
				{surface && sfMarked(surface) ? null : <div className="when"><Time at={m.created} /></div>}
				<div className="actions">
					<button className="link" onClick={() => { chatState.setReply({ persona: id, thread: m.thread ?? null, preview: firstLine(m.body) }); render(); chatState.focusComposer(); }}>Reply to this</button>
					<PassButton m={m} />
					<FeedbackActions id={id} m={m} open={fbOpen} toggle={() => setFbOpen((o) => !o)} />
				</div>
				{fbOpen ? <FeedbackField id={id} m={m} close={() => setFbOpen(false)} /> : null}
			</div>
		</div>
	);
}

/** The persona's traffic with the rest of the house: small, folded, a tap away. */
function HouseTraffic({ id, m }: { id: string; m: Message }) {
	const other = m.from === id ? m.to : m.from;
	return (
		<div className="msg house">
			<Avatar id={m.from} size="sm" />
			<div>
				<div className="who">
					{m.from === id ? <>{who(id)} wrote to <b><NameLink id={other} /></b></> : <><b><NameLink id={other} /></b>{" wrote to " + who(id)}</>}
					{kindLabel(m) ? " · " + kindLabel(m) : ""}{" · "}<Time at={m.created} />
				</div>
				<Clamped id={m.id} text={m.body} lines={2} />
				<Files m={m} />
				{m.to === id ? <ReadIn id={id} m={m} /> : null}
			</div>
		</div>
	);
}

/**
 * Under another bot's message to this one: the run that took it, from today's records, and whether that run wrote
 * anything back, so a message the persona read and chose not to answer does not look skipped. Nothing for an older
 * message, whose day's runs the page has not read, or one still waiting for its run. A reply to a persona whose persona.md
 * does not load is not in the page's messages, so a run that answered only that persona reads as no reply.
 */
function ReadIn({ id, m }: { id: string; m: Message }) {
	const h = useHouse();
	const r = (h.runs || []).find((x) => x.persona === id && x.consumed?.includes(m.id));
	if (!r) return null;
	const link = <a className="link" href={runLink(r.id, r.started)}>{r.status === "running" ? "Reading it now" : r.status === "succeeded" ? "Read in its run" : "Its run " + statusWord(r.status)}</a>;
	// "No reply" only when the messages the page holds (the newest 500) reach back past the run's start, so a reply is not just out of reach.
	const reach = h.messages.length < 500 || h.messages.some((x) => Date.parse(x.created) <= Date.parse(r.started));
	const silent = r.status === "succeeded" && reach && !h.messages.some((x) => x.from === id && x.run === r.id);
	return <div className="read-in">{link}{silent ? " · no reply" : ""}</div>;
}


/** One line per round of a goal, linking to its run. */
function GoalRun({ r }: { r: Run }) {
	const g = r.goal!;
	const how = r.status === "running" ? " under way" : r.status === "succeeded" ? "" : " " + statusWord(r.status);
	return <Sys><a href={runLink(r.id, r.started)}>{"Goal round " + g.round + " of " + g.of + how}</a>{" · "}<Time at={r.started} /></Sys>;
}

function Upkeep({ r }: { r: Run }) {
	const u = r.upkeep!;
	const n = u.saved || 0;
	const saved = n ? "Saved " + n + (n === 1 ? " note" : " notes") : "Nothing new to save";
	return (
		<Sys>
			<a href={runLink(r.id, r.started)}>{saved}{u.action === "new" ? " before a new session" : " before compacting"}</a>
			{" · "}<Time at={r.started} />
			{u.error ? " · the compaction failed" : u.action === "compact" && !(r.compactions || []).length ? " · nothing to compact yet" : ""}
		</Sys>
	);
}

// The weekly review as one line: what it changed and how the week went, linking to its run. The run is found in the scorecard when
// today's records no longer have it.
const VERDICT_WORDS: Record<string, string> = { worse: "the week went worse", better: "the week went better", same: "the week was about the same" };
function ReflectItem({ m }: { m: Message }) {
	const runs = useHouse().runs;
	const o = useOutcomes(m.to).find((x) => x.id === "outcome_" + m.id);
	const verdict = o && o.verdict && VERDICT_WORDS[o.verdict] ? <>{" · "}<span className={o.verdict === "worse" ? "accent" : ""}>{VERDICT_WORDS[o.verdict]}</span></> : null;
	const live = runs.find((x) => (x.consumed || []).includes(m.id));
	const r = live || (o && o.review ? { id: o.review.run, started: o.review.date, status: o.review.status, reflect: o.review.reflect } : null);
	if (!r && String(m.note || "").startsWith("skipped:")) return <Sys>Weekly review skipped: a quiet week · <Time at={m.created} />{verdict}</Sys>;
	if (!r) return <Sys>Weekly review · <Time at={m.created} />{verdict}</Sys>;
	const at = live ? live.started : m.created;
	if (r.status === "running") return <Sys><a href={runLink(r.id, r.started)}>Weekly review under way</a>{" · "}<Time at={at} /></Sys>;
	if (r.status !== "succeeded") return <Sys><a href={runLink(r.id, r.started)}>{"Weekly review " + statusWord(r.status)}</a>{" · "}<Time at={at} />{verdict}</Sys>;
	const x = r.reflect || {};
	const parts: string[] = [];
	if (x.skills_saved) parts.push("updated " + plural(x.skills_saved, "skill"));
	if (x.skills_deleted) parts.push("deleted " + plural(x.skills_deleted, "skill"));
	if (x.memory_rewritten) parts.push("tidied memory");
	if (x.notes) parts.push("saved " + plural(x.notes, "note"));
	return <Sys><a href={runLink(r.id, r.started)}>{"Weekly review: " + (parts.length ? parts.join(", ") : "nothing to change")}</a>{" · "}<Time at={at} />{verdict}</Sys>;
}

const queryClientFeedback = (id: string): { message: string; verdict: string }[] => queryClient.getQueryData(QK.feedback(id)) ?? [];

// ---- feedback: Good (noted, no run) and Not right… (a note to the persona, in the reply's thread) ----

function verdictOf(given: { message: string; verdict: string }[], m: Message) {
	const f = given.filter((x) => x.message === m.id);
	return f.length ? f[f.length - 1].verdict : null;
}

export async function giveFeedback(id: string, m: Message, verdict: "good" | "wrong", note: string): Promise<boolean> {
	try {
		await api("/api/feedback", { method: "POST", body: JSON.stringify({ persona: id, message: m.id, verdict, note: note || undefined }) });
		put(QK.feedback(id), [...(queryClientFeedback(id)), { message: m.id, verdict }]);
		if (verdict === "wrong") delete draft["fb:" + m.id];
	} catch (err) {
		alert((err as Error).message);
		return false;
	}
	render();
	soon("feedback", "messages", "status", "personas");
	return true;
}

/** A feedback message as the owner sees it: the reply's start (the "> " lines) set off by a rule, the note as text. */
function FeedbackBody({ body }: { body: string }) {
	const lines = String(body || "").replace(/\s+$/, "").split("\n");
	const first = lines.findIndex((l) => l.startsWith(">"));
	if (first < 0) return <Markdown text={body} />;
	let end = first;
	while (end < lines.length && (lines[end].startsWith(">") || (!lines[end].trim() && lines[end + 1] && lines[end + 1].startsWith(">")))) end++;
	return (
		<>
			<Markdown text={lines.slice(0, first).join("\n")} />
			<div className="fbquote"><Markdown text={lines.slice(first, end).map((l) => l.replace(/^> ?/, "")).join("\n")} /></div>
			<Markdown text={lines.slice(end).join("\n")} />
		</>
	);
}

function FeedbackActions({ id, m, open, toggle }: { id: string; m: Message; open: boolean; toggle(): void }) {
	const given = useFeedback(id);
	if (!given.ready) return null; // not loaded yet: an already judged reply would offer its buttons again
	const v = verdictOf(given.data, m);
	if (v === "good") return <span className="noted">noted</span>;
	if (v === "wrong") return <span className="noted">feedback sent</span>;
	return (
		<>
			<Act onClick={() => giveFeedback(id, m, "good", "")}>Good</Act>
			<button className="link" aria-expanded={open ? "true" : "false"} onClick={toggle}>Not right…</button>
		</>
	);
}

function FeedbackField({ id, m, close }: { id: string; m: Message; close(): void }) {
	const key = "fb:" + m.id;
	const [busy, setBusy] = useState(false);
	const send = async (text: string) => {
		setBusy(true);
		if (await giveFeedback(id, m, "wrong", text.trim())) close();
		else setBusy(false);
	};
	return (
		<div className="fb" role="group" aria-label="Not right">
			<textarea
				rows={2}
				autoFocus
				data-key={key}
				placeholder="What should it have done?"
				aria-label="What should it have done? (optional)"
				defaultValue={draft[key] || ""}
				onChange={(e) => { draft[key] = e.target.value; e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight + 2, 240) + "px"; }}
				onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(e.currentTarget.value); } }}
			/>
			<div className="actions">
				<button className="btn primary" disabled={busy} onClick={(e) => void send((e.currentTarget.closest(".fb")!.querySelector("textarea") as HTMLTextAreaElement).value)}>{"Send to " + who(id)}</button>
				<button className="link" onClick={close}>Cancel</button>
				<span className="hint">{who(id) + " gets your note in this thread and answers."}</span>
			</div>
		</div>
	);
}

// ---- the live line ----

function Working({ p }: { p: PersonaFull }) {
	const id = p.id;
	const h = useHouse();
	useLive();
	const r = p.running ? runningRun(id) : null;
	const ptx = usePersonaTx(id, r);
	if (p.running) {
		const live = liveLines[id] && (!r || liveLines[id].run === r.id) ? liveLines[id] : { text: "", tools: [] };
		const tx = ptx && r && ptx.run === r.id ? ptx.messages : [];
		const parts = tx.filter((x) => x.type === "assistant").flatMap((x) => (x.content || []).filter((c) => c.type === "tool"));
		const task = runTask(r);
		return (
			<div className="working" aria-live="polite">
				<span className="spin" aria-hidden="true" />
				<div>
					<div className="who"><b>{who(id)}</b>{" is "}<span className="dots">{task ? <>{taskVerb(task)}{task.href ? <a href={task.href}>{taskName(task)}</a> : taskName(task)}</> : workingOn(r)}</span></div>
					<Steps parts={parts as ToolPart[]} keyBase={"ptx:" + (r ? r.id : id)} />
					<LiveTools tools={live.tools} />
					<div className="live-text muted" id="live-text">{live.text}</div>
					{r ? <div className="actions" style={{ marginTop: 4 }}><a className="link" href={runLink(r.id, r.started)}>Open the run</a><StopButton r={r} /></div> : null}
				</div>
			</div>
		);
	}
	if (p.pending) {
		return (
			<div className="working">
				<span className="spin still" aria-hidden="true" />
				<div className="who">
					{runsPaused() ? <><b>{who(id)}</b>{" is waiting for the model (" + modelWords(h.status!).title.toLowerCase() + ")."}</> : <><b>{who(id)}</b> is about to start<span className="dots" /></>}
				</div>
			</div>
		);
	}
	return <RetryLine p={p} />;
}

/** The persona's latest run, when it did not finish and nobody has picked it up. */
function RetryLine({ p }: { p: PersonaFull }) {
	useConnection();
	const r = useHouse().runs.find((x) => x.persona === p.id && !x.build && !x.triggers.some((t) => t === "upkeep" || t === "reflect"));
	if (!r || !["failed", "timeout", "interrupted", "stopped"].includes(r.status) || (r.limit && r.limit.decision)) return null;
	// A goal still going owns its next round; Retry would run outside its round cap.
	if (r.goal && p.goal && (p.goal.state === "active" || p.goal.state === "paused")) return null;
	const head = <a href={runLink(r.id, r.started)}>{r.outcome === "context_full" ? "Last run filled its context" : "Last run " + statusWord(r.status)}</a>;
	// A task's run that filled its context is not retried from here (the server refuses it): the Board has the task.
	const task = r.outcome === "context_full" ? runTask(r) : null;
	if (task && task.href) return <Sys>{head}{" · "}<a href={task.href}>{"See " + taskName(task) + " on the " + task.label}</a></Sys>;
	const retry = async () => {
		try { await api("/api/runs/" + encodeURIComponent(r.id) + "/retry", { method: "POST" }); } catch (err) { alert((err as Error).message); }
		soon("status", "personas", "runs", "approvals");
	};
	return <Sys>{head}{" · "}<Act onClick={retry} disabled={runsPaused() || offline()} title={offline() ? DOWN_TITLE : runsPaused() ? WAIT_TITLE : undefined}>Retry</Act></Sys>;
}

// ---- the goal: set by the owner, judged after each round, ended here ----

const GOAL_END: Record<string, string> = { done: "Done", exhausted: "Not done after every round", stopped: "Ended by you", failed: "Failed", stalled: "Stalled" };
const goalKeys = (id: string) => ["goal:text:" + id, "goal:rounds:" + id];

export async function goalAction(id: string, what: "" | "end" | "resume", body?: object): Promise<boolean> {
	let ok = true;
	try {
		await api("/api/personas/" + encodeURIComponent(id) + "/goal" + (what ? "/" + what : ""), { method: "POST", body: JSON.stringify(body || {}) });
		if (!what) for (const k of goalKeys(id)) delete draft[k];
	} catch (err) {
		alert((err as Error).message);
		ok = false;
	}
	soon("personas", "status", "runs", "messages");
	return ok;
}

function GoalForm({ id, close }: { id: string; close(): void }) {
	const [textKey, roundsKey] = goalKeys(id);
	const [busy, setBusy] = useState(false);
	const start = async (box: HTMLElement) => {
		const ta = box.querySelector("textarea")!;
		const text = ta.value.trim();
		if (!text) { ta.focus(); return; }
		setBusy(true);
		const rounds = Number((box.querySelector("input") as HTMLInputElement).value);
		if (await goalAction(id, "", { text, max_rounds: rounds })) close();
		else setBusy(false);
	};
	return (
		<div className="goal" role="group" aria-label="Set a goal">
			<p className="head">Set a goal</p>
			<p className="why">{"After each run a judge reads the reply and says done or not; until it is done, " + who(id) + " runs again. Rounds count against its hourly runs."}</p>
			<textarea rows={3} data-key={textKey} placeholder={"What should " + who(id) + " keep working on until it is done?"} aria-label="Goal" defaultValue={draft[textKey] || ""} onChange={(e) => { draft[textKey] = e.target.value; }} />
			<label className="why">At most <input type="number" min={1} max={20} defaultValue={draft[roundsKey] != null ? draft[roundsKey] : 5} data-key={roundsKey} aria-label="Rounds at most" onChange={(e) => { draft[roundsKey] = e.target.value; }} /> rounds</label>
			<div className="actions">
				<button className="btn primary" disabled={busy} onClick={(e) => void start(e.currentTarget.closest(".goal") as HTMLElement)}>Start</button>
				<button className="link" onClick={() => { for (const k of goalKeys(id)) delete draft[k]; close(); }}>Cancel</button>
			</div>
		</div>
	);
}

function GoalView({ p }: { p: PersonaFull }) {
	const [form, setForm] = useState(false);
	const [ending, setEnding] = useState(false);
	const g = p.goal;
	const open = !!g && (g.state === "active" || g.state === "paused");
	// A goal opened by other means: its end must not bring the empty form back.
	if (open && form) setForm(false);
	if (!open && form) return <GoalForm id={p.id} close={() => setForm(false)} />;
	const setLink = <button className="btn sm soft" onClick={() => setForm(true)}>{g ? "Set a new goal" : "Set a goal"}</button>;
	if (!g) return <div className="actions" style={{ marginTop: 8 }}>{setLink}</div>;
	let st: ReactNode;
	if (g.state === "paused") st = <span className="st hot"> · paused: the judge's answer could not be read</span>;
	else if (g.state === "active" && runsPaused()) st = <span className="st hot"> · waiting for the model</span>;
	else if (g.state === "active" && g.waiting && p.paused) st = <span className="st hot">{" · waiting for its hourly runs, until " + clock(new Date(p.paused))}</span>;
	else if (g.state === "active" && g.phase === "judge") st = <span className="st"> · the judge is reading the reply<span className="dots" /></span>;
	else if (g.state === "active") st = <span className="st">{p.running ? " · working" : " · about to run"}</span>;
	else st = <span className="st">{" · " + GOAL_END[g.state] + (g.ended_at ? ", " + ago(g.ended_at) : "")}</span>;
	return (
		<div className="goal" role="group" aria-label="Goal">
			<p className="head">{open ? "Goal, round " + g.round + " of " + g.max_rounds : "Last goal, " + plural(g.round, "round")}{st}</p>
			<p className="text">{g.text}</p>
			{g.reason ? <p className="why">{"The judge said: “" + g.reason + "”"}</p> : null}
			{g.failure && !open && g.state === "failed" ? <p className="why">{"Why it failed: " + g.failure}</p> : null}
			{g.state === "stalled" && g.stalled ? <p className="why">{"Why it stopped: " + g.stalled + ". Continue gives it another round."}</p> : null}
			{open && ending ? (
				<>
					<p className="why">{p.running ? "End the goal? The round going now stops, and the goal cannot be picked up again." : "End the goal? It cannot be picked up again."}</p>
					<div className="actions">
						<Act className="btn danger" onClick={async () => { if (await goalAction(p.id, "end")) setEnding(false); }}>End goal</Act>
						<button className="link" onClick={() => setEnding(false)}>Cancel</button>
					</div>
				</>
			) : (
				<div className="actions">
					{g.state === "paused" ? <Act onClick={() => goalAction(p.id, "resume")}>Judge again</Act> : null}
					{g.state === "stalled" ? <Act onClick={() => goalAction(p.id, "resume")} disabled={!!pausedByOwner(p)} title={pausedByOwner(p) ? "It is paused; resume it first" : undefined}>Continue</Act> : null}
					{open ? <button className="link" onClick={() => setEnding(true)}>End goal</button> : setLink}
				</div>
			)}
		</div>
	);
}

