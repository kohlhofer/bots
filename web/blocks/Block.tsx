// A display block (docs/blocks.md) drawn from the house's components: what a persona's bots_show put in a message's `block` header, already
// checked by the server. Display only: nothing here can be pressed, and every string is text.
import type { CSSProperties, ReactNode } from "react";
import type { Bar, BarChart, Block as BlockData, Callout, Card, CardChild, EntityList, Row, Stat, Steps, Table, Tag, Tone } from "../../src/block.ts";
import { hue } from "../lib/index.ts";
import { Markdown } from "../ui/Markdown.tsx";
import "./blocks.css";

const toneClass = (t?: Tone) => (t && t !== "neutral" ? " t-" + t : "");

export function Block({ block, persona }: { block: BlockData; persona: string }) {
	return (
		<div className="bk" style={{ "--h": String(hue(persona)) } as CSSProperties}>
			{block.words ? <Markdown text={block.words} className="bk-words" /> : null}
			<CardView card={block.root} />
		</div>
	);
}

function CardView({ card }: { card: Card }) {
	return (
		<section className="bk-card" aria-label={card.title}>
			<h3 className="bk-title">{card.title}</h3>
			{groups(card.children).map((g, i) => (Array.isArray(g) ? <RowView key={i} row={{ c: "Row", children: g }} /> : <Child key={i} node={g} />))}
		</section>
	);
}

/** Stats and Tags next to each other in a Card share one row, as a Row would put them. */
function groups(children: CardChild[]): (CardChild | (Stat | Tag)[])[] {
	const out: (CardChild | (Stat | Tag)[])[] = [];
	for (const c of children) {
		const last = out[out.length - 1];
		if (c.c === "Stat" || c.c === "Tag") {
			if (Array.isArray(last) && last[0].c === c.c) last.push(c);
			else out.push([c]);
		} else out.push(c);
	}
	return out;
}

function Child({ node }: { node: CardChild }): ReactNode {
	switch (node.c) {
		case "Row": return <RowView row={node} />;
		case "Stat": return <div className="bk-stats"><StatView s={node} /></div>;
		case "Tag": return <div className="bk-tags"><TagView t={node} /></div>;
		case "Callout": return <CalloutView c={node} />;
		case "Steps": return <StepsView s={node} />;
		case "EntityList": return <ListView l={node} />;
		case "Table": return <TableView t={node} />;
		case "BarChart": return <ChartView b={node} />;
	}
}

function RowView({ row }: { row: Row }) {
	const stats = row.children.filter((c): c is Stat => c.c === "Stat");
	const tags = row.children.filter((c): c is Tag => c.c === "Tag");
	return (
		<>
			{stats.length ? <div className="bk-stats">{stats.map((s, i) => <StatView key={i} s={s} />)}</div> : null}
			{tags.length ? <div className="bk-tags">{tags.map((t, i) => <TagView key={i} t={t} />)}</div> : null}
		</>
	);
}

function StatView({ s }: { s: Stat }) {
	return (
		<div className={"bk-stat" + toneClass(s.tone)}>
			<div className="bk-stat-label">{s.label}</div>
			<div className="bk-stat-value">{s.value}</div>
			{s.change ? <div className="bk-stat-change">{s.change}</div> : null}
		</div>
	);
}

const TagView = ({ t }: { t: Tag }) => <span className={"bk-tag" + toneClass(t.tone)}>{t.text}</span>;

const CALLOUT_WORD: Record<Tone, string> = { neutral: "Note", good: "Good", warn: "Heads up", bad: "Problem" };
function CalloutView({ c }: { c: Callout }) {
	return (
		<div className={"bk-callout" + toneClass(c.tone)} role="note" aria-label={CALLOUT_WORD[c.tone]}>
			<span className="bk-callout-mark" aria-hidden="true" />
			<div>
				<div className="bk-callout-title">{c.title}</div>
				{c.text ? <div className="bk-callout-text">{c.text}</div> : null}
			</div>
		</div>
	);
}

const STATE_WORD = { done: "done", now: "in progress", todo: "to do" } as const;
function StepsView({ s }: { s: Steps }) {
	return (
		<ol className="bk-steps">
			{s.items.map((st, i) => (
				<li key={i} className={"bk-step s-" + (st.state ?? "todo")}>
					<span className="bk-step-dot" aria-hidden="true">{st.state === "done" ? "✓" : i + 1}</span>
					<div className="bk-step-body">
						<div className="bk-step-title">{st.title}{st.state ? <span className="sr-only">{", " + STATE_WORD[st.state]}</span> : null}</div>
						{st.detail ? <div className="bk-step-detail">{st.detail}</div> : null}
					</div>
				</li>
			))}
		</ol>
	);
}

function ListView({ l }: { l: EntityList }) {
	return (
		<ul className="bk-list">
			{l.items.map((it, i) => (
				<li key={i}><span className="bk-list-title">{it.title}</span>{it.meta ? <span className="bk-list-meta">{it.meta}</span> : null}</li>
			))}
		</ul>
	);
}

/** A cell that is a number, with a currency, a percent or a short unit: 214, 1.2 GB, €40, -3%, 12 min. */
const NUMBER = /^[-+]?[€$£]?\s?\d[\d.,\s]*\s?(%|[a-zA-Z]{1,3})?$/;

function TableView({ t }: { t: Table }) {
	// A column whose every cell is a number reads right-aligned.
	const numeric = t.columns.map((_, j) => t.rows.some((r) => r[j] !== "") && t.rows.every((r) => r[j] === "" || NUMBER.test(r[j])));
	return (
		<div className="bk-table-wrap">
			<table className="bk-table">
				<thead><tr>{t.columns.map((c, j) => <th key={j} className={numeric[j] ? "num" : undefined}>{c}</th>)}</tr></thead>
				<tbody>{t.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={numeric[j] ? "num" : undefined}>{c}</td>)}</tr>)}</tbody>
			</table>
		</div>
	);
}

function ChartView({ b }: { b: BarChart }) {
	const max = Math.max(...b.bars.map((x: Bar) => Math.abs(x.value)), 0) || 1;
	const fmt = (v: number) => v.toLocaleString() + (b.unit ? " " + b.unit : "");
	return (
		<figure className="bk-chart">
			<figcaption className="bk-chart-title">{b.title}</figcaption>
			<div className="bk-bars" role="list">
				{b.bars.map((x, i) => (
					<div className="bk-bar" role="listitem" key={i} aria-label={x.label + ": " + fmt(x.value)}>
						<span className="bk-bar-label" aria-hidden="true">{x.label}</span>
						<span className="bk-bar-track" aria-hidden="true"><span className="bk-bar-fill" style={{ width: Math.max(2, (Math.abs(x.value) / max) * 100) + "%" }} /></span>
						<span className="bk-bar-value" aria-hidden="true">{fmt(x.value)}</span>
					</div>
				))}
			</div>
		</figure>
	);
}
