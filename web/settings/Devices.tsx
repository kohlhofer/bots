// The Devices card of Settings, System: who can get in. The browsers let in with a token of their own (src/devices.ts), what plugins let in (an
// agent, a companion), a link and QR code for one more, Remove, and Sign out everywhere. Links are made and other devices removed only from the owner's own device; the server says whether this is one.
import { useEffect, useRef, useState } from "react";
import qrcode from "qrcode-generator";
import { api, forget } from "../lib/index.ts";
import { keepToken } from "../lib/net.ts";

/** `by`: the device that let it in, null for this computer; absent when it was let in before that was kept. */
type Device = { id: string; name: string; added: string; seen: string; by?: string | null };
/** Someone a plugin let in with a token of its own. */
type Access = { plugin: string; id: string; name: string; kind: string; added: string; last_used: string | null; by?: string | null; stays: boolean };
type View = { devices: Device[]; access?: Access[]; current: string | null; can: boolean; where: string; origins: string[] };
type Link = { links: { origin: string; url: string }[]; at: number; name: string };
type ApiErr = Error & { data?: { error?: string } };

const post = (path: string, body: object) => api(path, { method: "POST", body: JSON.stringify(body) }) as Promise<Record<string, unknown>>;
const said = (e: unknown) => (e as ApiErr).data?.error || (e as Error).message;
const dayWords = (iso: string) => {
	const d = new Date(iso.length === 10 ? iso + "T12:00:00Z" : iso);
	return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
};
/** Names in a sentence: "A", "A and B", "A, B and C". */
const listed = (names: string[]) => (names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names.at(-1));
const isLoopback = (origin: string) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);

/** A QR code as an SVG: dark on white whatever the page's colours, since a camera reads it. */
export function Qr({ text, label }: { text: string; label: string }) {
	const qr = qrcode(0, "M");
	qr.addData(text);
	qr.make();
	const n = qr.getModuleCount();
	let d = "";
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
	return <svg className="device-qr" viewBox={`0 0 ${n + 4} ${n + 4}`} role="img" aria-label={label} shapeRendering="crispEdges"><rect width={n + 4} height={n + 4} fill="#fff" /><path d={d} fill="#000" /></svg>;
}

export function DevicesSection() {
	const [view, setView] = useState<View | null>(null);
	const [name, setName] = useState("");
	const [link, setLink] = useState<Link | null>(null);
	const [origin, setOrigin] = useState("");
	const [ask, setAsk] = useState<{ what: "remove" | "access" | "signout"; id?: string; words: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState("");
	const [copied, setCopied] = useState(false);
	const gone = useRef<ReturnType<typeof setTimeout> | null>(null);
	// An answer that is not the list (an older bots behind a newer page) is said, not drawn.
	const load = () => (api("/api/devices") as Promise<View>).then((v) => (v && Array.isArray(v.devices) && Array.isArray(v.origins) ? setView(v) : setMsg("The devices could not be read.")), (e) => setMsg(said(e)));
	useEffect(() => {
		void load();
		return () => { if (gone.current) clearTimeout(gone.current); };
	}, []);
	const run = async (f: () => Promise<void>) => {
		setBusy(true);
		setMsg("");
		try { await f(); } catch (e) { setMsg(said(e)); } finally { setBusy(false); }
	};
	const make = () => run(async () => {
		const r = (await post("/api/devices/link", { name })) as unknown as { links: Link["links"]; expires_in: number };
		setLink({ links: r.links, at: Date.now(), name: name.trim() });
		setOrigin((r.links.find((l) => !isLoopback(l.origin)) || r.links[0]).origin);
		setCopied(false);
		setName("");
		// The link is gone from the page when it stops working; the list is read again, since by then the device is usually in it.
		if (gone.current) clearTimeout(gone.current);
		gone.current = setTimeout(() => { setLink(null); void load(); }, r.expires_in * 1000);
	});
	const remove = (d: Device) => run(async () => {
		const r = await post(`/api/devices/${d.id}/revoke`, {});
		setAsk(null);
		if (r.self) return forget();
		setMsg(notShut(r));
		await load();
	});
	/** What a plugin could not shut out, for the owner to remove by hand. */
	const notShut = (r: Record<string, unknown>) => (Array.isArray(r.left) && r.left.length ? `Not shut out: ${listed(r.left.map(String))}. Remove it below.` : "");
	const shut = (a: Access) => run(async () => {
		await post(`/api/devices/access/${a.plugin}/${a.id}/revoke`, {});
		setAsk(null);
		await load();
	});
	const signOut = (confirm: boolean) => run(async () => {
		const r = await post("/api/devices/signout", confirm ? { confirm: true } : {});
		if (r.needs_confirm) return setAsk({ what: "signout", words: String(r.error) });
		setAsk(null);
		setLink(null);
		// A browser that held this computer's token is handed the new one; any other is signed out with the rest.
		if (typeof r.token !== "string") return forget();
		keepToken(r.token);
		setMsg(["Every device is signed out, and this computer has a new token. This browser keeps working.", notShut(r)].filter(Boolean).join(" "));
		await load();
	});
	if (!view) return <><div className="set-card-h"><h2>Devices</h2></div><p className="muted">{msg || "Reading…"}</p></>;
	const shown = link && (link.links.find((l) => l.origin === origin) || link.links[0]);
	const onlyHere = view.origins.every(isLoopback);
	const access = view.access || [];
	/** " from My phone": where it was let in from, when that is known. */
	const from = (by: string | null | undefined) => (by === undefined ? "" : by === null ? " from this computer" : " from " + (view.devices.find((d) => d.id === by)?.name || "a device that is gone"));
	/** What removing a device does: what it let in goes with it, and other devices it let in stay, so they are named. */
	const removeWords = (d: Device) => {
		const its = access.filter((a) => a.by === d.id).map((a) => a.name);
		const others = view.devices.filter((x) => x.by === d.id).map((x) => x.name);
		return (d.id === view.current ? "This browser is signed out at once." : "It is signed out at once, and its notifications stop.")
			+ (its.length ? ` ${listed(its)}, which it let in, ${its.length === 1 ? "is" : "are"} shut out too.` : "")
			+ (others.length ? ` It also let in ${listed(others)}, which ${others.length === 1 ? "stays" : "stay"}: remove what you do not know.` : "")
			+ " To come back, it needs a new link.";
	};
	const confirmRow = (name: string, go: () => void) => (
		<div className="confirm" role="group" aria-label={"Remove " + name}>
			<p><b>{"Remove " + name + "?"}</b></p>
			<p className="muted">{ask!.words}</p>
			<div className="actions"><button className="btn primary" disabled={busy} onClick={go}>{"Remove " + name}</button><button className="link" onClick={() => setAsk(null)}>Cancel</button></div>
		</div>
	);
	return (
		<>
			<div className="set-card-h"><h2>Devices</h2></div>
			<p className="setup-note">Everything that can get in. Each browser you let in gets a key of its own, so you can remove one without the others noticing. The bots command, Bots.app and a browser opened with bots open use this computer's own token instead.</p>
			{view.devices.length ? view.devices.map((d) => (
				<div className="set-row" key={d.id}>
					<div className="k">{d.name}</div>
					<div className="v">
						{d.id === view.current ? "This browser. " : ""}{"Let in " + dayWords(d.added) + from(d.by) + ", last used " + dayWords(d.seen) + "."}
						{ask && ask.what === "remove" && ask.id === d.id ? (
							confirmRow(d.name, () => void remove(d))
						) : view.can || d.id === view.current ? (
							<span className="sub"><button className="link" disabled={busy} onClick={() => setAsk({ what: "remove", id: d.id, words: removeWords(d) })}>{d.id === view.current ? "Sign out this browser" : "Remove"}</button></span>
						) : null}
					</div>
				</div>
			)) : <div className="set-row"><div className="k">Let in</div><div className="v">No other device yet.</div></div>}
			{access.map((a) => (
				<div className="set-row" key={a.plugin + "/" + a.id}>
					<div className="k">{a.name}</div>
					<div className="v">
						{(a.kind ? a.kind[0].toUpperCase() + a.kind.slice(1) + ". " : "") + "Let in " + dayWords(a.added) + from(a.by) + ", " + (a.last_used ? "last used " + dayWords(a.last_used) : "not used yet") + "."}
						{ask && ask.what === "access" && ask.id === a.plugin + "/" + a.id ? confirmRow(a.name, () => void shut(a))
							: view.can ? <span className="sub"><button className="link" disabled={busy} onClick={() => setAsk({ what: "access", id: a.plugin + "/" + a.id, words: "It is shut out at its next request, and has to be let in again to come back." })}>Remove</button></span> : null}
					</div>
				</div>
			))}
			{view.can ? (
				<div className="set-row">
					<div className="k">Add a device</div>
					<div className="v">
						{shown && link ? (
							<div className="device-link" role="group" aria-label={"Link for " + link.name}>
								<Qr text={shown.url} label={"QR code of the link for " + link.name} />
								<div>
									<p>{"Open this on " + link.name + ": scan the code with its camera, or send it the link. It works once, for two minutes."}</p>
									{link.links.length > 1 ? <p><label>{"Address "}<select className="app-in" value={shown.origin} onChange={(ev) => { setOrigin(ev.target.value); setCopied(false); }}>{link.links.map((l) => <option key={l.origin} value={l.origin}>{l.origin}</option>)}</select></label></p> : null}
									<p className="mono device-url">{shown.url}</p>
									{isLoopback(shown.origin) ? <p className="muted">This address works only in a browser on this computer.</p> : null}
									<div className="actions"><button className="btn" onClick={() => void navigator.clipboard.writeText(shown.url).then(() => setCopied(true), () => setMsg("The link could not be copied. Select it and copy it by hand."))}>{copied ? "Copied" : "Copy the link"}</button><button className="link" onClick={() => { setLink(null); void load(); }}>Done</button></div>
								</div>
							</div>
						) : (
							<>
								<input type="text" className="app-in" value={name} autoComplete="off" spellCheck={false} aria-label="Name of the device" placeholder="My phone" maxLength={40} onChange={(ev) => setName(ev.target.value)} />
								<div className="actions"><button className="btn primary" disabled={busy || !name.trim()} onClick={() => void make()}>Make a link</button></div>
								<span className="sub">{onlyHere ? "bots answers only on this computer now, so a link works only in another browser here. A phone needs an address it can reach, such as Tailscale Serve gives (docs/running.md)." : "You get a link and a QR code that work once, for two minutes."}</span>
							</>
						)}
					</div>
				</div>
			) : <p className="setup-note">{"Devices are let in and removed on the computer bots runs on, or from your own devices through Tailscale Serve: " + view.where}</p>}
			{view.can ? (ask && ask.what === "signout" ? (
				<div className="confirm" role="group" aria-label="Sign out everywhere">
					<p><b>Sign out everywhere?</b></p>
					<p className="muted">{ask.words}</p>
					<div className="actions"><button className="btn primary" disabled={busy} onClick={() => void signOut(true)}>Sign out everywhere</button><button className="link" onClick={() => setAsk(null)}>Cancel</button></div>
				</div>
			) : (
				<div className="set-row"><div className="k">Lost a device or the token</div><div className="v"><button className="link" disabled={busy} onClick={() => void signOut(false)}>Sign out everywhere</button><span className="sub">{"Removes every device" + (access.some((a) => !a.stays) ? " and agent" : "") + " and gives this computer a new token."}</span></div></div>
			)) : null}
			{msg ? <p className="muted" role="status">{msg}</p> : null}
		</>
	);
}
