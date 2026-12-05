// The runs of a day, and one run's page: what started it, what it cost, its transcript turn by turn.
import type { ReactNode } from "react";
import { render } from "../ui/rerender.ts";
import { clock, dur, firstLine, plural, route, runLink, runOwner, runStatus, runWho, today, TRIGGER, who, type RunFull, type TxMessage } from "../lib/index.ts";
import { useDecisions, useHouse, useRuns, useTranscript } from "../data/queries.ts";
import { live as liveLines, ui, useLive, useUi } from "../state/ui.ts";
import { Avatar } from "../shell/Avatar.tsx";
import { StopButton } from "../ui/Actions.tsx";
import { Disclose } from "../ui/Disclose.tsx";
import { CompactionItem, Divider } from "../ui/Divider.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { Time } from "../ui/Time.tsx";
import { LiveTools, Steps, type ToolPart } from "./Steps.tsx";

/** The day the Runs page shows (ui.runsDate, empty for today) and its runs. */
function useShownRuns() {
	useUi();
	return useRuns(ui.runsDate || today()).data;
}

export function RunsBar() {
	const runs = useShownRuns();
	return (
		<div className="bar">
			<div className="row">
				<div className="t"><h1>Runs</h1><div className="line"><span>{plural(runs.length, "run") + " on this day. Runs are not part of All, since most start from a message All already shows."}</span></div></div>
				<div className="acts">
					<div className="datebar">
						<input type="date" aria-label="Day" value={ui.runsDate || today()} max={today()} onChange={(e) => {
							const v = e.currentTarget.value;
							ui.runsDate = v === today() ? "" : v;
							render();
						}} />
					</div>
				</div>
			</div>
		</div>
	);
}

export function RunsMain() {
	useHouse(); // the names
	const runs = useShownRuns();
	if (!runs.length) return <main><div className="empty">No runs on this day.</div></main>;
	return (
		<main>
			<div className="list">
				{runs.map((r) => (
					<a key={r.id} className="item" href={runLink(r.id, r.started)}>
						<Avatar id={runOwner(r)} busy={r.status === "running"} />
						<div>
							<div className="head">
								<span className="name">{runWho(r)}</span>
								<span className={runStatus(r).cls}>{runStatus(r).text}</span>
								<span>{clock(new Date(r.started))}</span>
								{r.duration_ms != null ? <span>{dur(r.duration_ms)}</span> : null}
								{r.worker ? null : <span>{"for " + r.triggers.map((t) => TRIGGER[t] || t).join(", ")}</span>}
							</div>
							{r.worker ? <div className="muted clamp c1">{firstLine(r.worker.brief)}</div> : null}
							{r.error && r.status !== "stopped" ? <div className="accent clamp c2">{r.error}</div> : r.summary && !r.worker ? <div className="clamp c2">{r.summary}</div> : null}
						</div>
					</a>
				))}
			</div>
		</main>
	);
}

const kb = (bytes?: number) => Math.max(1, Math.round((bytes || 0) / 1024)) + " KB";

function TxTurn({ m, i, r }: { m: TxMessage; i: number; r: RunFull }) {
	const runId = r.id;
	if (m.type === "user") return <div className="turn"><Disclose k={"prompt:" + runId + ":" + i} summary="What bots sent"><pre>{m.text || ""}</pre></Disclose></div>;
	if (m.type === "assistant") {
		const out: ReactNode[] = [];
		let tools: ToolPart[] = [];
		const flush = () => { if (tools.length) out.push(<Steps key={"s" + out.length} parts={tools} keyBase={"tx:" + runId + ":" + i + ":" + out.length} />); tools = []; };
		(m.content || []).forEach((c, j) => {
			if (c.type === "tool") { tools.push(c); return; }
			flush();
			if (c.type === "text") out.push(<Markdown key={"t" + j} text={c.text || ""} className="said" />);
			else if (c.type === "reasoning") out.push(<Disclose key={"r" + j} k={"think:" + runId + ":" + i + ":" + j} className="think" summary="Thinking"><div>{c.text}</div></Disclose>);
			else out.push(<div key={"o" + j} className="faint mono">{c.type}</div>);
		});
		flush();
		return <div className="turn">{out}</div>;
	}
	if (m.type === "idle") return <div className="turn muted">{"Ended: " + runStatus({ status: m.outcome || "", context_stopped: r.context_stopped }).text}</div>;
	if (m.type === "marker" && m.kind === "clear") return <Divider>{plural(m.results || 0, "older tool result") + " (" + kb(m.bytes) + ") left the model’s context"}</Divider>;
	if (m.type === "marker") return m.kind === "compaction" ? <CompactionItem c={{ entry: runId + ":" + i, at: m.at ? new Date(m.at).toISOString() : null, reason: m.reason, summary: m.summary }} /> : <Divider>Context reset</Divider>;
	return null;
}

/** What was decided in a run about running without a card (src/decisions.ts), in plain words, oldest first; nothing when nothing was. */
function Decisions({ id, date }: { id: string; date: string }) {
	const { data } = useDecisions(id, date);
	if (!data.length) return null;
	return (
		<>
			<h2>Decisions</h2>
			<ul className="decisions">
				{data.map((d, i) => (
					<li key={i} className={"decision-" + d.kind}>
						<span className="when">{clock(new Date(d.at))}</span>
						<span>{d.text}</span>
					</li>
				))}
			</ul>
		</>
	);
}

/** A run's transcript and record: a run link may carry its date (#/runs/<id>/<date>); without one the run is looked up in Activity, under Runs's day. */
function useRun(id: string) {
	useHouse(); // the names
	const date = route().date || ui.runsDate || today();
	const t = useTranscript(id, date);
	const day = useShownRuns();
	const todays = useRuns().data;
	const tx = t.data && (!t.data.run || t.data.run.id === id) ? t.data : t.error ? { error: t.error } : null;
	const r: RunFull | undefined = (tx && tx.run) || day.find((x) => x.id === id) || todays.find((x) => x.id === id);
	return { tx, r };
}

export function RunBar({ id }: { id: string }) {
	const { r } = useRun(id);
	if (!r) return <div className="bar plain"><div className="row"><div className="t"><h1>Run</h1></div></div></div>;
	const owner = runOwner(r);
	const st = runStatus(r);
	return (
		<div className="bar">
			<div className="row">
				<span className="bar-who"><Avatar id={owner} busy={r.status === "running"} /></span>
				<div className="t"><h1>{runWho(r) + "’s run"}</h1><div className="line"><span className={st.cls}>{st.text}</span></div></div>
				<div className="acts">
					{r.status === "running" ? <StopButton r={r} /> : null}
					<a className="link" href="#/feed/runs">All runs</a>
					<a className="link" href={"#/p/" + encodeURIComponent(owner)}>{"Chat with " + who(owner)}</a>
				</div>
			</div>
		</div>
	);
}

export function RunMain({ id }: { id: string }) {
	const { tx, r } = useRun(id);
	useLive();
	if (!r) return <main><p className="sub">{tx && tx.error ? tx.error : "Loading…"}</p></main>;
	const msgs = (tx && tx.messages) || [];
	const w = r.worker;
	const owner = runOwner(r);
	const live = r.status === "running" && liveLines[r.persona] && liveLines[r.persona].run === r.id ? liveLines[r.persona] : { text: "", tools: [] };
	return (
		<main>
			<div className="facts-line">
				<span>started <b><Time at={r.started} /></b></span>
				{r.duration_ms != null ? <span>took <b>{dur(r.duration_ms)}</b></span> : null}
				{w ? <span>started by <a href={runLink(w.parent_run, r.started)}>{who(w.parent) + "’s run"}</a></span> : <span>for <b>{r.triggers.map((t) => TRIGGER[t] || t).join(", ")}</b></span>}
				{r.consumed.length ? <span>{plural(r.consumed.length, "message")}</span> : null}
				{r.tokens ? <span>{(r.tokens.input || 0).toLocaleString() + " in · " + (r.tokens.output || 0).toLocaleString() + " out tokens"}</span> : null}
			</div>
			{r.error && r.status !== "stopped" ? <div className="error-line">{r.error}</div> : null}
			{r.summary && !w ? <p>{r.summary}</p> : null}
			{r.context_stopped && r.status === "succeeded" ? <div className="error-line">This run's tools were stopped: its context was nearly full, so it may not have finished.</div> : null}
			{r.cleared ? <div className="muted">{"To make room, " + who(owner) + " stopped seeing " + plural(r.cleared.results, "older tool result") + " (" + kb(r.cleared.bytes) + "); the transcript below still has them."}</div> : null}
			{(r.cut_results || []).map((c, i) => <div key={i} className="error-line">{c.tool + "’s result was cut: the model saw " + c.kept.toLocaleString() + " of " + c.total.toLocaleString() + " bytes (" + (c.why === "context" ? "the run's context was nearly full" : "the size cap") + ")."}</div>)}
			{w ? <><h2>Brief</h2><Markdown text={w.brief} /></> : null}
			<Decisions id={r.id} date={route().date || (r.started || "").slice(0, 10) || today()} />
			<h2>Transcript</h2>
			{tx && tx.error ? <div className="error-line">{"The transcript did not load: " + tx.error}</div> : null}
			{tx && tx.opencode ? <p className="muted">This run used opencode; its transcript was not kept.</p> : null}
			{tx && tx.pruned ? (
				<>
					<p className="muted">{"This run's session ended more than " + tx.pruned.days + " days ago, so its full transcript was removed. " + (tx.pruned.text ? "What recall keeps of it:" : "Nothing of it was kept.")}</p>
					{tx.pruned.text ? <div className="md"><pre>{tx.pruned.text}</pre></div> : null}
				</>
			) : null}
			<div className="tx">
				{msgs.map((m, i) => <TxTurn key={i} m={m} i={i} r={r} />)}
				{r.status === "running" ? (
					<div className="turn">
						<div className="muted"><span className="dots">working</span></div>
						<LiveTools tools={live.tools} />
						<div className="live-text" id="live-text">{live.text}</div>
					</div>
				) : null}
				{!msgs.length && !(tx && (tx.error || tx.opencode || tx.pruned)) && r.status !== "running" ? <div className="empty">{tx ? "Nothing in the transcript." : "Loading…"}</div> : null}
			</div>
			<div className="ids">
				<div>{"run " + r.id}</div>
				{r.started ? <div>{"day " + r.started.slice(0, 10)}</div> : null}
				{r.consumed.length ? <div>{"messages " + r.consumed.join(", ")}</div> : null}
				{w ? <div>{"worker " + w.id + " · parent run " + w.parent_run}</div> : null}
			</div>
		</main>
	);
}
