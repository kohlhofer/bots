// The server's event stream, what each event makes stale, and forget(), which drops the token and stops the stream.
import { queryClient, S } from "../data/cache.ts";
import { archivedBody, soon, STALE_WORDS } from "../data/server.ts";
import { connection, live, liveChanged, setConnection } from "../state/ui.ts";
import { clearSecretFields } from "./conn.ts";
import { rerender as render } from "./late.ts";
import { setToken, token, TOKEN_KEY } from "./net.ts";
import { keepBottom, route, toBottom } from "./router.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export function forget() {
	setToken("");
	clearSecretFields();
	streamGen++; // the running event loop stops after its next read
	if (streamReader) { streamReader.cancel().catch(() => {}); streamReader = null; }
	try { localStorage.removeItem(TOKEN_KEY); } catch { /* no storage */ }
	setConnection("out");
	render();
}

const onFeed = () => (route().view === "feed" ? ["feed"] : []);

// A plugin's own event (`<plugin>.<type>`) goes to its pages (web/plugins/host.ts), and the rail's badges are read again.
let toPlugins: (ev: Any) => void = () => {};
export function setPluginEvents(fn: (ev: Any) => void) { toPlugins = fn; }
const pluginOf = (type: string) => { const dot = type.indexOf("."); return dot > 0 && ((S.pages || []) as Any[]).some((p) => p.plugin === type.slice(0, dot)) ? type.slice(0, dot) : null; };

export function onEvent(ev: Any) {
	if (ev.source !== "bots") return;
	if (pluginOf(ev.type)) { soon("personas"); toPlugins(ev); return; }
	if (ev.type.startsWith("run.")) soon("status", "personas", "runs", "tx", "decisions", "approvals", ...onFeed());
	// Only mail to the owner moves a badge; the conversation open in this tab already marked its own read.
	if (ev.type === "message.created") soon("messages", "surfaces", ...(ev.data && ev.data.to === S.owner.id ? ["personas"] : []), ...onFeed());
	if (ev.type === "surface.changed") soon("messages", "surfaces");
	if (ev.type === "messages.read" && !(route().view === "persona" && route().id === ev.persona)) soon("messages", "personas");
	if (ev.type.startsWith("approval.")) soon("approvals", "status", "decisions");
	if (ev.type === "grant.changed") soon("grants", "decisions", ...onFeed());
	if (ev.type === "receipt.changed") soon("messages", "decisions", ...onFeed());
	if (ev.type === "schedule.changed") soon("personas");
	if (ev.type === "personas.changed") soon("personas", "status", "settings", ...onFeed());
	if (ev.type === "model.changed") soon("status", "model", "settings");
	if (ev.type === "connection.changed") soon("connections");
	if (ev.type === "session.changed") soon("personas", "sessions", "runs");
	if (ev.type === "feedback.added") soon("feedback");
	if (ev.type === "problem.changed") soon("skills");
	if (ev.type === "skill.changed") { for (const k of Object.keys(archivedBody)) delete archivedBody[k]; soon("skills", ...onFeed()); }
	if (ev.type === "memory.changed") soon(...onFeed());
	if (ev.type === "reflect.skipped") soon("messages", "outcomes", ...onFeed());
	if (ev.type === "run.started") soon("outcomes");
	if (ev.type === "run.started" && ev.persona) { live[ev.persona] = { run: ev.run, text: "", tools: [] }; liveChanged(); }
	if (ev.type === "run.finished") { soon("messages", "outcomes"); if (ev.persona) { delete live[ev.persona]; liveChanged(); } }
	if (ev.type === "run.live") onLive(ev);
}

/** The answer being written and the tools running: drawn by the chat and the run that show it (useLive), the chat kept at its end when it was there. */
function onLive(ev: Any) {
	const d = ev.data || {};
	if (!ev.persona) return;
	const stick = keepBottom();
	live[ev.persona] = { run: ev.run, text: d.text || "", tools: d.tools || [] };
	liveChanged();
	if (stick) toBottom();
}

// Each call is a generation: forget() or a newer stream() makes an older loop stop after its next read.
let streamGen = 0;
let streamReader: ReadableStreamDefaultReader<string> | null = null;
export async function stream() {
	const gen = ++streamGen;
	if (connection() !== "down") setConnection("connecting");
	for (;;) {
		if (!token || gen !== streamGen) return;
		try {
			const res = await fetch("/api/events", { headers: { Authorization: "Bearer " + token } });
			if (gen !== streamGen) return;
			if (res.status === 401) { forget(); return; }
			if (!res.ok || !res.body) throw new Error("events " + res.status);
			const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
			streamReader = reader;
			let buf = "";
			const back = connection() === "down";
			setConnection("up");
			if (back) {
				// Back after a drop: any event may have been missed meanwhile, so every query is stale, and a live line whose run.finished
				// was lost goes (a run still going sends its next run.live within a second).
				for (const k of Object.keys(live)) delete live[k];
				liveChanged();
				soon(...STALE_WORDS);
				void queryClient.invalidateQueries({ queryKey: ["pquery"] });
			} else soon("status", "personas", "messages", "approvals", "runs", "outcomes", "sessions", "feedback", "skills", "connections", ...onFeed());
			for (;;) {
				const { value, done } = await reader.read();
				if (gen !== streamGen) return;
				if (done) break;
				buf += value;
				let i;
				while ((i = buf.indexOf("\n\n")) >= 0) {
					const frame = buf.slice(0, i);
					buf = buf.slice(i + 2);
					const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
					if (data) { try { onEvent(JSON.parse(data)); } catch { /* a frame that is not JSON */ } }
				}
			}
		} catch { /* down: retried below */ }
		if (gen !== streamGen) return;
		// Down and retrying: the foot says so, and the last status stays (a running run keeps its Stop); the reconnect reads everything again.
		setConnection("down");
		await new Promise((r) => setTimeout(r, 3000));
	}
}

/** For tests: the stream stops after its next read and none is held. */
export function resetForTest() { streamGen++; streamReader = null; }
