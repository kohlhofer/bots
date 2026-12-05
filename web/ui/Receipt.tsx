// Undo on the receipt of a persona's own change to a skill or schedule (src/receipts.ts), as its chat line and its Activity item draw it.
import { useState } from "react";
import { soon } from "../data/server.ts";
import { api } from "../lib/net.ts";

/**
 * `state` is the server's: `can` while the change is as it left it, `done`, or `changed` when it changed again since; null: no Undo. `link`
 * draws it as a link, for the one-line receipt in a chat.
 */
export function ReceiptUndo({ id, state, what, link }: { id: string; state?: string | null; what: string; link?: boolean }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	if (state === "done") return <span className="muted">Undone</span>;
	if (state === "changed") return <span className="muted">Changed again since</span>;
	if (state !== "can") return null;
	return (
		<>
			<button className={link ? "link" : "btn"} disabled={busy} title={"Puts back " + what + " as it was before this change"} onClick={async () => {
				setBusy(true);
				setError("");
				try {
					await api("/api/receipts/" + encodeURIComponent(id) + "/undo", { method: "POST", body: "{}" });
				} catch (err) {
					setError("Could not undo: " + (err as Error).message);
				}
				setBusy(false);
				soon("messages", "feed", "skills", "personas");
			}}>{busy ? "Undoing…" : "Undo"}</button>
			{error ? <span className="accent">{error}</span> : null}
		</>
	);
}
