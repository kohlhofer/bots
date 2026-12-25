// The Approvals page: every card that waits on the owner, those of one bot and one call in a stack (Stacks.tsx), and the standing grants.
import { useHouse } from "../data/queries.ts";
import { ui, useUi } from "../state/ui.ts";
import { Grants, type Card } from "./Approvals.tsx";
import { CardStacks } from "./Stacks.tsx";

export function ApprovalsBar() {
	const h = useHouse();
	return (
		<div className="bar">
			<div className="row">
				<div className="t">
					<h1>Approvals</h1>
					<div className="line"><span>{h.approvals.length ? "Your bots propose changes and ask to run tools that act on real systems; nothing happens until you approve." : "Nothing waits on you."}</span></div>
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
			{ui.note ? <p className="muted" style={{ fontSize: 14 }}>{ui.note}</p> : null}
			<CardStacks cards={h.approvals as Card[]} />
			<Grants />
		</main>
	);
}
