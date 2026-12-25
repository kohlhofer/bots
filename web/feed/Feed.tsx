// The Activity page: the house's whole traffic and what the personas changed, newest first, by kind (#/feed/<kind>); the pane lists the kinds.
import type { ReactNode } from "react";
import { api, hopLine, kindLabel, plainNotice, plural, route, S, soon, today, toolWords, who, type FeedItem } from "../lib/index.ts";
import { useFeed, useHouse, usePersonas, useRuns } from "../data/queries.ts";
import { ui, useUi } from "../state/ui.ts";
import { Avatar } from "../shell/Avatar.tsx";
import { Files } from "../ui/Files.tsx";
import { Disclose } from "../ui/Disclose.tsx";
import { Pill } from "../ui/Pill.tsx";
import { Clamped } from "../ui/Markdown.tsx";
import { NameLink } from "../ui/NameLink.tsx";
import { Time } from "../ui/Time.tsx";
import { ReceiptUndo } from "../ui/Receipt.tsx";

const runHref = (x: { run: string; date: string }) => "#/runs/" + encodeURIComponent(x.run) + "/" + encodeURIComponent(x.date);
const lineClass = (l: string) => (l.startsWith("+") ? "a" : l.startsWith("-") ? "d" : l.startsWith("@@") ? "h" : "");
const Diff = ({ diff, label }: { diff?: string; label: string }) => (
	<div className="diff" role="figure" aria-label={label}>{(diff || "").replace(/\n$/, "").split("\n").map((l, i) => <span key={i} className={lineClass(l)}>{l}</span>)}</div>
);

const SKILL_VERB: Record<string, string> = { created: "saved a new skill", updated: "updated its skill", deleted: "deleted its skill" };
function SkillItem({ m }: { m: FeedItem }) {
	const owner = usePersonas().owner;
	const lines = (m.diff || "").replace(/\n$/, "").split("\n");
	const adds = lines.filter((l) => l.startsWith("+")).length;
	const dels = lines.filter((l) => l.startsWith("-")).length;
	const what = m.by === owner.id ? <>{m.action === "restored" ? "You restored " : "You deleted "}<NameLink id={m.persona} />’s skill </>
		: m.by === "bots" ? <>Archived <NameLink id={m.persona} />’s unused skill </>
		: <><NameLink id={m.persona} />{" " + (SKILL_VERB[m.action ?? ""] || m.action) + " "}</>;
	return (
		<div className="item">
			<Avatar id={m.by === owner.id ? owner.id : m.persona} />
			<div>
				<div className="head"><span className="name">{what}<span className="mono">{m.name}</span></span><Time at={m.created} /></div>
				<Disclose k={"skilldiff:" + m.id} className="change" summary={<span className="mono"><span className="ok">{"+" + adds}</span> <span className="accent">{"−" + dels}</span></span>}>
					<Diff diff={m.diff} label={"Changes to " + m.name} />
				</Disclose>
				{m.sent_in || m.undo ? (
					<div className="actions">
						{m.undo ? <ReceiptUndo id={m.id} state={m.undo} what="the skill" /> : null}
						{m.sent_in ? <a className="link" href={runHref(m.sent_in)}>{"In " + who(m.persona) + "’s run"}</a> : null}
					</div>
				) : null}
			</div>
		</div>
	);
}

/** Lines bots moved from a persona's memory.md to memory.archive.md: when memory was full, or past their until date. */
function archivedWhat(m: FeedItem): string {
	const parts: string[] = [];
	if (m.moved_full) parts.push(plural(m.moved_full, "older note") + " (memory was full)");
	if (m.moved_expired) parts.push(plural(m.moved_expired, "note") + " past " + (m.moved_expired === 1 ? "its" : "their") + " until date");
	return ": " + (parts.join(" and ") || "notes") + " moved to its memory archive";
}

function MemoryItem({ m }: { m: FeedItem }) {
	const owner = usePersonas().owner;
	if (m.action === "edited" && m.by === owner.id)
		return (
			<div className="item">
				<Avatar id={owner.id} />
				<div>
					<div className="head">
						<span className="name">{"You edited "}<NameLink id={m.persona} />{"’s memory (" + m.before_chars + " to " + m.after_chars + " characters)"}</span>
						<Time at={m.created} />
					</div>
					<Disclose k={"memdiff:" + m.id} className="change" summary={<span>{plural(m.dropped_total ?? m.dropped ?? 0, "line") + " taken out"}</span>}>
						<Diff diff={m.diff} label={"Changes to " + who(m.persona) + "’s memory"} />
					</Disclose>
				</div>
			</div>
		);
	if (m.archived)
		return (
			<div className="item">
				<Avatar id={m.persona} />
				<div>
					<div className="head">
						<span className="name"><NameLink id={m.persona} />{archivedWhat(m)}</span>
						<Time at={m.created} />
					</div>
					<Disclose k={"memdiff:" + m.id} className="change" summary={<span>{plural((m.moved_full ?? 0) + (m.moved_expired ?? 0), "line") + " moved"}</span>}>
						<Diff diff={m.diff} label={"Changes to " + who(m.persona) + "’s memory"} />
					</Disclose>
					{m.sent_in ? <div className="actions"><a className="link" href={runHref(m.sent_in)}>{"In " + who(m.persona) + "’s run"}</a></div> : null}
				</div>
			</div>
		);
	return (
		<div className="item">
			<Avatar id={m.persona} />
			<div>
				<div className="head">
					<span className="name"><NameLink id={m.persona} />{" rewrote its memory (" + m.before_chars + " to " + m.after_chars + " characters)"}</span>
					{m.shrink ? <span className="accent">· shrank a lot</span> : null}
					<Time at={m.created} />
				</div>
				<Disclose k={"memdiff:" + m.id} className="change" summary={<span>{plural(m.dropped_total ?? m.dropped ?? 0, "line") + " dropped"}{m.kept ? <span className="accent">{" · " + m.kept + " worth keeping"}</span> : null}</span>}>
					<Diff diff={m.diff} label={"Changes to " + who(m.persona) + "’s memory"} />
				</Disclose>
				{m.sent_in ? <div className="actions"><a className="link" href={runHref(m.sent_in)}>{"In " + who(m.persona) + "’s run"}</a></div> : null}
			</div>
		</div>
	);
}

/** Undo on a feed row: the button is off while it goes, and a refusal is said over the list. */
async function undo(path: string, button: HTMLButtonElement) {
	button.disabled = true;
	try {
		await api(path, { method: "POST", body: "{}" });
		ui.feedError = "";
	} catch (err) {
		ui.feedError = "Could not undo: " + (err as Error).message;
	}
	soon("feed");
}

/** A note a persona kept without asking, because you keep its notes: the line, and Undo while it is in memory. */
function KeptNoteItem({ m }: { m: FeedItem }) {
	return (
		<div className="item">
			<Avatar id={m.persona} />
			<div>
				<div className="head"><span className="name"><NameLink id={m.persona} /> saved a note to its memory without asking</span><Time at={m.created} /></div>
				<pre className="diff">{m.line}</pre>
				<div className="actions">
					{m.undo === "can" ? <button className="btn" title="Takes exactly this line out of its memory" onClick={(e) => void undo("/api/notes/" + encodeURIComponent(m.id) + "/undo", e.currentTarget)}>Undo</button> : <span className="muted">Taken out</span>}
					{m.sent_in ? <a className="link" href={runHref(m.sent_in)}>{"In " + who(m.persona) + "’s run"}</a> : null}
					<a className="link" href={"#/p/" + encodeURIComponent(m.persona) + "/setup/knowledge"}>Kept because you allowed it</a>
				</div>
			</div>
		</div>
	);
}

/** A tool the owner turned on or off on a persona's Setup page. */
function ToolsItem({ m }: { m: FeedItem }) {
	const owner = usePersonas().owner;
	const tool = String(m.tool);
	const what = tool === "runs_on"
		? <>You moved <NameLink id={m.persona} />’s shell {m.after && m.after[0] === "container" ? "into a container" : m.after && m.after[0] === "workspace" ? "into a workspace of its own" : "back to this Mac"}</>
		: tool.startsWith("app:") ? <>{m.action === "on" ? "You gave the app " : "You took the app "}<span className="mono">{tool.slice(4)}</span>{m.action === "on" ? " to " : " from "}<NameLink id={m.persona} /></>
		: <><span title={tool}>{"You turned " + m.action + " " + (m.label && m.label !== tool ? m.label : toolWords(tool))}</span>{" for "}<NameLink id={m.persona} /></>;
	return (
		<div className="item">
			<Avatar id={owner.id} />
			<div><div className="head"><span className="name">{what}</span><Time at={m.created} /></div></div>
		</div>
	);
}

/** A call a standing grant let run without asking you: what it ran with, and its run. */
function GrantItem({ m }: { m: FeedItem }) {
	return (
		<div className="item">
			<Avatar id={m.persona} />
			<div>
				<div className="head"><span className="name"><NameLink id={m.persona} /> ran <span title={m.server + "/" + m.tool}>{toolWords(String(m.tool), m.server)}</span> without asking</span><Time at={m.created} /></div>
				{m.because ? <div className="note muted">{"Your words in that run: “" + m.because + "”"}</div> : m.grant === "words" ? <div className="note muted">Your own words in that run asked for it</div> : null}
				{m.args ? <Disclose k={"grantargs:" + m.id} className="change" summary={<span>What it ran with</span>}><pre className="diff">{m.args}</pre></Disclose>
					: m.keys && m.keys.length ? <div className="note muted">{"With " + m.keys.join(", ") + "; its run shows the values"}</div> : null}
				<div className="actions">
					{m.undo === "can" ? <button className="btn" title="Takes back exactly this change; a label a message already had is removed too" onClick={(e) => void undo("/api/grants/uses/" + encodeURIComponent(m.use ?? "") + "/undo", e.currentTarget)}>Undo</button> : null}
					{m.undo === "done" ? <span className="muted">Undone</span> : m.undo === "unknown" ? <span className="accent">Undo pressed; it is not known whether it went through</span> : null}
					{m.sent_in ? <a className="link" href={runHref(m.sent_in)}>{"In " + who(m.persona) + "’s run"}</a> : null}
					{m.grant === "words" ? null : <a className="link" href="#/approvals">Allowed by you</a>}
				</div>
			</div>
		</div>
	);
}

function MessageItem({ m }: { m: FeedItem }) {
	const owner = usePersonas().owner;
	const runs: ReactNode[] = [];
	if (m.sent_in) runs.push(<a key="s" className="link" href={runHref(m.sent_in)}>{"Sent in " + who(m.from) + "’s run"}</a>);
	if (m.handled_in) runs.push(<a key="h" className="link" href={runHref(m.handled_in)}>{"Read in " + who(m.to) + "’s run"}</a>);
	// A notice of a persona's own schedule change: Undo while it is as the change left it.
	if (m.receipt && m.receipt_undo) runs.unshift(<ReceiptUndo key="u" id={m.receipt} state={m.receipt_undo} what="the schedule" />);
	return (
		<div className="item">
			<Avatar id={m.from} />
			<div>
				<div className="head">
					<span className="name">{m.from === owner.id ? "You" : <NameLink id={m.from} />}</span>
					<span>to {m.to === owner.id ? "you" : <NameLink id={m.to} />}</span>
					{kindLabel(m) ? <span>{"· " + kindLabel(m)}</span> : null}
					<Time at={m.created} />
				</div>
				{m.to !== owner.id && m.passed_on ? <div className="note muted">You passed it on after the hop limit</div> : m.rerouted_from ? <div className="note">{hopLine(m)}</div> : m.note ? <div className="note">{m.note}</div> : null}
				{m.receipt ? <div>{m.body}</div> : <Clamped id={m.id} text={m.from === "bots" ? plainNotice(m.body) : m.body} lines={3} />}
				<Files m={m} />
				{runs.length ? <div className="actions">{runs}</div> : null}
			</div>
		</div>
	);
}

function Item({ m }: { m: FeedItem }) {
	if (m.kind === "grant") return <GrantItem m={m} />;
	if (m.kind === "tools") return <ToolsItem m={m} />;
	if (m.kind === "skill") return <SkillItem m={m} />;
	if (m.kind === "memory" && m.note) return <KeptNoteItem m={m} />;
	if (m.kind === "memory") return <MemoryItem m={m} />;
	return <MessageItem m={m} />;
}

// The kinds of activity, each a filter of the page: the pane lists them at desktop width.
export const FEED_KINDS = [["all", "All"], ["messages", "Messages"], ["skill", "Skills"], ["memory", "Memory"], ["tools", "Tools"], ["grant", "Allowed"]] as const;
type Kind = (typeof FEED_KINDS)[number][0];
const kindOf = (m: FeedItem): Kind => (m.kind === "skill" || m.kind === "memory" || m.kind === "tools" || m.kind === "grant" ? m.kind : "messages");
const LINE: Record<Kind, string> = {
	all: "Every message in the house, every skill and memory the bots changed, every tool you turned on or off and every call you allowed always, newest first.",
	messages: "Every message in the house, newest first.",
	skill: "Every skill the bots saved, changed or deleted, newest first.",
	memory: "Every time a bot rewrote its memory, kept a note without asking, or had older notes moved to its archive, and every edit you made to one, newest first.",
	tools: "Every tool you turned on or off for a bot, newest first.",
	grant: "Every call a bot made without asking, because you allowed it always or your own words in that run asked for it, newest first.",
};
const EMPTY: Record<Kind, string> = { all: "Nothing yet.", messages: "No messages yet.", skill: "No skill changes yet.", memory: "No memory rewrites yet.", tools: "No tool changes yet.", grant: "Nothing ran on a standing permission yet." };

function feedKind(): Kind {
	const k = route().kind;
	return FEED_KINDS.some(([id]) => id === k) ? (k as Kind) : "all";
}
const kindHref = (id: Kind) => (id === "all" ? "#/feed" : "#/feed/" + id);

// Runs is a section of Activity apart from the kinds: it shows one day at a time, and All leaves runs out, since most runs start
// from a message All already shows (with a link to its run). The pane sets it apart and says so.
export function FeedNav() {
	const feed = useFeed(false).data;
	const runs = useRuns(today()).data;
	const r = route();
	const on = r.view === "run" || r.kind === "runs" ? "runs" : feedKind();
	const count = (id: Kind) => (feed || []).filter((m) => id === "all" || kindOf(m) === id).length;
	return (
		<nav className="nav sections" aria-label="Kinds of activity">
			<Pill />
			{FEED_KINDS.map(([id, label]) => (
				<a key={id} href={kindHref(id)} className={on === id ? "on" : ""} aria-current={on === id ? "page" : undefined}>
					<span>{label}</span>
					{feed && count(id) ? <span className="n">{String(count(id))}</span> : null}
				</a>
			))}
			<div className="nav-apart" role="presentation" />
			<a href="#/feed/runs" className={on === "runs" ? "on" : ""} aria-current={on === "runs" ? "page" : undefined} aria-describedby="runs-apart">
				<span>Runs</span>
				{runs.length ? <span className="n" title="Today">{String(runs.length)}</span> : null}
			</a>
			<div className="nav-note" id="runs-apart">By day, and not in All</div>
		</nav>
	);
}

export function FeedBar() {
	const kind = feedKind();
	const title = kind === "all" ? "Activity" : FEED_KINDS.find(([id]) => id === kind)![1];
	return <div className="bar"><div className="row"><div className="t"><h1>{title}</h1><div className="line"><span>{LINE[kind]}</span></div></div></div></div>;
}

export function FeedMain() {
	useHouse();
	useUi();
	const read = useFeed();
	const feed = read.data;
	const error = ui.feedError || read.error;
	const kind = feedKind();
	const items = (feed || []).filter((m) => kind === "all" || kindOf(m) === kind);
	return (
		<main className="feed-page">
			{error ? <div className="error-line">{"The activity did not load: " + error}</div> : null}
			{items.length ? <div className="list">{items.map((m) => <Item key={m.kind + ":" + m.id} m={m} />)}</div> : feed ? <div className="empty">{EMPTY[kind]}</div> : error ? null : <div className="empty">Loading…</div>}
		</main>
	);
}
