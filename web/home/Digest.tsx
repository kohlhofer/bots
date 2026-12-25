// The offer under Home's Reports, made once: one daily summary instead of reading them bot by bot. A press stages the digest plugin's own setting
// (POST /api/settings/change), as its form on the General tab does, and opens the Plugins tab, where the change waits for Apply and restart.
import { useEffect, useState } from "react";
import { api } from "../lib/index.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
/** From how many reports at once a summary is worth offering. */
const FROM = 4;
const KEY = "bots.digest-offer";
const answered = () => { try { return localStorage.getItem(KEY) !== null; } catch { return false; } };
const answer = () => { try { localStorage.setItem(KEY, "1"); } catch { /* private mode: asked again next time */ } };

/** Whether the daily digest is off here and this browser may turn it on. */
const canOffer = (d: Any) => {
	const e = d?.edit;
	if (!e?.writable || e.staged) return false;
	const f = (e.fields?.plugins ?? []).find((p: Any) => p.plugin === "digest")?.fields?.find((x: Any) => x.id === "digest.daily");
	return !!f && f.file !== true;
};

export function DigestOffer({ n }: { n: number }) {
	const [ready, setReady] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const ask = n >= FROM && !answered();
	useEffect(() => {
		if (!ask) return;
		let on = true;
		void (async () => {
			try { const d = await api("/api/settings"); if (on) setReady(canOffer(d)); } catch { /* no offer without the settings */ }
		})();
		return () => { on = false; };
	}, [ask]);
	if (!ask || !ready) return null;
	const add = async () => {
		if (busy) return;
		setBusy(true);
		setError("");
		try {
			await api("/api/settings/change", { method: "POST", body: JSON.stringify({ set: { "digest.daily": true } }) });
			answer();
			location.hash = "#/settings/plugins";
		} catch (e) {
			setError((e as Error).message);
			setBusy(false);
		}
	};
	return (
		<div className="offer">
			<div><b>One summary a day instead?</b><p className="muted">Every evening, what each bot did and what waits for you. The reports stay in their chats.</p></div>
			<div className="actions">
				<button className="btn" aria-disabled={busy ? "true" : undefined} onClick={() => void add()}>Add the daily digest</button>
				<button className="link" onClick={() => { answer(); setReady(false); }}>No thanks</button>
			</div>
			{error ? <div className="error-line" role="status">{error}</div> : null}
		</div>
	);
}
