// The Tools tab of a persona's Setup: its tool switches, where its shell works, its browser, its workspace, and the apps and MCP servers it holds.
// A switch shows what the server says and is never flipped by the click itself: a tool with a sentence to read opens a confirmation under its
// row, and the rest send at once. Every answer is read back from the server.
import { useState, type ReactNode } from "react";
import { ago, api, focusOnRender, load, loadSetup, opened, plural, S, who } from "../lib/index.ts";
import { AppPanel } from "../apps/Apps.tsx";
import { startConnect } from "../apps/actions.ts";
import { appTab, atHome, canConnectHere, canSignIn, connectionStatus, connections, connInfo } from "../apps/model.ts";
import { Card, Row, Sub } from "../ui/Card.tsx";
import { useEscape } from "../ui/escape.ts";
import { render } from "../ui/rerender.ts";
import { canEditSetup, setSetupError, setupOf, type Probe, type RunsOn, type SetupData, type SetupPersona, type ToolRow as Tool, type Workspace } from "./types.ts";
import { usePersonas } from "../data/queries.ts";

/** Draws the page now, and puts the focus on an element of it after the draw. */
const redraw = (focus?: string) => { if (focus) focusOnRender(focus); render(); };
const noAnswer = (what: string) => "Bots did not answer, so this page cannot tell whether " + what + ". Reload the page to see.";
const errText = (e: unknown, what: string) => ((e as { status?: number }).status ? (e as Error).message : noAnswer(what));
const reread = (id: string) => Promise.all([loadSetup(id), load(new Set(["personas"])).catch(() => {})]);

/** A <details> of the Setup page: its title and a note in the summary, open across draws by key. */
export function SetBlock({ k, title, note, onOpen, children }: { k: string; title: string; note?: string; onOpen?(): void; children?: ReactNode }) {
	return (
		<details className="set-block" open={opened.has(k)} onToggle={(e) => { if (e.currentTarget.open) { opened.add(k); onOpen?.(); } else opened.delete(k); }}>
			<summary><span className="k">{title}</span><span className="n">{note}</span></summary>
			{children}
		</details>
	);
}

// ---- the tool switches ----

/** The personas with a tool change going: one at a time per persona, held until its reload is done, wherever on the page it was started. */
const toolBusy = new Set<string>();
export function resetForTest() { toolBusy.clear(); }

const TOOL_GROUP: Record<string, string> = { helpers: "helpers", connections: "apps", mcp: "MCP tools" };
const joinWords = (ws: string[]) => (ws.length > 1 ? ws.slice(0, -1).join(", ") + " and " + ws[ws.length - 1] : ws[0]);
// A tool the persona's one long conversation keeps off: the owner makes it start each run fresh from here, instead of asking Admin.
const ASK_FRESH = /\s*Ask Admin to make it start each run fresh first\.$/;
export const canGoFresh = (id: string, r: Tool) => !r.can && !r.on && ASK_FRESH.test(r.why || "") && canEditSetup(setupOf(id)) && setupOf(id)!.edit!.session !== "fresh";

/** A server sentence as the page shows it: the tool's id in mono where it leads, a capital where it does not, and a closing period. */
function toolSentence(w: string, tool: string): ReactNode {
	const t = /[.!?]$/.test(w) ? w : w + ".";
	return t.startsWith(tool + " ") ? <><span className="mono">{tool}</span>{t.slice(tool.length)}</> : t[0].toUpperCase() + t.slice(1);
}

type ToolState = { confirm: "" | "on" | "off"; busy: "" | "on" | "off" | "fresh"; msg: string; err: string };

function ToolSwitch({ id, r }: { id: string; r: Tool }) {
	const [st, setSt] = useState<ToolState>({ confirm: "", busy: "", msg: "", err: "" });
	const put = (p: Partial<ToolState>) => setSt((x) => ({ ...x, ...p }));
	const kid = "tool-k-" + r.tool, did = "tool-d-" + r.tool, wid = "tool-w-" + r.tool, sw = "tool-sw-" + r.tool, pid = "tool-p-" + r.tool;
	// The panel is for the change it was opened for: if the tool flipped meanwhile, it is gone.
	const open = st.confirm === (r.on ? "off" : "on");
	const fresh = canGoFresh(id, r);
	useEscape(open, 2, () => { put({ confirm: "" }); redraw(sw); });

	const send = async (want: boolean, confirm: boolean) => {
		const t = setupOf(id)?.tools;
		if (toolBusy.has(id) || st.busy || !t) return;
		toolBusy.add(id);
		put({ confirm: "", err: "", busy: want ? "on" : "off" });
		render();
		let reopen = false;
		let msg = "";
		let err = "";
		try {
			await api("/api/personas/" + encodeURIComponent(id) + "/tools", { method: "POST", body: JSON.stringify({ tool: r.tool, on: want, hash: t.hash, ...(confirm ? { confirm: true } : {}) }) });
			msg = want ? r.label + " is on for " + who(id) + " from its next run." : r.label + " is off for " + who(id) + ". A run going now can no longer call it." + (r.tool === "build" ? " A build that is queued fails with a notice; one that is running finishes." : "");
		} catch (e) {
			const x = e as { status?: number; data?: { warnings?: string[]; notes?: string[] } };
			if (x.status === 409 && x.data && (x.data.warnings || x.data.notes)) reopen = true;
			else err = errText(e, r.label + " changed");
		} finally {
			// Whatever the answer, what is shown is what the server holds now; a reload that fails leaves the row usable.
			await reread(id);
			toolBusy.delete(id);
			put({ busy: "", msg, err, confirm: reopen ? (want ? "on" : "off") : "" });
			redraw(reopen ? "tool-q-" + r.tool : sw);
		}
	};
	const goFresh = async () => {
		const c = setupOf(id);
		if (toolBusy.has(id) || st.busy || !canEditSetup(c)) return;
		toolBusy.add(id);
		put({ busy: "fresh", err: "", msg: "" });
		render();
		let msg = "";
		let err = "";
		try {
			await api("/api/personas/" + encodeURIComponent(id) + "/settings", { method: "POST", body: JSON.stringify({ hash: c.edit.hash, set: { session: "fresh" } }) });
			msg = who(id) + " now starts each run fresh, so " + r.label + " can be turned on.";
		} catch (e) {
			err = errText(e, "it was saved");
		} finally {
			await reread(id);
			toolBusy.delete(id);
			put({ busy: "", msg, err });
			redraw(sw);
		}
	};
	const click = (e: React.MouseEvent) => {
		e.preventDefault();
		if (toolBusy.has(id) || st.busy) return;
		if (r.confirm) { put({ msg: "", err: "", confirm: r.on ? "off" : "on" }); redraw("tool-q-" + r.tool); return; }
		put({ msg: "", err: "" });
		void send(!r.on, false);
	};

	// A plugin's tool says where it comes from and what its plugin declares; Bots cannot check that, and the core enforces it.
	const from = r.plugin ? "From the plugin " + r.plugin.name + " · " + (r.plugin.effect === "read" ? "says it changes nothing outside the house" : "acts outside the house") + (r.plugin.taints ? " · brings in outside text" : "") : null;
	const verb = r.on ? "Turn off " : "Turn on ";
	const sentences: [string, boolean][] = [...r.warnings.map((w) => [w, false] as [string, boolean]), ...r.notes.map((w) => [w, true] as [string, boolean])];
	return (
		<div className="set-row">
			<label className="k" id={kid} htmlFor={sw}>{r.label}</label>
			<div className="v tool-v">
				<input type="checkbox" id={sw} role="switch" {...{ switch: "" }} checked={r.on} disabled={!r.can} onChange={() => {}} onClick={click}
					aria-disabled={toolBusy.has(id) ? "true" : undefined} aria-expanded={open ? "true" : "false"} aria-controls={open ? pid : undefined}
					aria-labelledby={kid} aria-describedby={did + (r.can ? "" : " " + wid)} />
				<div className="tool-body">
					<label htmlFor={sw}><span className="tool-state">{r.on ? "On" : "Off"}</span> <span id={did}>{r.line}</span></label>{" "}<span className="muted mono">{r.tool}</span>
					{r.can ? null : <Sub id={wid}>{fresh ? (r.why || "").replace(ASK_FRESH, "") : r.why}</Sub>}
					{fresh ? (
						<div className="tool-fresh">
							<button className="btn sm" id={"tool-fresh-" + r.tool} disabled={!!st.busy} onClick={() => void goFresh()}>Start each run fresh</button>
							<span className="muted">Then it begins every run with only its memory, skills and files.</span>
						</div>
					) : null}
					{r.unavailable ? <Sub>{"On, but it cannot run here: " + r.unavailable}</Sub> : null}
					{from ? <Sub>{from}</Sub> : null}
					{st.busy ? <Sub role="status">{st.busy === "fresh" ? "Saving…" : st.busy === "on" ? "Turning on…" : "Turning off…"}</Sub>
						: st.err ? <span className="sub tone-accent" role="alert">{st.err}</span> : st.msg ? <Sub role="status">{st.msg}</Sub> : null}
					{open ? (
						<div className="confirm" id={pid} role="group" aria-label={verb + r.label} aria-describedby={sentences.map((_, i) => "tool-c-" + r.tool + "-" + i).join(" ")}>
							<p id={"tool-q-" + r.tool} tabIndex={-1}><b>{verb + r.label + " for " + who(id) + "?"}</b></p>
							{sentences.map(([w, note], i) => <p key={i} id={"tool-c-" + r.tool + "-" + i} className={note ? "muted" : undefined}>{toolSentence(w, r.tool)}</p>)}
							<div className="actions">
								<button className="btn primary" id={"tool-go-" + r.tool} onClick={() => void send(!r.on, true)}>{verb + r.label}</button>
								<button className="link" onClick={() => { put({ confirm: "" }); redraw(sw); }}>Cancel</button>
							</div>
						</div>
					) : null}
				</div>
			</div>
		</div>
	);
}

export function ToolsSection({ id, c }: { id: string; c: SetupData & { tools: NonNullable<SetupData["tools"]> } }) {
	const t = c.tools;
	if (t.fixed_note) return <Row k="Tools">{t.fixed_note}</Row>;
	if (t.blocked) return <Row k="Tools"><span className="tone-accent">{t.blocked}</span></Row>;
	const asked = usePersonas().personas.some((x) => x.id === "admin");
	const groups = joinWords(t.by_admin.map((g) => TOOL_GROUP[g.group]));
	return (
		<>
			<Row k="Always on">Messages, memory, recall, its own schedules, skills and problem record, About you proposals, and files in its work folder<Sub>Every bot has these, and they cannot be turned off.</Sub></Row>
			{t.rows.map((r) => <ToolSwitch key={r.tool} id={id} r={r} />)}
			{t.by_admin.length ? (
				<Row k={"Set by " + who("admin")}>
					{groups[0].toUpperCase() + groups.slice(1) + " are given by " + who("admin") + " on a card you approve, so they have no switch here."}
					{c.mcp_deferred ? <Sub>Its MCP tools are found with a search rather than all held.</Sub> : null}
					{asked ? <span className="acts"><a className="link" href="#/p/admin">{"Ask " + who("admin")}</a></span> : null}
				</Row>
			) : null}
		</>
	);
}

// ---- keep its notes ----

/**
 * Keep its notes without asking: a run the owner did not start alone, or one that read outside text, saves to memory at once instead of
 * holding the note on Approvals. A run that opened a web page is still held. Each note kept this way is in Activity with Undo.
 */
export function KeepNotesRow({ id, on }: { id: string; on: boolean }) {
	const [busy, setBusy] = useState(false);
	const flip = async (e: React.MouseEvent) => {
		e.preventDefault();
		if (busy) return;
		setBusy(true);
		try {
			await api("/api/personas/" + encodeURIComponent(id) + "/keep-notes", { method: "POST", body: JSON.stringify({ on: !on }) });
			setSetupError("");
		} catch (err) {
			setSetupError("Could not change it: " + (err as Error).message);
		}
		setBusy(false);
		await loadSetup(id);
		render();
	};
	return (
		<div className="set-row">
			<label className="k" htmlFor="keep-notes-sw">Keep its notes</label>
			<div className="v tool-v">
				<input type="checkbox" id="keep-notes-sw" role="switch" {...{ switch: "" }} checked={on} onChange={() => {}} onClick={(e) => void flip(e)} aria-describedby="keep-notes-d" />
				<div className="tool-body">
					<span id="keep-notes-d" className="sub">{on
						? "Its notes go into memory at once, also from scheduled runs and runs others started. Each one is in Activity, where Undo takes it out. Notes from a run that opened a web page still wait for you."
						: "Notes from scheduled runs and runs others started wait for you on Approvals, because " + who(id) + " holds tools that act outside bots."}</span>
				</div>
			</div>
		</div>
	);
}

// ---- where it works ----

const RUNS_ON_WORDS: Record<string, string> = { mac: "Directly on this Mac, in a sandbox", container: "In a throwaway container with its listed folders", workspace: "In its own workspace, which keeps its files" };
const RUNS_ON_GO: Record<string, string> = { mac: "Move to this Mac", container: "Move to a container", workspace: "Move to a workspace" };
const RUNS_ON_ASK: Record<string, string> = { mac: "’s shell on this Mac?", container: "’s shell in a container?", workspace: "’s shell in a workspace of its own?" };
const RUNS_ON_DONE: Record<string, string> = { mac: "works on this Mac", container: "works in a container", workspace: "works in its own workspace" };

/** The container system is only stopped (after a reboot): bots starts it, and the row shows what the probe then finds. */
export function StartButton({ id }: { id: string }) {
	const [starting, setStarting] = useState(false);
	const [msg, setMsg] = useState("");
	const start = async () => {
		if (starting) return;
		setStarting(true);
		setMsg("");
		try {
			const r = (await api("/api/container/start", { method: "POST", body: "{}" })) as { container?: { state?: string; why?: string } } | null;
			setMsg(r && r.container && r.container.state === "ready" ? "The container system is running." : "It did not start: " + ((r && r.container && r.container.why) || "no answer"));
		} catch (e) {
			setMsg((e as { status?: number }).status ? (e as Error).message : "Bots did not answer. Reload the page to see.");
		} finally {
			setStarting(false);
			await loadSetup(id).catch(() => {});
			render();
		}
	};
	return (
		<div className="actions">
			<button className="btn" disabled={starting} onClick={() => void start()}>{starting ? "Starting…" : "Start it"}</button>
			{msg ? <span className="sub" role="status">{msg}</span> : null}
		</div>
	);
}

const ProbeWord = ({ p }: { p: Probe }) => (p.state === "ready" ? <span className="tone-ok">Ready</span> : p.state === "checking" ? <>Checking</> : <span className="tone-accent">Not ready</span>);

/** Where its shell works: a choice never moves it by itself; it opens a confirmation under the row with the server's sentence. */
export function RunsOnRow({ id, r }: { id: string; r: RunsOn }) {
	const [pick, setPick] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState("");
	const [err, setErr] = useState("");
	const open = !!pick && pick !== r.value;
	useEscape(open, 2, () => { setPick(null); redraw("runs-on-sel"); });
	if (r.blocked) return <Row k="Where it works"><span className="tone-accent">{r.blocked}</span></Row>;
	const send = async (value: string) => {
		if (busy) return;
		setBusy(true);
		setErr("");
		try {
			await api("/api/personas/" + encodeURIComponent(id) + "/runs-on", { method: "POST", body: JSON.stringify({ value, hash: r.hash, confirm: true }) });
			setMsg(who(id) + "’s shell " + RUNS_ON_DONE[value] + " from its next command.");
		} catch (e) {
			setErr(errText(e, "it moved"));
		} finally {
			setPick(null);
			setBusy(false);
			await reread(id);
			redraw("runs-on-sel");
		}
	};
	const cs = r.container;
	return (
		<Row k="Where it works">
			<select className="app-in" id="runs-on-sel" aria-label={"Where " + who(id) + " works"} disabled={busy} value={pick || r.value}
				onChange={(e) => { setMsg(""); setErr(""); const v = e.target.value === r.value ? null : e.target.value; setPick(v); redraw(v ? "runs-on-q" : "runs-on-sel"); }}>
				{(r.offer || ["mac", "workspace", "container"]).map((v) => <option key={v} value={v}>{RUNS_ON_WORDS[v]}</option>)}
			</select>
			<Sub>Container: <ProbeWord p={cs} />{cs.state === "not_ready" ? ": " + cs.why : ""}</Sub>
			{cs.state === "not_ready" && cs.startable ? <StartButton id={id} /> : null}
			{busy ? <Sub role="status">Moving…</Sub> : err ? <span className="sub tone-accent" role="alert">{err}</span> : msg ? <Sub role="status">{msg}</Sub> : null}
			{open ? (
				<div className="confirm" role="group" aria-label={RUNS_ON_GO[pick!]} aria-describedby="runs-on-s">
					<p id="runs-on-q" tabIndex={-1}><b>{"Run " + who(id) + RUNS_ON_ASK[pick!]}</b></p>
					<p id="runs-on-s">{r.confirm[pick!]}</p>
					<div className="actions">
						<button className="btn primary" id="runs-on-go" onClick={() => void send(pick!)}>{RUNS_ON_GO[pick!]}</button>
						<button className="link" onClick={() => { setPick(null); redraw("runs-on-sel"); }}>Cancel</button>
					</div>
				</div>
			) : null}
		</Row>
	);
}

export function BrowserRow({ id, b, hasRunsOn }: { id: string; b: Probe; hasRunsOn: boolean }) {
	return (
		<Row k="Browser">
			<ProbeWord p={b} />
			{b.state === "not_ready" ? <Sub>{b.why}</Sub> : null}
			{/* The runs-on row has its own Start button; a persona with the browser and no shell gets it here. */}
			{b.state === "not_ready" && b.startable && !hasRunsOn ? <StartButton id={id} /> : null}
			{b.state === "ready" && b.check ? <Sub>{"Steps that could send or change something are checked by " + b.check.model + " (thinking " + b.check.level + "), the model every bot uses. It reads your words, the persona.md and the step as the browser read it: the control's label, the form's fields and where it goes, never the rest of the page. A form your words do not cover can be put to you on Approvals, with exactly what it sends."}</Sub> : null}
		</Row>
	);
}

// ---- its workspace ----

const WS_FIELDS: [keyof Workspace["settings"], string, number][] = [["cpus", "CPUs", 1], ["memory_gb", "Memory (GB)", 1], ["disk_gb", "Disk (GB)", 1], ["idle_hours", "Stops after idle (hours)", 0.25]];
const gb = (bytes: number) => (bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + " GB" : Math.max(1, Math.round(bytes / 1024 ** 2)) + " MB");

/** Its workspace: whether it runs, what its files take, its background commands and shared ports, what it may use, and Stop and Delete. */
export function WorkspaceCard({ id, w }: { id: string; w: Workspace }) {
	const [form, setForm] = useState<Workspace["settings"] | null>(null);
	const [busy, setBusy] = useState(false);
	const [msg, setMsg] = useState("");
	const [err, setErr] = useState("");
	const f = form ?? w.settings;
	const put = (p: Partial<Workspace["settings"]>) => setForm({ ...f, ...p });
	// Every change is one POST to /workspace; the card is read back from the server after it.
	const send = async (body: Record<string, unknown>, done?: string) => {
		if (busy) return;
		setBusy(true);
		setErr("");
		setMsg("");
		try {
			const r = (await api("/api/personas/" + encodeURIComponent(id) + "/workspace", { method: "POST", body: JSON.stringify(body) })) as { note?: string } | null;
			setMsg(done || (r && r.note) || "Done.");
			if (body.action === "settings") setForm(null);
		} catch (e) {
			setErr(errText(e, "it changed"));
		} finally {
			setBusy(false);
			await loadSetup(id).catch(() => {});
			render();
		}
	};
	const v = w.volume;
	const files = !v.exists ? "None yet: they are made at its first command" : v.used_bytes !== undefined ? gb(v.used_bytes) + " used of " + (v.size_gb ?? w.settings.disk_gb) + " GB" : "Made";
	return (
		<Card title="Workspace" aside={w.running ? <span className="tone-ok">Running</span> : "Stopped"}>
			<Row k="Its files">
				{files}
				{w.disk_pending ? <Sub>The disk setting applies when its files are deleted and made again.</Sub> : null}
				{v.exists ? (
					<div className="actions">
						{w.running ? <button className="btn" disabled={busy} onClick={() => void send({ action: "stop" }, who(id) + "’s workspace is stopped. Its files stay.")}>Stop now</button> : null}
						<button className="btn" disabled={busy} onClick={() => {
							const t = prompt("This removes everything in " + who(id) + "’s workspace: its clones, installed packages and builds. Type " + id + " to delete them.");
							if (t !== null) void send({ action: "delete", confirm: t.trim() }, who(id) + "’s workspace files are deleted.");
						}}>Delete its files</button>
					</div>
				) : null}
			</Row>
			{w.jobs.length ? <Row k="Running in the background">{w.jobs.map((j, i) => <div key={i}><span className="mono">{j.command}</span><Sub>{"since " + ago(j.started)}</Sub></div>)}</Row> : null}
			{w.ports.length ? (
				<Row k="Open on this Mac">
					{w.ports.map((p) => (
						<div key={p.port}>
							<a href={p.url} target="_blank" rel="noopener noreferrer">{p.url}</a><Sub>{"its port " + p.port + ", since " + ago(p.since)}</Sub>{" "}
							<button className="link" disabled={busy} onClick={() => void send({ action: "unshare", port: p.port }, "Port " + p.port + " is closed.")}>Close</button>
						</div>
					))}
				</Row>
			) : null}
			<Row k="It may use">
				<div className="ws-fields">
					{WS_FIELDS.map(([k, label, step]) => (
						<label key={k} className="ws-field">
							<span className="sub">{label}</span>
							<input type="number" className="app-in" min={w.bounds[k][0]} max={w.bounds[k][1]} step={step} value={String(f[k] ?? "")} data-key={"ws:" + id + ":" + k} aria-label={label} onChange={(e) => put({ [k]: Number(e.target.value) })} />
						</label>
					))}
				</div>
				<label className="ws-check"><input type="checkbox" checked={f.web !== false} data-key={"ws:" + id + ":web"} onChange={(e) => put({ web: e.target.checked })} /> Reaches any public website</label>
				<Sub>When off, every command reaches only the sites listed for it and the package registries, so it cannot send its files anywhere else.</Sub>
				<label className="ws-check"><input type="checkbox" checked={!!f.registries} data-key={"ws:" + id + ":registries"} onChange={(e) => put({ registries: e.target.checked })} /> Package registries stay reachable after it reads untrusted text</label>
				<Sub>npm, PyPI, conda-forge, crates.io, Go, RubyGems and Maven. They serve packages by name; nothing sent there comes back to whoever wrote the text.</Sub>
				<div className="actions"><button className="btn primary" disabled={busy} onClick={() => void send({ action: "settings", settings: f })}>{busy ? "Saving…" : "Save"}</button></div>
			</Row>
			{err ? <div className="error-line" role="alert">{err}</div> : msg ? <Sub role="status">{msg}</Sub> : null}
		</Card>
	);
}

// ---- the apps and MCP servers it holds ----

/**
 * One row per connection it holds (its REST grants and its MCP servers that are connections): its state in the words the apps tabs use, what
 * it may do with it, Connect where consent is due, and the way to the Settings tab that lists it.
 */
export function ConnectionRows({ c }: { c: SetupData }) {
	const names = [...new Set([...c.connections.map((x) => x.connection), ...c.mcp.map((m) => m.entry.split("/")[0])])];
	const listed = new Map(connections().map((x) => [x.name, x]));
	const info = connInfo() || { invalid: {}, local: false, here: false } as never;
	const invalid: Record<string, string> = (info as { invalid?: Record<string, string> }).invalid || {};
	return (
		<>
			{names.filter((n) => listed.has(n) || invalid[n] || c.connections.some((x) => x.connection === n)).map((n) => {
				const x = listed.get(n);
				const ops = c.connections.filter((o) => o.connection === n);
				const reads = ops.filter((o) => !o.write).map((o) => o.operation);
				const asksFor = ops.filter((o) => o.write).map((o) => o.operation);
				const state = x ? connectionStatus(x) : { text: invalid[n] ? "Invalid: " + invalid[n] : "Not usable: its definition is missing", tone: "accent" };
				const can = !!x && canSignIn(x);
				const here = !can || canConnectHere(x!, info);
				const [href, tab] = appTab(n);
				return (
					<div key={n}>
						<Row k="Connection">
							<span className="mono">{n}</span>{" · "}<span className={"tone-" + state.tone}>{state.text}</span>
							{reads.length ? <Sub>{"Reads: " + reads.join(", ")}</Sub> : null}
							{asksFor.length ? <Sub>{"Asks you first: " + asksFor.join(", ")}</Sub> : null}
							{can && !here ? <Sub>Connect from the computer bots runs on or your own device on its tailnet: its sign-in comes back to one of those.</Sub> : null}
							<span className="acts">
								{can && here ? <button className="link" onClick={() => void startConnect(n)}>{x!.status === "ready" ? "Reconnect" : "Connect"}</button> : null}
								<a className="link" href={href}>{tab}</a>
							</span>
						</Row>
						{x ? <AppPanel x={x} info={info} /> : null}
					</div>
				);
			})}
		</>
	);
}

/** The MCP tools it holds, one closed disclosure per server: the count in the summary, the names by what they may do inside. */
export function McpBlocks({ id, c }: { id: string; c: SetupData }) {
	const asks = c.session === "fresh" ? "asks you first, unless you started the run" : "asks you first";
	const by = new Map<string, (SetupData["mcp"][number] & { tool: string })[]>();
	for (const m of c.mcp) {
		const [server, ...rest] = m.entry.split("/");
		if (!by.has(server)) by.set(server, []);
		by.get(server)!.push({ ...m, tool: rest.join("/") });
	}
	const names = (list: { tool: string }[]) => <span className="mono">{list.map((m) => m.tool).join(", ")}</span>;
	const cap = (t: string) => t[0].toUpperCase() + t.slice(1);
	return (
		<>
			{[...by].map(([server, list]) => {
				// A pattern keeps its own row, because what it matches can change.
				const exact = list.filter((m) => !m.tool.includes("*"));
				const patterns = list.filter((m) => m.tool.includes("*"));
				const reads = exact.filter((m) => !m.gated);
				const gated = exact.filter((m) => m.gated);
				const note = [exact.length ? plural(exact.length, "tool") : "", reads.length && gated.length ? reads.length + " read only, " + gated.length + " ask you first" : reads.length ? "read only" : gated.length ? "each asks you first" : "", patterns.length ? plural(patterns.length, "pattern") : ""].filter(Boolean).join(" · ");
				return (
					<SetBlock key={server} k={"setup:" + id + ":mcp:" + server} title={"MCP tools: " + server} note={note}>
						{reads.length ? <Row k="Reads only">{names(reads)}</Row> : null}
						{gated.length ? <Row k={cap(asks)}>{names(gated)}</Row> : null}
						{patterns.map((m) => (
							<Row key={m.tool} k={<span className="mono">{m.tool}</span>}>
								{!m.matches ? "Cannot list its matches: the server is not connected" : m.matches.length ? "Any tool the server adds later " + asks + ". Matches now:" : "Matches nothing now; any tool the server adds later " + asks}
								{(m.matches || []).map((t) => <Sub key={t.tool} nest>{t.tool + ": " + (t.gated ? asks : "reads only")}</Sub>)}
							</Row>
						))}
					</SetBlock>
				);
			})}
		</>
	);
}

/** The Tools tab's cards. */
export function ToolsTab({ id, p, c }: { id: string; p: SetupPersona; c: SetupData | undefined }) {
	const toolsText = p.bots.tools.length ? p.bots.tools.join(", ") : "Memory, skills, files and messages";
	const apps = c ? c.mcp.length || c.connections.length : 0;
	return (
		<>
			<Card title="Tools">
				{c && c.tools ? <ToolsSection id={id} c={c as SetupData & { tools: NonNullable<SetupData["tools"]> }} /> : <Row k="Tools">{toolsText}{c && c.mcp_deferred ? <Sub>Finds its MCP tools with a search rather than holding them all</Sub> : null}</Row>}
				{p.bots.workers ? <Row k="Helpers">{"Can start " + plural(p.bots.workers.daily, "helper") + " a day"}</Row> : null}
			</Card>
			{c && (c.browser || c.runs_on) ? (
				<Card title="Where it works">
					{c.runs_on ? <RunsOnRow id={id} r={c.runs_on} /> : null}
					{c.browser ? <BrowserRow id={id} b={c.browser} hasRunsOn={!!c.runs_on} /> : null}
				</Card>
			) : null}
			{c && c.workspace ? <WorkspaceCard id={id} w={c.workspace} /> : null}
			{c && apps ? <Card title="Apps and MCP servers"><McpBlocks id={id} c={c} /><ConnectionRows c={c} /></Card> : null}
		</>
	);
}

export { atHome };
