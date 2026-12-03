// Two buttons more than one page draws: Pass it on (a message the hop limit turned around) and Stop (a run going now).
import { soon } from "../data/server.ts";
import { rerender as render } from "../lib/late.ts";
import { canPass, passing, passOn } from "../lib/messages.ts";
import { api } from "../lib/net.ts";
import { who } from "../lib/people.ts";
import type { Message, Run } from "../lib/types.ts";

export function PassButton({ m }: { m: Message }) {
	if (!canPass(m)) return null;
	const busy = passing.has(m.id);
	return <button className="link" disabled={busy} onClick={() => void passOn(m)}>{busy ? "Passing on…" : "Pass it on to " + who(m.rerouted_from!)}</button>;
}

/** Run ids the owner stopped: a draw before the run ends must not offer Stop again. */
export const stopping = new Set<string>();
export function StopButton({ r }: { r: Run }) {
	if (r.build) return null;
	if (stopping.has(r.id)) return <span className="muted">Stopping…</span>;
	return (
		<button className="link" onClick={async () => {
			stopping.add(r.id);
			render();
			try { await api("/api/runs/" + encodeURIComponent(r.id) + "/stop", { method: "POST" }); } catch (err) { stopping.delete(r.id); alert((err as Error).message); render(); }
			soon("status", "personas", "runs");
		}}>Stop</button>
	);
}
