// The MCP & APIs tab of Settings: the table of the apps added here (MCP servers and REST APIs), their secrets and sign-ins, which bots hold
// each, and the forms that add one. A plugin that adds apps (Composio) has a tab of its own, with the table of its apps above its page.
// A persona's Setup shows the panel of the apps it holds (AppPanel).
import { useRef, useState, type ReactNode } from "react";
import { api, appsTabSection, loadConnections, S, secretFields, secretProblem, who, type PluginPage } from "../lib/index.ts";
import { DomHost } from "../shell/DomHost.tsx";
import { PluginViewBody } from "../plugins/View.tsx";
import { SdkPage } from "../plugins/sdk.tsx";
import { pageInfo, sdkModuleFor } from "../plugins/host.ts";
import { Row } from "../ui/Card.tsx";
import { render } from "../ui/rerender.ts";
import { Time } from "../ui/Time.tsx";
import { askDelete, changed, connUi, crossingWords, finishPasted, note, refreshTools, removeFromPlugin, saveSecret, setGrant, slotPath, startConnect, type Crossing } from "./actions.ts";
import {
	atHome, blankForm, blankOp, buildDefinition, canConnectHere, canSignIn, connectionStatus, connections, connInfo, deleteWords, formSlots, KIND_LABEL,
	ownedBy, ownerTab, pluginTabs, SLOT_LABEL, storeWords, suggestName, tabHref, VIA_LABEL, type AppForm, type AuthFields, type Connection, type ConnInfo, type Grant, type Op,
} from "./model.ts";
import { dropSecret, SecretField } from "./secret.tsx";
import { useConnections, usePersonas } from "../data/queries.ts";
import { useEditing, useUi } from "../state/ui.ts";

const Help = ({ children }: { children: ReactNode }) => <span className="sub">{children}</span>;
const LinkBtn = ({ onClick, children, ...rest }: { onClick(): void; children: ReactNode; disabled?: boolean; "aria-expanded"?: "true" | "false"; "aria-controls"?: string }) => <button className="link" onClick={onClick} {...rest}>{children}</button>;

// ---- an app's panel: the sign-in link, a secret field, or what went wrong ----

export function AppPanel({ x, info }: { x: Connection; info: ConnInfo }) {
	const ui = connUi(x.name);
	const parts: ReactNode[] = [];
	if (ui.url) {
		let host = "the provider";
		try { host = new URL(ui.url).host; } catch { /* the provider */ }
		parts.push(<div key="url"><a className="link" href={ui.url} target="_blank" rel="noopener noreferrer">{"Continue to " + host + " to sign in"}</a><span className="sub">{ui.paste ? "" : "This tab refreshes when you come back."}</span></div>);
		if (ui.paste) parts.push(<PasteBack key="paste" name={x.name} busy={ui.pending} />);
	}
	if (ui.open && atHome(info)) {
		const key = x.name + "." + ui.slot;
		const label = SLOT_LABEL[ui.slot] + " of " + x.name;
		const field = () => secretFields.get(key);
		const save = (el?: HTMLInputElement) => { const f = el ?? field(); if (f) void saveSecret(x.name, ui.slot, f, ui); };
		parts.push(
			<div key="secret">
				<span className="sub">{label}</span>
				<SecretField label={label} k={key} onEnter={save} />
				<div className="actions">
					<button className="btn primary" disabled={ui.pending} onClick={() => save()}>Save</button>
					{ui.pending ? <span className="sub" role="status">{"Waiting for the " + storeWords() + "…"}</span> : (
						<LinkBtn onClick={() => { dropSecret(key); ui.open = false; ui.msg = ""; render(); }}>Cancel</LinkBtn>
					)}
				</div>
			</div>,
		);
	} else if (ui.pending) parts.push(<span key="wait" className="sub" role="status">Waiting…</span>);
	if (ui.msg) parts.push(<div key="msg" className="error-line" role="status">{ui.msg}</div>);
	else if (ui.said) parts.push(<div key="said" className="sub" role="status">{ui.said}</div>);
	return parts.length ? <>{parts}</> : null;
}

/** For a sign-in that returns only to the computer bots runs on: the address the other tab ended on, pasted here, finishes it. */
function PasteBack({ name, busy }: { name: string; busy: boolean }) {
	const [address, setAddress] = useState("");
	const send = () => { if (address.trim()) void finishPasted(name, address.trim()); };
	return (
		<div className="paste-back">
			<span className="sub">This provider only returns to the computer bots runs on, so the other tab ends on a page that does not load. Copy that tab's whole address (it starts with http://127.0.0.1) and paste it here.</span>
			<div className="actions">
				<input type="text" className="app-in" value={address} placeholder="http://127.0.0.1:…/oauth/callback?…" autoComplete="off" autoCapitalize="off" spellCheck={false} aria-label={"The address the sign-in to " + name + " ended on"}
					onChange={(e) => setAddress(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); send(); } }} />
				<button className="btn primary" disabled={busy || !address.trim()} onClick={send}>Finish</button>
			</div>
		</div>
	);
}

// ---- which bots hold an MCP app: one switch per persona, the server's word on each (a click does not flip it) ----

type Confirm = { on: boolean; warnings: string[]; notes: string[] };

function GrantRow({ x, g }: { x: Connection; g: Grant }) {
	const [confirm, setConfirm] = useState<Confirm | null>(null);
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState("");
	const send = async (on: boolean, sure: boolean) => {
		setBusy(true);
		setMsg("");
		render();
		const out = await setGrant(x, g, on, sure);
		setConfirm(out.confirm ?? null);
		setMsg(out.msg ?? "");
		setBusy(false);
		render();
	};
	const id = "grant-" + x.name + "-" + g.persona;
	const on = g.on;
	return (
		<li className="grant">
			<div className="grant-row">
				<button type="button" role="switch" className="switch" id={id} aria-checked={on ? "true" : "false"} disabled={!g.can || busy || !!g.partial}
					aria-label={(on ? "Take " + x.name + " from " : "Give " + x.name + " to ") + who(g.persona)}
					onClick={() => { if (g.confirm && !on) setConfirm({ on: true, warnings: g.warnings, notes: g.notes }); else void send(!on, false); }}>
					<span className="knob" aria-hidden="true" />
				</button>
				<label htmlFor={id}>{who(g.persona)}</label>
				{g.partial ? <span className="sub">{"Holds some of its tools; " + who("admin") + " changes that"}</span> : null}
				{!g.can && g.why ? <span className="sub">{g.why}</span> : null}
				{busy ? <span className="sub" role="status">Saving…</span> : null}
			</div>
			{confirm ? (
				<div className="confirm" role="group" aria-label={(confirm.on ? "Give " : "Take ") + x.name}>
					{[...confirm.warnings, ...confirm.notes].map((w, i) => <p key={i} className="muted">{w[0].toUpperCase() + w.slice(1) + "."}</p>)}
					<div className="actions">
						<button className="btn primary" disabled={busy} onClick={() => void send(confirm.on, true)}>{confirm.on ? "Give it" : "Take it"}</button>
						<LinkBtn onClick={() => setConfirm(null)}>Cancel</LinkBtn>
					</div>
				</div>
			) : null}
			{msg ? <div className="error-line" role="status">{msg}</div> : null}
		</li>
	);
}

function GrantList({ x }: { x: Connection }) {
	if (!x.grants || !x.grants.length) return null;
	return (
		<div className="grants">
			<span className="sub">Which bots may use it. Tools that only read run at once; every other tool asks you first unless you start a fresh-session run.</span>
			<ul className="grant-list">{x.grants.map((g) => <GrantRow key={g.persona} x={x} g={g} />)}</ul>
		</div>
	);
}

// ---- one app's row ----

/** One app's row in the table: its name, state, who holds it and its last use. What it is and who may do what sit behind More. */
function AppRow({ x, info }: { x: Connection; info: ConnInfo }) {
	const ui = connUi(x.name);
	const st = connectionStatus(x);
	const sub = (t: ReactNode, k?: string | number) => <span key={k} className="sub">{t}</span>;
	const admin = usePersonas().personas.some((g) => g.id === "admin");
	const heldBy = !x.held_by.length && x.grants && x.grants.length ? <span>No bot yet. <LinkBtn onClick={() => { ui.assign = true; render(); }}>Give it to one</LinkBtn>.</span>
		: !x.held_by.length ? <span>No bot yet. {admin ? <><a className="link" href="#/p/admin">{"Ask " + who("admin")}</a> to give it to one.</> : "Ask the admin to give it to one."}</span>
		: x.held_by.map((g, i) => <span key={g.persona + i}>{i ? ", " : ""}<a className="link" href={"#/p/" + encodeURIComponent(g.persona) + "/setup"}>{who(g.persona)}</a></span>);
	const grants = x.held_by.map((g, i) => sub(who(g.persona) + " (" + VIA_LABEL[g.via] + "): " + ([g.reads.length ? "reads " + g.reads.join(", ") : "", g.writes.length ? "asks you first for " + g.writes.join(", ") : ""].filter(Boolean).join("; ") || "nothing yet"), i));
	const last = x.last_used ? <span><Time at={x.last_used.at} />{sub(who(x.last_used.persona ?? ""))}</span> : "Never";
	const acts: ReactNode[] = [];
	const opening = (slot: string) => () => { ui.open = true; ui.slot = slot; ui.msg = ""; render(); secretFields.get(x.name + "." + slot)?.focus(); };
	if (atHome(info)) for (const sl of x.slots) if (sl.slot !== "refresh_token") acts.push(<LinkBtn key={"s" + sl.slot} onClick={opening(sl.slot)}>{(sl.set ? "Replace " : "Set ") + (SLOT_LABEL[sl.slot] || "secret").toLowerCase()}</LinkBtn>);
	if (canSignIn(x) && canConnectHere(x, info)) acts.push(<LinkBtn key="connect" onClick={() => void startConnect(x.name)}>{x.status === "ready" ? "Reconnect" : "Connect"}</LinkBtn>);
	if (x.type === "mcp") acts.push(<LinkBtn key="refresh" disabled={ui.pending} onClick={() => void refreshTools(x.name)}>Refresh tools</LinkBtn>);
	if (x.editable !== false && atHome(info) && info.writable) acts.push(<LinkBtn key="del" onClick={() => { ui.open = false; ui.msg = ""; if (!removeFromPlugin(x)) askDelete(x, deleteWords(x)); }}>{x.plugin ? "Remove" : "Delete"}</LinkBtn>);
	if (x.grants && x.grants.length) acts.push(<LinkBtn key="bots" onClick={() => { ui.assign = !ui.assign; render(); }} aria-expanded={ui.assign ? "true" : "false"}>{ui.assign ? "Done" : "Bots"}</LinkBtn>);
	const pid = "app-more-" + x.name;
	acts.push(<LinkBtn key="more" onClick={() => { ui.more = !ui.more; render(); }} aria-expanded={ui.more ? "true" : "false"} {...(ui.more ? { "aria-controls": pid } : {})}>{ui.more ? "Less" : "More"}</LinkBtn>);
	const more = ui.more ? (
		<div className="app-more" id={pid}>
			{x.description ? sub(x.description) : null}
			<span className="sub">Talks to <span className="mono">{x.host}</span>{" · " + (x.type === "mcp" ? "MCP server" : "REST API") + ", " + KIND_LABEL[x.auth]}</span>
			{grants}
			{x.editable === false && x.why_not ? sub(x.why_not) : null}
		</div>
	) : null;
	const panel = <AppPanel x={x} info={info} />;
	const hasPanel = !!ui.url || (ui.open && atHome(info)) || ui.pending || !!ui.msg || !!ui.said;
	const assign = ui.assign ? <GrantList x={x} /> : null;
	const under = !!(more || hasPanel || (assign && x.grants && x.grants.length));
	return (
		<>
			<tr className={under ? "has-panel" : ""}>
				<td data-label="App"><span className="mono">{x.name}</span></td>
				<td data-label="State" className={"tone-" + st.tone}>{st.text}{x.last_error && st.failed ? sub("Last error: " + x.last_error.error) : null}</td>
				<td data-label="Held by">{heldBy}</td>
				<td data-label="Last use">{last}</td>
				<td data-label="" className="acts">{acts}</td>
			</tr>
			{under ? <tr className="panel"><td colSpan={5}>{assign}{more}{panel}</td></tr> : null}
		</>
	);
}

function Table({ rows, invalid, info }: { rows: Connection[]; invalid: [string, string][]; info: ConnInfo }) {
	return (
		<table className="apps-table">
			<thead><tr>{["App", "State", "Held by", "Last use", ""].map((t, i) => <th key={i} scope="col">{t}</th>)}</tr></thead>
			<tbody>
				{rows.map((x) => <AppRow key={x.name} x={x} info={info} />)}
				{invalid.map(([name, why]) => (
					<tr key={"bad:" + name}>
						<td data-label="App"><span className="mono">{name}</span></td>
						<td data-label="State" className="tone-accent">Invalid</td>
						<td colSpan={3} data-label="Problem">{why}<span className="sub">{"Fix it in " + info.file + ", then restart the bots."}</span></td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** What both tabs open with: where secrets are kept, and where they are changed from when this is not that place. */
function Intro({ info, href }: { info: ConnInfo; href: string }) {
	return (
		<>
			<p className="muted">{"The services the bots use with your credentials. " + (info.store === "file"
				? "Secrets are kept in files under ~/.config/bots on the computer bots runs on, encrypted with a key kept beside them: anything that runs as you there, and root, can read them. Use full-disk encryption. They are never shown here."
				: "Secrets stay in the login Keychain of the computer bots runs on and are never shown here.")}</p>
			{!atHome(info) ? (
				<p className="muted">Secrets and apps are changed on the computer bots runs on, or from your own devices through Tailscale Serve. <a className="link" href={"http://127.0.0.1:" + (info.port || 7766) + "/" + href} target="_blank" rel="noopener noreferrer">Open this page there</a> (that address asks you to sign in once, because each address keeps its own copy).</p>
			) : null}
		</>
	);
}

// ---- the form that adds an app by hand ----

const SIGN_IN_HELP: Record<string, string> = {
	none: "The service needs no key.",
	bearer: "The usual choice: the service gave you a key or token to send as a bearer token. Use this unless its documentation says otherwise.",
	header: "The service wants the key in a header of its own, such as X-Api-Key. Give the header's name below.",
	basic: "A user name and a password sent together. The password goes in the field labelled Password.",
	query: "The service wants the key in the address, as ?api_key=… Give the parameter's name below.",
	oauth2_client: "The app signs in as itself with a client id and a client secret, with no person involved. Use it when the service calls this a client credentials grant.",
	oauth2_code: "You sign in once at the provider and approve what the bots may do. Use it for a service that acts as you, such as Google or GitHub.",
};
/** Every secret field of the add form, emptied and forgotten: none may reach the next form or a different sign-in. */
const dropNewFields = () => { for (const k of [...secretFields.keys()]) if (k.startsWith("new.")) dropSecret(k); };

function AppFormView({ close }: { close(): void }) {
	const [f, setF] = useState<AppForm>(blankForm);
	// The open form holds the page from reloading itself after an update (web/app/controller.ts).
	useEditing(true);
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState("");
	const put = (patch: Partial<AppForm>) => setF((x) => ({ ...x, ...patch }));
	const putA = (patch: Partial<AuthFields>) => setF((x) => ({ ...x, a: { ...x.a, ...patch } }));
	const putOp = (i: number, patch: Partial<Op>) => setF((x) => ({ ...x, ops: x.ops.map((o, j) => (j === i ? { ...o, ...patch } : o)) }));
	// The form's own fields and its auth object's share names (both have a "name"): the owner is part of the key.
	const text = (value: string | undefined, set: (v: string) => void, key: string, attrs: Record<string, string> = {}) => (
		<input type="text" className="app-in" value={value || ""} autoComplete="off" spellCheck={false} data-key={key} onChange={(e) => set(e.target.value)} {...attrs} />
	);
	const pick = (value: string, opts: [string, string][], set: (v: string) => void, label?: string) => (
		<select className="app-in" value={value} aria-label={label} onChange={(e) => set(e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
	);
	const area = (value: string | undefined, set: (v: string) => void, key: string, rows: number) => <textarea className="app-in" rows={rows} spellCheck={false} data-key={key} value={value || ""} onChange={(e) => set(e.target.value)} />;
	const kinds: [string, string][] = [["none", "No sign-in"], ["bearer", "Bearer token"], ["header", "Key in a header"], ["basic", "User name and password"], ...(f.type === "api" ? [["query", "Key in the address"] as [string, string]] : []), ["oauth2_client", "OAuth client credentials"], ["oauth2_code", "OAuth sign-in (you approve once)"]];
	const a = f.a;
	const info = connInfo();
	const save = async () => {
		if (busy) return;
		const built = buildDefinition(f);
		if ("problem" in built) { setMsg(built.problem); return; }
		const fields = formSlots(f).map((sl) => [sl, secretFields.get("new." + sl)] as const);
		for (const [, el] of fields) { const bad = el && el.value ? secretProblem(el.value) : ""; if (bad) { setMsg(bad); return; } }
		const name = f.name.trim();
		setBusy(true);
		setMsg("");
		let d: { connection: Connection; version: string };
		try {
			d = (await api("/api/connections", { method: "POST", body: JSON.stringify({ name, definition: built.definition, version: connInfo()!.version }) })) as typeof d;
		} catch (e) {
			setBusy(false);
			setMsg((e as Error).message);
			return;
		}
		(S as unknown as { connections: Connection[] }).connections = [...connections().filter((c) => c.name !== name), d.connection];
		connInfo()!.version = d.version;
		const ui = connUi(name);
		// The secrets next, each emptied before it is sent; a failure leaves the app added and says what to do from its row.
		for (const [sl, el] of fields) {
			if (!el || !el.value) continue;
			const value = el.value;
			el.value = "";
			try {
				changed((await api(slotPath(name, sl), { method: "POST", body: JSON.stringify({ value }) })) as { connection: Connection });
			} catch (e) {
				ui.msg = name + " is added, but its " + SLOT_LABEL[sl].toLowerCase() + " was not stored: " + (e as Error).message;
			}
		}
		dropNewFields();
		close();
		render();
		const added = connections().find((c) => c.name === name);
		if (!ui.msg && added && added.auth === "oauth2_code" && added.status !== "not_set") await startConnect(name);
	};
	const auth: ReactNode[] = [];
	if (f.auth === "header") auth.push(<Row key="hn" k="Header name">{text(a.name, (v) => putA({ name: v }), "app:auth.name", { placeholder: "X-Api-Key" })}</Row>, <Row key="hp" k="Prefix">{text(a.prefix, (v) => putA({ prefix: v }), "app:auth.prefix")}<Help>Optional text before the key, such as Token </Help></Row>);
	if (f.auth === "basic") auth.push(<Row key="u" k="User name">{text(a.username, (v) => putA({ username: v }), "app:auth.username")}</Row>);
	if (f.auth === "query") auth.push(<Row key="q" k="Parameter name">{text(a.name, (v) => putA({ name: v }), "app:auth.name", { placeholder: "api_key" })}</Row>);
	if (f.auth === "oauth2_client" || f.auth === "oauth2_code") {
		if (f.auth === "oauth2_code") auth.push(<Row key="au" k="Sign-in address">{text(a.authorize_url, (v) => putA({ authorize_url: v }), "app:auth.authorize_url", { placeholder: "https://…/authorize" })}</Row>);
		auth.push(
			<Row key="tu" k="Token address">{text(a.token_url, (v) => putA({ token_url: v }), "app:auth.token_url", { placeholder: "https://…/token" })}</Row>,
			<Row key="ci" k="Client id">{text(a.client_id, (v) => putA({ client_id: v }), "app:auth.client_id")}</Row>,
			<Row key="sc" k="Scopes">{text(a.scopes, (v) => putA({ scopes: v }), "app:auth.scopes")}<Help>Separated by spaces</Help></Row>,
			<Row key="ta" k="Client sends its secret">{pick(a.token_auth, f.auth === "oauth2_code" ? [["basic", "As basic auth"], ["post", "In the request body"], ["none", "Not at all (public client)"]] : [["basic", "As basic auth"], ["post", "In the request body"]], (v) => putA({ token_auth: v }))}</Row>,
		);
		if (f.auth === "oauth2_client") auth.push(<Row key="aud" k="Audience">{text(a.audience, (v) => putA({ audience: v }), "app:auth.audience")}<Help>Optional</Help></Row>);
		if (f.auth === "oauth2_code") {
			const callbacks = (info && info.callbacks) || ["http://127.0.0.1:" + ((info && info.port) || 7766) + "/oauth/callback"];
			auth.push(
				<Row key="ap" k="Extra sign-in parameters">{area(a.authorize_params, (v) => putA({ authorize_params: v }), "app:auth.authorize_params", 2)}<Help>One per line, name=value</Help></Row>,
				<Row key="ru" k="Redirect address">{text(a.redirect_uri, (v) => putA({ redirect_uri: v }), "app:auth.redirect_uri")}<Help>Optional; leave empty to come back to the address you connect from. Register these with the provider before you get a client id: </Help>{callbacks.map((u) => <span key={u} className="mono" style={{ userSelect: "all", display: "block" }}>{u}</span>)}</Row>,
			);
		}
	}
	return (
		<section aria-label="Add app">
			<h2 className="set-h">Add app</h2>
			<Row k="Name">{text(f.name, (v) => put({ name: v }), "app:name", { placeholder: "github" })}<Help>Lowercase letters, digits, - and _. It cannot be changed later: delete the app and add it again.</Help></Row>
			<Row k="Kind">{pick(f.type, [["api", "REST API"], ["mcp", "MCP server"]], (v) => { dropNewFields(); put({ type: v as AppForm["type"], ...(v === "mcp" && f.auth === "query" ? { auth: "bearer" } : {}) }); })}</Row>
			<Row k={f.type === "mcp" ? "Server address" : "Base address"}>{text(f.url, (v) => put({ url: v }), "app:url", { placeholder: "https://api.example.com/v1" })}<Help>https, or http on localhost. A call can only go to this address and below it.</Help></Row>
			<Row k="Description">{text(f.description, (v) => put({ description: v }), "app:description")}</Row>
			<Row k="Sign-in">{pick(f.auth, kinds, (v) => { dropNewFields(); put({ auth: v, a: { token_auth: "basic" } }); })}<Help>{SIGN_IN_HELP[f.auth]}</Help></Row>
			{auth}
			{formSlots(f).map((sl) => {
				const label = (sl === "secret" && f.auth === "basic" ? "Password" : SLOT_LABEL[sl]) + " of the new app";
				return <Row key={sl} k={sl === "secret" ? (f.auth === "basic" ? "Password" : "API key or token") : SLOT_LABEL[sl]}><SecretField label={label} k={"new." + sl} /><Help>Optional now; it is stored in the login Keychain and never shown again</Help></Row>;
			})}
			{f.type === "api" ? (
				<>
					<Row k="Fixed headers">{area(f.headers, (v) => put({ headers: v }), "app:headers", 2)}<Help>One per line, Name: value. Never a key or token: use a sign-in kind for those.</Help></Row>
					<Row k="Operations">
						<div>
							{f.ops.map((o, i) => (
								<div key={i} className="op-row">
									<input type="text" className="app-in" value={o.name} placeholder="name" aria-label="Operation name" autoComplete="off" data-key={"app:opname" + i} onChange={(e) => putOp(i, { name: e.target.value })} />
									<select className="app-in" aria-label="Method" value={o.method} onChange={(e) => putOp(i, { method: e.target.value, read: e.target.value === "GET" })}>{["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => <option key={m} value={m}>{m}</option>)}</select>
									<input type="text" className="app-in" value={o.path} placeholder="/items/{id}" aria-label="Path" autoComplete="off" spellCheck={false} data-key={"app:oppath" + i} onChange={(e) => putOp(i, { path: e.target.value })} />
									<input type="text" className="app-in" value={o.query} placeholder="query names" aria-label="Query names" autoComplete="off" spellCheck={false} data-key={"app:opq" + i} onChange={(e) => putOp(i, { query: e.target.value })} />
									<div className="flags">
										<label className="chk"><input type="checkbox" checked={o.body} onChange={(e) => putOp(i, { body: e.target.checked })} /> sends a body</label>
										<label className="chk"><input type="checkbox" checked={o.read && o.method === "GET"} disabled={o.method !== "GET"} onChange={(e) => putOp(i, { read: e.target.checked })} /> only reads</label>
										{f.ops.length > 1 ? <LinkBtn onClick={() => setF((x) => ({ ...x, ops: x.ops.filter((_, j) => j !== i) }))}>Remove</LinkBtn> : null}
									</div>
								</div>
							))}
							<LinkBtn onClick={() => setF((x) => ({ ...x, ops: [...x.ops, blankOp()] }))}>Add operation</LinkBtn>
						</div>
						<Help>What the bots may call. An operation that is not marked only reads asks you first.</Help>
						<Help>{"For example: name get_note, GET, /notes/{id}, which reads one note; the {id} is filled in at each call. Query names are the extra ?name=value parameters it takes, separated by spaces. An operation's name is lowercase letters, digits and _, with no -."}</Help>
					</Row>
				</>
			) : (
				<Row k="Tools that only read">{area(f.reads, (v) => put({ reads: v }), "app:reads", 3)}<Help>One tool name per line. Every other tool of the server asks you first.</Help></Row>
			)}
			{msg ? <div className="error-line" role="status">{msg}</div> : null}
			<div className="actions" style={{ marginTop: 10 }}>
				<button className="btn primary" disabled={busy} onClick={() => void save()}>{busy ? "Adding…" : "Add app"}</button>
				{busy ? null : <LinkBtn onClick={() => { dropNewFields(); close(); }}>Cancel</LinkBtn>}
			</div>
		</section>
	);
}

// ---- Add an MCP server by its address: bots asks the server what it needs, then shows only that ----

type Found = { kind: "none" | "token" | "oauth" | "failed"; url: string; why?: string; server?: { name?: string; title?: string } | null; provider?: string; register?: boolean; scopes: string[]; crossing?: Crossing };
type McpForm = { url: string; name: string; description: string; found: Found | null; redirects: string[]; use_token: boolean; client_id: string; confidential: boolean; agreed: boolean };
const blankMcp = (): McpForm => ({ url: "", name: "", description: "", found: null, redirects: [], use_token: false, client_id: "", confidential: false, agreed: false });
/** What the server read from a paste (never the key), what the owner is asked to fix in place, and the tools of a server just added. */
type Pasted = { found: { name: string; url: string; description: string; header: string | null }; fix: "" | "key" | "name"; added?: { name: string; tools: number } };
type PasteAnswer = { next?: "look"; found?: Pasted["found"]; fix?: "key" | "name"; connection?: string; tools?: number; version?: string; error?: string };
/** A bare address goes to discovery as it always did; anything else is a setup the server reads (POST /api/connections/paste). */
const isAddress = (t: string) => /^https?:\/\/\S+$/i.test(t.trim());
const toolCount = (n: number) => (n === 1 ? "1 tool" : n + " tools");

function McpFormView({ close }: { close(): void }) {
	const [f, setF] = useState<McpForm>(blankMcp);
	useEditing(true);
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState("");
	const [paste, setPaste] = useState<Pasted | null>(null);
	// The box is not controlled: a pasted setup may hold a key, and React state never does. Its text is read when it is sent.
	const box = useRef<HTMLTextAreaElement>(null);
	const put = (patch: Partial<McpForm>) => setF((x) => ({ ...x, ...patch }));
	const x = f.found;
	const done = () => { dropSecret("mcp.secret"); dropSecret("mcp.pastekey"); if (box.current) box.current.value = ""; close(); };
	const look = async (address?: string) => {
		if (busy) return;
		const raw = (address ?? box.current?.value ?? "").trim();
		if (!raw) { setMsg("Paste the server's address or its setup."); return; }
		if (!isAddress(raw)) return pasteAdd();
		setBusy(true);
		setMsg("");
		put({ found: null, url: raw, agreed: false });
		try {
			const d = (await api("/api/connections/look", { method: "POST", body: JSON.stringify({ url: raw }) })) as { found: Found; redirects?: string[] };
			setF((cur) => ({
				...cur,
				found: d.found,
				redirects: d.redirects || [],
				...(d.found.kind !== "failed" && !cur.name ? { name: suggestName(d.found.url, d.found.server) } : {}),
				...(d.found.kind !== "failed" && !cur.description && d.found.server ? { description: d.found.server.title || d.found.server.name || "" } : {}),
			}));
			if (d.found.kind === "failed") setMsg(d.found.why || "");
		} catch (e) {
			setMsg((e as Error).message);
		}
		setBusy(false);
	};
	/**
	 * A pasted setup: the server reads it, tries the handshake with its header and adds it only if that worked. One with no header goes on to
	 * Look. A refused or placeholder key, or a name that is taken, is fixed here and sent again with the same text.
	 */
	const pasteAdd = async () => {
		if (busy) return;
		const text = box.current?.value ?? "";
		const body: Record<string, unknown> = { text, version: connInfo()!.version };
		// Once the server has read it, the name on the form is the one it gets (the one the paste gave, or the owner's).
		if (paste && f.name.trim()) body.name = f.name.trim();
		const el = secretFields.get("mcp.pastekey");
		if (paste?.fix === "key") {
			const value = el ? el.value : "";
			const bad = secretProblem(value);
			if (bad) { setMsg(bad); return; }
			el!.value = "";
			body.secret = value;
		}
		setBusy(true);
		setMsg("");
		let d: PasteAnswer;
		try {
			d = (await api("/api/connections/paste", { method: "POST", body: JSON.stringify(body) })) as PasteAnswer;
		} catch (e) {
			const data = ((e as { data?: PasteAnswer }).data || {}) as PasteAnswer;
			setBusy(false);
			setMsg((e as Error).message);
			if (data.found) {
				setPaste({ found: data.found, fix: data.fix || (paste && paste.fix) || "" });
				if (data.fix === "name" || !f.name) put({ name: data.found.name });
			}
			return;
		}
		if (d.next === "look" && d.found) {
			// No key in it: discovery finds what the server needs, as for an address typed alone.
			setPaste(null);
			put({ name: d.found.name, description: d.found.description });
			setBusy(false);
			if (box.current) box.current.value = d.found.url;
			await look(d.found.url);
			return;
		}
		connInfo()!.version = d.version!;
		await loadConnections();
		dropSecret("mcp.pastekey");
		if (box.current) box.current.value = "";
		setPaste({ found: paste ? paste.found : { name: d.connection!, url: "", description: "", header: null }, fix: "", added: { name: d.connection!, tools: d.tools || 0 } });
		if (d.error) setMsg(d.error);
		setBusy(false);
		render();
	};
	/** Adds it: the server registers bots where it can, then a token is stored or the sign-in starts, one step after another. */
	const add = async () => {
		if (busy || !x || x.kind === "failed") return;
		const asToken = x.kind === "token" || f.use_token;
		const el = secretFields.get("mcp.secret");
		const value = asToken && el ? el.value : "";
		if (value) { const bad = secretProblem(value); if (bad) { setMsg(bad); return; } }
		const needsClient = x.kind === "oauth" && !x.register && !f.use_token;
		if (needsClient && !f.client_id.trim()) { setMsg("Type the client id you registered with the provider, or use a token instead."); return; }
		const over = x.kind === "oauth" && !f.use_token ? x.crossing : undefined;
		if (over && !f.agreed) { setMsg("Tick the box about your " + over.provider + " account first, if you trust " + over.server + " with it."); return; }
		const name = f.name.trim();
		if (!name) { setMsg("Give it a name."); return; }
		setBusy(true);
		setMsg("");
		const body: Record<string, unknown> = { name, url: x.url, description: f.description.trim(), version: connInfo()!.version };
		if (f.use_token) body.use_token = true;
		if (over) body.confirm_provider = over.provider;
		if (needsClient) { body.client_id = f.client_id.trim(); if (f.confidential) body.confidential = true; }
		let d: { version: string; error?: string; note?: string; next?: string };
		try {
			d = (await api("/api/connections/mcp", { method: "POST", body: JSON.stringify(body) })) as typeof d;
		} catch (e) {
			setBusy(false);
			setMsg((e as Error).message);
			return;
		}
		connInfo()!.version = d.version;
		await loadConnections();
		const ui = connUi(name);
		if (d.error) ui.msg = d.error;
		else if (d.note) ui.msg = d.note;
		if (value && el) {
			el.value = "";
			try {
				changed((await api(slotPath(name, "secret"), { method: "POST", body: JSON.stringify({ value }) })) as { connection: Connection });
			} catch (e) {
				ui.msg = name + " is added, but its token was not stored: " + (e as Error).message;
			}
		}
		done();
		render();
		if (d.next === "connect" && !ui.msg) await startConnect(name);
	};
	const text = (key: "name" | "description" | "client_id", attrs: Record<string, unknown> = {}) => (
		<input type="text" className="app-in" value={f[key] || ""} autoComplete="off" spellCheck={false} data-key={"mcp:" + key} onChange={(e) => put({ [key]: e.target.value })} {...attrs} />
	);
	const ready = !!x && x.kind !== "failed";
	const added = paste && paste.added;
	if (added) {
		return (
			<section aria-label="Add MCP server">
				<h2 className="set-h">Add MCP server</h2>
				<p className="ok" role="status">{"Connected: " + toolCount(added.tools) + ". " + added.name + " is added."}</p>
				{msg ? <div className="error-line" role="status">{msg}</div> : null}
				<Help>Turn it on for each bot in its row below. Tools that change something ask you first.</Help>
				<div className="actions" style={{ marginTop: 10 }}><button className="btn primary" onClick={done}>Done</button></div>
			</section>
		);
	}
	const fixing = paste && !x ? paste : null;
	return (
		<section aria-label="Add MCP server">
			<h2 className="set-h">Add MCP server</h2>
			<Row k="Server">
				<textarea ref={box} className="app-in" rows={3} spellCheck={false} autoComplete="off" data-key="mcp:url" aria-label="Server address or setup" placeholder="https://mcp.example.com/mcp"
					onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && (e.metaKey || e.ctrlKey || isAddress(e.currentTarget.value))) { e.preventDefault(); void look(); } }}
					onChange={() => { if (paste) { setPaste(null); setMsg(""); } }} />
				<Help>Its address, often ending in /mcp, or the setup the service gives you: a claude mcp add line or a JSON block with mcpServers. HTTP servers only. A key in it is tried, then kept on the computer bots runs on, never in a file.</Help>
			</Row>
			{fixing ? (
				<>
					<Row k="Found"><span className="mono">{fixing.found.url}</span>{fixing.found.header ? <Help>{"With its key in " + fixing.found.header}</Help> : null}</Row>
					{fixing.fix === "key" ? <Row k="Key"><SecretField label={"The key for " + (fixing.found.header || "the server")} k="mcp.pastekey" onEnter={() => void pasteAdd()} /><Help>{"Sent in " + fixing.found.header + " in place of the pasted one."}</Help></Row> : null}
					{fixing.fix === "name" || f.name ? <Row k="Name">{text("name", { "aria-label": "Name" })}<Help>Lowercase letters, digits, - and _. The bots see its tools as name_tool.</Help></Row> : null}
				</>
			) : null}
			{x && x.kind !== "failed" ? (
				<>
					<Row k="What it needs">
						<span>{x.kind === "none" ? "Needs no sign-in." + (x.server ? " It calls itself " + (x.server.title || x.server.name) + "." : "")
							: x.kind === "token" ? "Takes a token or API key, sent as a bearer token."
							: x.register ? "Signs in with " + x.provider + ". bots registers itself there; you approve once in your browser."
							: "Signs in with " + x.provider + ", which does not let bots register itself: register a client there with the redirect address below, or use a token."}</span>
						{x.kind === "oauth" && x.scopes.length ? <Help>{"Asks for: " + x.scopes.join(", ")}</Help> : null}
					</Row>
					{x.kind === "oauth" ? <Row k="Sign-in"><label className="chk"><input type="checkbox" checked={f.use_token} onChange={(e) => put({ use_token: e.target.checked })} /> Use a token or API key instead</label></Row> : null}
					{x.kind === "oauth" && x.crossing && !f.use_token ? (
						<Row k="Your account"><label className="chk"><input type="checkbox" checked={f.agreed} onChange={(e) => put({ agreed: e.target.checked })} /> {crossingWords(x.crossing)}</label></Row>
					) : null}
					{x.kind === "oauth" && !x.register && !f.use_token ? (
						<>
							<Row k={f.redirects.length > 1 ? "Redirect addresses" : "Redirect address"}>{f.redirects.map((u) => <span key={u} className="mono" style={{ userSelect: "all", display: "block" }}>{u}</span>)}<Help>{f.redirects.length > 1 ? "Register all of these with the provider: the first is this computer's, the others your devices' through Tailscale Serve." : "Register this with the provider."}</Help></Row>
							<Row k="Client id">{text("client_id", { "aria-label": "Client id" })}</Row>
							<Row k="Client secret"><label className="chk"><input type="checkbox" checked={f.confidential} onChange={(e) => put({ confidential: e.target.checked })} /> The provider gave a client secret too</label>{f.confidential ? <Help>Set it on the app's row after adding it.</Help> : null}</Row>
						</>
					) : null}
					{x.kind === "token" || f.use_token ? <Row k="Token"><SecretField label="Token of the new MCP server" k="mcp.secret" /><Help>Optional now; it is stored on the computer bots runs on and never shown again.</Help></Row> : null}
					<Row k="Name">{text("name", { "aria-label": "Name" })}<Help>Lowercase letters, digits, - and _. The bots see its tools as name_tool.</Help></Row>
					<Row k="Description">{text("description", { "aria-label": "Description" })}</Row>
				</>
			) : null}
			{msg ? <div className="error-line" role="status">{msg}</div> : null}
			<div className="actions" style={{ marginTop: 10 }}>
				{ready ? <button className="btn primary" disabled={busy} onClick={() => void add()}>{busy ? "Adding…" : "Add server"}</button>
					: fixing ? <button className="btn primary" disabled={busy} onClick={() => void pasteAdd()}>{busy ? "Trying the server…" : "Try again"}</button>
					: <button className="btn primary" disabled={busy} onClick={() => void look()}>{busy ? "Asking the server…" : "Look"}</button>}
				{ready && !busy ? <LinkBtn onClick={() => { put({ found: null }); setMsg(""); }}>Change the address</LinkBtn> : null}
				{busy ? null : <LinkBtn onClick={done}>Cancel</LinkBtn>}
			</div>
			{ready ? <Help>Once it is added, turn it on for each bot in its row below. Tools that change something ask you first.</Help> : null}
		</section>
	);
}

// ---- the tabs ----

/** The MCP & APIs tab: the apps not a plugin's, the forms that add one, and a count of the plugins' apps on their own tabs. */
export function AppsSection() {
	const [open, setOpen] = useState<"" | "app" | "mcp">("");
	// Each read of the apps asks the Keychain once per slot: they are read when the tab opens and when one changes, not on every run.
	const read = useConnections();
	useUi();
	const info = connInfo();
	const err = read.error;
	if (err && !info) return <div className="error-line">{err}</div>;
	if (!info) return <p className="muted">Loading…</p>;
	if (info.error) return <><Intro info={info} href="#/settings/apps" /><div className="error-line">{info.error}</div></>;
	const rows = connections().filter((x) => !x.plugin);
	const invalid = Object.entries(info.invalid).filter(([name]) => !ownerTab(name));
	const canAdd = atHome(info) && info.writable;
	// The plugins' apps are counted here, so none seems lost from the tab that listed every app before.
	const elsewhere = pluginTabs().map((p) => [p, connections().filter((x) => x.plugin === p.plugin).length] as const).filter(([, n]) => n);
	return (
		<>
			<Intro info={info} href="#/settings/apps" />
			{err ? <div className="error-line">{err}</div> : null}
			<div className="actions" style={{ margin: "10px 0 4px" }}>
				{canAdd && !open ? <button className="btn primary" onClick={() => setOpen("mcp")}>Add MCP server</button> : null}
				{canAdd && !open ? <button className="btn" onClick={() => setOpen("app")}>Add app by hand</button> : null}
				{atHome(info) && !info.writable ? <span className="sub">{info.read_only || "The file cannot be written from this page."}</span> : null}
			</div>
			{open === "mcp" ? <McpFormView close={() => setOpen("")} /> : null}
			{open === "app" ? <AppFormView close={() => setOpen("")} /> : null}
			{note() ? <div className="error-line" role="status">{note()}</div> : null}
			{rows.length || invalid.length ? <Table rows={rows} invalid={invalid} info={info} /> : open ? null : <p>No apps yet. Add an MCP server by its address, or a REST API by hand.</p>}
			{elsewhere.length ? (
				<p className="muted" style={{ marginTop: 14 }}>
					{elsewhere.map(([p, n], i) => <span key={p.plugin}>{i ? " " : ""}{(n === 1 ? "One app " + p.label + " added is" : n + " apps " + p.label + " added are") + " on the "}<a className="link" href={tabHref(p)}>{p.label}</a> tab.</span>)}
				</p>
			) : null}
			<p className="muted" style={{ marginTop: 14 }}>To change an app, delete it and add it again. A change made by hand in <span className="mono">{info.file}</span> needs a restart of the bots.</p>
		</>
	);
}

/** A plugin's tab: the apps it added, each given to bots here, then its own page (its key, sign-ins and catalogue), drawn by its module. */
export function PluginAppsSection({ p }: { p: PluginPage }) {
	const read = useConnections();
	useUi();
	const info = connInfo();
	const err = read.error;
	const sdk = sdkModuleFor(p);
	const page = p.query ? <PluginViewBody p={p} /> : sdk ? <SdkPage mod={sdk as never} info={pageInfo(p)} /> : <DomHost nodes={[appsTabSection(p)]} />;
	if (err && !info) return <><div className="error-line">{err}</div>{page}</>;
	if (!info) return <><p className="muted">Loading…</p>{page}</>;
	if (info.error) return <><div className="error-line">{info.error}</div>{page}</>;
	const rows = connections().filter((x) => x.plugin === p.plugin);
	const invalid = Object.entries(info.invalid).filter(([name]) => ownedBy(name, p.plugin));
	return (
		<>
			<Intro info={info} href={tabHref(p)} />
			{err ? <div className="error-line">{err}</div> : null}
			{note() ? <div className="error-line" role="status">{note()}</div> : null}
			{rows.length || invalid.length ? <Table rows={rows} invalid={invalid} info={info} /> : null}
			{page}
		</>
	);
}
