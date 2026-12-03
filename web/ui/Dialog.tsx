// The dialog over the page (web/lib/dialog.ts holds its state): its question, its sentences, what happens next, a refusal, and its buttons.
import { cancelDialog, closeDialog, confirmDialog, currentDialog, linkOpened } from "../lib/dialog.ts";
import { useUi } from "../state/ui.ts";

export function Dialog() {
	useUi();
	const d = currentDialog();
	if (!d) return null;
	const main = d.link ? (
		<a id="dlg-go" className={"btn " + (d.opened ? "" : "primary")} href={d.link.href} target="_blank" rel="noopener noreferrer" onClick={linkOpened}>{d.opened ? "Open it again" : d.link.label}</a>
	) : (
		<button id="dlg-go" className={"btn " + (d.danger ? "danger" : "primary")} disabled={d.busy} onClick={() => void confirmDialog()}>{d.busy ? d.confirm + "…" : d.confirm}</button>
	);
	return (
		<div className="dlg-scrim" onClick={(e) => { if (e.target === e.currentTarget) closeDialog(); }}>
			<div className="dlg" role={d.link ? "dialog" : "alertdialog"} aria-modal="true" aria-labelledby="dlg-title">
				<h2 id="dlg-title">{d.title}</h2>
				{d.body.filter(Boolean).map((p, i) => <p key={i} className="muted">{String(p)}</p>)}
				{d.opened && d.after ? <p className="dlg-wait" role="status">{d.after}</p> : null}
				{d.err ? <div className="error-line" role="alert">{d.err}</div> : null}
				<div className="actions">
					{d.cancel ? <button id="dlg-cancel" className="btn" disabled={d.busy} onClick={cancelDialog}>{d.cancel}</button> : null}
					{main}
				</div>
			</div>
		</div>
	);
}
