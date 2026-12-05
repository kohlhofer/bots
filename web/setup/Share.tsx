// Sharing a persona (docs/personas.md, Sharing a bot): the Export card on its Setup page, which downloads a zip, and the Import form
// on the Bots page, which sends a zip or a public GitHub address and leaves a card on Approvals. Neither writes a persona.
import { useState } from "react";
import { api, plural, soon, who } from "../lib/index.ts";
import { Card } from "../ui/Card.tsx";
import { Disclose } from "../ui/Disclose.tsx";

type Exported = { file: string; zip: string; files: string[]; left_out: string[]; scrubbed: number; warnings: string[] };
type Imported = { id: string; target: string; skills: string[]; notes: string[]; warnings: string[] };

/** Hands the browser a file to save, from base64. */
function save(name: string, b64: string) {
	const bin = atob(b64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A file's bytes as base64. */
async function base64(f: File): Promise<string> {
	const bytes = new Uint8Array(await f.arrayBuffer());
	let bin = "";
	for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}

/** The Export card: a zip of its instructions and skills, and what stayed in this house. */
export function ExportCard({ id }: { id: string }) {
	const [st, setSt] = useState<{ busy: boolean; done?: Exported; err?: string }>({ busy: false });
	const go = async () => {
		setSt({ busy: true });
		try {
			const r = (await api("/api/personas/" + encodeURIComponent(id) + "/export")) as Exported;
			save(r.file, r.zip);
			setSt({ busy: false, done: r });
		} catch (e) {
			setSt({ busy: false, err: (e as Error).message });
		}
	};
	const d = st.done;
	return (
		<Card title="Share">
			<p className="muted share-lede">{"Download a copy of " + who(id) + " that someone else can import into their bots: its instructions and skills. Its memory, schedule, scripts, and the folders and secrets of this computer stay here."}</p>
			<div className="actions"><button className="btn" disabled={st.busy} onClick={() => void go()}>{st.busy ? "Exporting…" : "Export " + who(id)}</button></div>
			{d ? (
				<div className="share-done" role="status">
					<p className="sub">{"Downloaded " + d.file + ": persona.md" + (d.files.length > 2 ? " and " + plural(d.files.length - 2, "skill") : "") + ", with a README."}</p>
					{d.warnings.map((w, i) => <div key={i} className="error-line">{w + "."}</div>)}
					<Disclose k={"export-left:" + id} summary="What stayed here"><ul className="import-notes">{d.left_out.map((l, i) => <li key={i}>{l}</li>)}</ul></Disclose>
				</div>
			) : null}
			{st.err ? <div className="error-line">{st.err}</div> : null}
		</Card>
	);
}

/** The Import form: a zip or a public GitHub address, and the id to give it if not the folder's name. It ends in a card, never a persona. */
export function ImportForm({ onClose }: { onClose(): void }) {
	const [url, setUrl] = useState("");
	const [file, setFile] = useState<File | null>(null);
	const [as, setAs] = useState("");
	const [st, setSt] = useState<{ busy: boolean; done?: Imported; err?: string }>({ busy: false });
	const go = async () => {
		if (st.busy || (!file && !url.trim())) return;
		setSt({ busy: true });
		try {
			const body = file ? { zip: await base64(file), name: file.name } : { url: url.trim() };
			const r = (await api("/api/personas/import", { method: "POST", body: JSON.stringify({ ...body, ...(as.trim() ? { as: as.trim() } : {}) }) })) as Imported;
			soon("approvals", "status");
			setSt({ busy: false, done: r });
		} catch (e) {
			setSt({ busy: false, err: (e as Error).message });
		}
	};
	const d = st.done;
	if (d)
		return (
			<div className="import-form" role="status">
				<p>{"A card to create " + d.target + (d.skills.length ? " with " + plural(d.skills.length, "skill") : "") + " waits for you. Nothing is written until you approve it."}</p>
				{d.notes.length ? <Disclose k={"import-left:" + d.id} summary={"Left out (" + d.notes.length + ")"}><ul className="import-notes">{d.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></Disclose> : null}
				<div className="actions"><a className="btn primary" style={{ textDecoration: "none" }} href="#/approvals">Open Approvals</a><button className="btn" onClick={onClose}>Done</button></div>
			</div>
		);
	return (
		<form className="import-form" onSubmit={(e) => { e.preventDefault(); void go(); }}>
			<h3>Import a bot</h3>
			<p className="sub">From a zip someone exported, or a folder of a public GitHub repository. You see everything it asks for on a card before anything is made.</p>
			<label htmlFor="import-file">A zip file</label>
			<input id="import-file" type="file" accept=".zip,application/zip" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setSt({ busy: false }); }} />
			<label htmlFor="import-url">Or its address on GitHub</label>
			<input id="import-url" type="url" placeholder="https://github.com/owner/repo/tree/main/greeter" autoComplete="off" spellCheck={false} value={url} disabled={!!file} onChange={(e) => setUrl(e.target.value)} />
			<label htmlFor="import-as">Its id here (optional)</label>
			<input id="import-as" type="text" placeholder="the folder's name" autoComplete="off" autoCapitalize="off" spellCheck={false} value={as} onChange={(e) => setAs(e.target.value)} />
			{st.err ? <div className="error-line">{st.err}</div> : null}
			<div className="actions">
				<button className="btn primary" type="submit" disabled={st.busy || (!file && !url.trim())}>{st.busy ? "Importing…" : "Import"}</button>
				<button className="btn" type="button" onClick={onClose}>Cancel</button>
			</div>
		</form>
	);
}
