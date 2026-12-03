// The Review tab of Settings: the cast's scorecards and how each persona's week went, each part a card of its own.
import { useState, type ReactNode } from "react";
import { api, fullDate, loadCast, plural, runLink, shortDay, who } from "../lib/index.ts";
import { useCast, useReview } from "../data/queries.ts";
import { ui, useUi } from "../state/ui.ts";
import { Disclose } from "../ui/Disclose.tsx";
import { render } from "../ui/rerender.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
/** What the server says (src/cast.ts, src/outcome.ts): the page reads it as it comes, and its tests hold it to its shapes. */
type Json = any;

/** The tab's line under the title. */
export const REVIEW_LINE = "How each persona's week went, and who in the cast needs a look";
const WEEKS_NOTE = "Written when each persona's weekly review starts. Bad runs failed or timed out; runs the host or the model broke are left out. Worse needs 5 runs in both weeks, 15 points more and 2 more runs.";

/** A card's heading, with a word at its right. */
const Head = ({ title, aside }: { title: string; aside?: string }) => <div className="set-card-h"><h2>{title}</h2>{aside ? <span className="sub">{aside}</span> : null}</div>;
const Card = ({ label, children }: { label: string; children: ReactNode }) => <section className="set-card" aria-label={label}>{children}</section>;
const Persona = ({ id }: { id: string }) => <a href={"#/p/" + encodeURIComponent(id)}>{who(id)}</a>;

/** Why a persona is flagged, one line each. */
function castLines(r: Json): string[] {
	const e = r.evidence;
	const out: string[] = [];
	if (r.flags.idle) out.push("Idle: no run in 28 days other than its own schedule" + (e.cron_runs ? " (" + plural(e.cron_runs, "schedule run") + ")" : "") + ".");
	if (r.flags.failing) out.push("Failing: " + e.bad_or_wrong + " of " + e.runs + " runs this week and " + e.prev_bad_or_wrong + " of " + e.prev_runs + " the week before went wrong or were Not right.");
	for (const o of e.overlap) out.push("Alike: " + who(o.persona) + ", " + Math.round(o.jaccard * 100) + "% of its terms" + (o.dup_skills.length ? "; skills that match: " + o.dup_skills.join(", ") : "") + ".");
	for (const why of r.flags.overloaded || []) out.push("Overloaded: " + why + ".");
	return out;
}

/**
 * The cast: who looks idle, failing, alike or overloaded, from the last 28 days. A button asks the admin, in one message from bots, to look
 * at that persona; nothing changes by itself.
 */
function Cast() {
	const [busy, setBusy] = useState<Set<string>>(() => new Set());
	useUi();
	const cast = useCast();
	const rows = cast.data as Json[] | null;
	// An Ask Admin that failed is said after the cast reloads; a failed read of the cast is said in its place.
	const castError = ui.castError || cast.error;
	const flagged = (rows || []).filter((r) => r.flagged);
	const ask = async (id: string) => {
		if (busy.has(id)) return;
		setBusy((b) => new Set(b).add(id));
		let err = "";
		try { await api("/api/cast/ask", { method: "POST", body: JSON.stringify({ persona: id }) }); } catch (e) { err = (e as Error).message; }
		setBusy((b) => { const n = new Set(b); n.delete(id); return n; });
		await loadCast();
		ui.castError = err;
		render();
	};
	return (
		<Card label="Cast">
			<Head title="Cast" aside={rows ? flagged.length + " flagged" : ""} />
			<p className="muted">Worked out from the last 28 days each time this page opens; nothing is saved. It says where to look, and proves nothing.</p>
			{castError ? <div className="error-line" role="alert">{castError}</div> : null}
			{!rows ? (castError ? null : <p className="muted">Loading.</p>)
				: !flagged.length ? <p className="muted">{rows.length ? "Nothing flagged for " + plural(rows.length, "persona") + "." : "No personas."}</p>
				: (
					<div className="rev-wrap">
						<table className="rev cast">
							<thead><tr><th scope="col">Persona</th><th scope="col">Why</th></tr></thead>
							<tbody>
								{flagged.map((r) => (
									<tr key={r.persona}>
										<td><Persona id={r.persona} /><span className="sub">{Object.keys(r.flags).join(", ")}</span></td>
										<td>
											{castLines(r).map((t, i) => <div key={i}>{t}</div>)}
											<div className="ask"><button className="btn" disabled={r.asked || busy.has(r.persona)} onClick={() => void ask(r.persona)}>{r.asked ? "Admin asked this week" : "Ask Admin to look"}</button></div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
		</Card>
	);
}

const COLUMNS = ["Persona", "Verdict", "Runs", "Bad", "Not right", "Good", "Changes"];

/** One persona's line of a week: its numbers, then what keeps happening and what is on watch, then the skills its runs read. */
function WeekRows({ l }: { l: Json }) {
	const notes: ReactNode[] = [
		...(l.repeats || []).map((r: Json, i: number) => <div key={"r" + i}>{"Keeps happening: " + plural(r.count, "run") + " over " + plural(r.weeks, "week") + " ended with "}<code>{"“" + r.signature + "”"}</code>.</div>),
		...(l.probation || []).filter((p: Json) => p.watch).map((p: Json, i: number) => <div key={"p" + i}>{"On watch: " + p.name + " (updated " + shortDay(p.updated) + "): " + p.bad_or_wrong + " of " + p.n + " runs that read it went wrong or were Not right, against " + p.other_bad_or_wrong + " of " + p.other_n + " other runs. That compares with this persona’s other runs; it is not proof."}</div>),
	];
	return (
		<>
			<tr>
				<td><Persona id={l.persona} />{l.review ? <a className="sub" href={runLink(l.review.run, l.review.date)}>its review</a> : null}</td>
				<td><span className={l.verdict === "worse" ? "worse" : ""}>{l.verdict === "too few runs to say" ? "too few runs" : l.verdict}</span>{!l.held ? <span className="sub">quiet week</span> : null}</td>
				<td>{l.runs}</td><td>{l.bad}</td><td>{l.wrong}</td><td>{l.good}</td>
				<td>{l.changes.length ? <a href="#/feed">{l.changes.length}</a> : "0"}</td>
			</tr>
			{notes.length ? <tr className="rev-note"><td colSpan={7}>{notes}</td></tr> : null}
			{l.skills.length ? (
				<tr>
					<td colSpan={7} style={{ textAlign: "left", padding: 0, borderTop: 0 }}>
						<Disclose k={"review:" + l.id} className="rev-skills" summary={plural(l.skills.length, "skill") + " read by its runs"}>
							{l.skills.map((sk: Json) => <div key={sk.name}>{sk.name + ": " + plural(sk.runs, "run") + ", " + sk.bad_or_wrong + " bad or Not right"}</div>)}
						</Disclose>
					</td>
				</tr>
			) : null}
		</>
	);
}

function Week({ w, first }: { w: Json; first: boolean }) {
	return (
		<Card label="Week">
			<Head title={"Week of " + fullDate(w.at)} aside={plural(w.lines.length, "persona")} />
			{first ? <p className="muted">{WEEKS_NOTE}</p> : null}
			<div className="rev-wrap">
				<table className="rev">
					<thead><tr>{COLUMNS.map((t) => <th key={t} scope="col">{t}</th>)}</tr></thead>
					<tbody>{w.lines.map((l: Json) => <WeekRows key={l.id} l={l} />)}</tbody>
				</table>
			</div>
		</Card>
	);
}

/** The tab's cards: the cast, then a card per week (or the one card that says why there is none). */
export function ReviewCards() {
	const review = useReview();
	const weeks = review.data as Json[] | null;
	const reviewError = review.error;
	const err = reviewError ? <div className="error-line">{reviewError}</div> : null;
	if (!weeks || !weeks.length)
		return (
			<>
				<Cast />
				<Card label="Week">
					<Head title="Weeks" />
					<p className="muted">{WEEKS_NOTE}</p>
					{err}
					{!weeks ? (reviewError ? null : <p className="muted">Loading.</p>) : <p className="muted">Nothing yet: a line is written for each persona when its weekly review starts.</p>}
				</Card>
			</>
		);
	return (
		<>
			<Cast />
			{reviewError ? <Card label="Week">{err}</Card> : null}
			{weeks.map((w, i) => <Week key={w.at} w={w} first={i === 0} />)}
		</>
	);
}
