// The About you tab of Settings: the profile every persona sees. The owner edits the file here; a persona only adds a line through a card.
import { useState } from "react";
import { api, draft } from "../lib/index.ts";
import { put, QK } from "../data/cache.ts";
import { useAbout } from "../data/queries.ts";
import { ui } from "../state/ui.ts";
import { render } from "../ui/rerender.ts";

/** The tab's line under the title. */
export const ABOUT_LINE = "Durable facts about you that every persona should know: who you are, how you work, what you prefer. Personas can only add a line through your approval";

type About = { text: string; max: number; hash: string };

export function AboutSection() {
	// Read when the tab opens, unless a draft is in progress: it keeps the version it started from, so a save over a newer file is refused.
	const read = useAbout(draft.about === undefined);
	const c = read.data && typeof (read.data as About).text === "string" ? (read.data as About) : null;
	const [text, setText] = useState(draft.about !== undefined ? draft.about : c ? c.text : "");
	const [busy, setBusy] = useState(false);
	// The file loads after the tab opens: until the owner types, the field follows it.
	const shown = draft.about !== undefined ? text : c ? c.text : "";
	const n = [...shown].length;
	// Disabled until the file has loaded: saving the empty field over it would erase every approved line.
	const save = async () => {
		setBusy(true);
		try {
			const d = (await api("/api/about", { method: "PUT", body: JSON.stringify({ text: shown, hash: c!.hash }) })) as About;
			put(QK.about, d);
			delete draft.about;
			ui.aboutError = "";
		} catch (err) {
			ui.aboutError = (err as Error).message;
		}
		setBusy(false);
		render();
	};
	return (
		<>
			{ui.aboutError || read.error ? <div className="error-line">{ui.aboutError || read.error}</div> : null}
			<textarea rows={18} data-key="about" className="about-text" aria-label="About you" spellCheck value={shown} onChange={(e) => { draft.about = e.target.value; setText(e.target.value); }} />
			<div className="actions" style={{ marginTop: 10 }}>
				<button className="btn primary" disabled={!c || busy} onClick={() => void save()}>Save</button>
				<span className="muted" style={{ fontSize: 13, color: c && n > c.max ? "var(--accent)" : undefined }}>{c ? n + " of " + c.max + " characters" : ""}</span>
			</div>
		</>
	);
}
