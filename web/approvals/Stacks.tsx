// The cards that wait, as Home and the Approvals page list them: two or more of one bot asking for one call are a stack, a line that opens to its
// cards. Each card is still answered on its own; "Approve all" is there only once the stack is open and its cards have been on screen, and it sends
// each card's own hash. After the owner has approved a call three times, the line under it offers the card's Always allow form, filled in narrowly.
import { useState } from "react";
import { needsApproval, opened, who } from "../lib/index.ts";
import { loadApprovals } from "../data/server.ts";
import { ui, useUi } from "../state/ui.ts";
import { Avatar } from "../shell/Avatar.tsx";
import { render } from "../ui/rerender.ts";
import { answerCard, approvalLine, CardView, type Card } from "./Approvals.tsx";

/** What makes two cards one stack: the same bot and the same call. A card that is no such call, or that must be read by itself, is alone. */
const callKey = (a: Card) => (a.kind === "mcp" && !a.approved && !a.unknown ? [a.persona, a.via || "", a.server, a.tool].join("\n") : null);

/** The cards in their order, those of one call together at the place of the first. */
export function stacksOf(cards: readonly Card[]): Card[][] {
	const out: Card[][] = [];
	const at = new Map<string, Card[]>();
	for (const a of cards) {
		const k = callKey(a);
		const had = k ? at.get(k) : undefined;
		if (had) { had.push(a); continue; }
		const one = [a];
		out.push(one);
		if (k) at.set(k, one);
	}
	return out;
}

/** Under a call the owner has approved three times or more: opens its card on the Always allow form, with only what was the same each time pinned. */
function Offer({ a }: { a: Card }) {
	const b = a.approved_before as { times: number; same: string[] } | undefined;
	if (!b || ui.always[a.id]?.on) return null;
	const open = () => {
		opened.add("card:" + a.id);
		ui.always[a.id] = { on: true, free: Object.keys(a.args || {}).filter((k) => !b.same.includes(k)), never: {}, offered: true };
		render();
	};
	return <p className="allow-offer">{"You approved this call " + b.times + " times. "}<button className="inline-link" onClick={open}>Always allow it…</button></p>;
}

// The card is drawn anew when the offer opened it, so it stands open on its form.
const One = ({ a }: { a: Card }) => <CardView key={a.id + (ui.always[a.id]?.offered ? ":offer" : "")} a={a} />;

function Stack({ cards }: { cards: Card[] }) {
	const a = cards[0];
	const k = "stack:" + callKey(a);
	const [open, setOpen] = useState(() => opened.has(k));
	const [busy, setBusy] = useState(false);
	const toggle = () => { if (open) opened.delete(k); else opened.add(k); setOpen(!open); };
	const id = "stack-" + a.id;
	// The cards as they are drawn now: one that arrives while these are sent is not among them. A refused one says why on itself and stays.
	const all = async () => {
		if (busy) return;
		setBusy(true);
		try {
			for (const c of cards) {
				if (ui.answering[c.id]) continue;
				ui.answering[c.id] = true;
				delete ui.cardError[c.id];
				render();
				await answerCard(c, { decision: "once", hash: c.hash }, "Could not answer " + who(c.persona) + "’s call: ");
			}
			await loadApprovals();
		} finally {
			for (const c of cards) delete ui.answering[c.id];
			setBusy(false);
			render();
		}
	};
	return (
		<section className={"stack" + (open ? " open" : "")} aria-label={who(a.persona) + ": " + approvalLine(a) + ", " + cards.length + " waiting"}>
			<div className="stack-head">
				<Avatar id={a.persona} />
				<span className="card-what"><span>{who(a.persona) + ": " + approvalLine(a)}</span><span className="card-hint">{cards.length + " waiting, each with its own arguments"}</span></span>
				<button className="btn sm" aria-expanded={open} aria-controls={id} onClick={toggle}>{open ? "Fold" : "Show all " + cards.length}</button>
			</div>
			{open ? (
				<div id={id}>
					{cards.map((c) => <One key={c.id} a={c} />)}
					<div className="actions"><button className="btn" disabled={busy} onClick={() => void all()}>{busy ? "Approving…" : "Approve all " + cards.length}</button></div>
				</div>
			) : null}
		</section>
	);
}

export function CardStacks({ cards }: { cards: readonly Card[] }) {
	useUi();
	return (
		<>
			{stacksOf(cards).map((s) => (
				<div key={callKey(s[0]) ?? s[0].id} className="stack-slot">
					{s.length > 1 ? <Stack cards={s} /> : <One a={s[0]} />}
					{needsApproval(s[0]) ? <Offer a={s[0]} /> : null}
				</div>
			))}
		</>
	);
}
