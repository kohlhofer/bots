// State in plain words: who owes a reply, what a persona is doing, a run's status, and the small helpers those use.
import { S } from "../data/cache.ts";
import { isPersona, who } from "./people.ts";
import { clock, soonAt } from "./time.ts";
import { capHolds } from "./spend.ts";
import type { Message, Persona, PersonaState, Run, Status, Task } from "./types.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

// One read state: a message is unread while it is in the owner's inbox. Opening a persona's chat reads what it sent and the notices about
// it; a notice about no persona is read by its Dismiss on Home, and leaving that page reads nothing.
export const canReply = (m: Message) => m.from !== "bots" && m.from !== S.owner.id && !m.from.startsWith("worker:");
export const ownerOf = (m: Message): string | null => {
	const id = m.from === "bots" ? m.about : canReply(m) ? m.from : null;
	return id && isPersona(id) ? id : null;
};
/** What the owner has not read: his inbox, but for a persona's answers in an agent's thread he has not joined (src/unread.ts), which the chat still shows. */
export const unreadMessages = (): Message[] => (S.messages as Message[]).filter((m) => m.to === S.owner.id && !m.done && !m.agent_thread);
/** The runtime's note that a run did not succeed: its id is `run-failed-<run id>`. */
export const FAILED_PREFIX = "run-failed-";
export const isFailedNotice = (m: Message) => m.from === "bots" && m.id.startsWith(FAILED_PREFIX);
// The system's notice that no model answers: while the health banner says the same, it is not also a notice.
const isModelNotice = (m: Message) => m.from === "bots" && /^model-(none|down)-/.test(m.id);
const bannerShown = () => !!S.status && S.status.model === "unreachable";
/** What Home's Notices group lists and the rail's Home row counts: unread notices from Bots itself about no persona. */
export const unreadNotices = () => unreadMessages().filter((m) => m.from === "bots" && !isFailedNotice(m) && !ownerOf(m) && !(isModelNotice(m) && bannerShown()));
export const unreadFailures = () => unreadMessages().filter(isFailedNotice);

/** The running run of a persona, from the status and today's records. */
export function runningRun(id: string): Run | null {
	const st = S.status as Any;
	const a = st && st.running.find((x: Any) => x.persona === id);
	if (!a) return null;
	return (S.runs as Run[]).find((r) => r.id === a.run) || ({ id: a.run, persona: id, status: "running", started: null, triggers: [], consumed: [] } as unknown as Run);
}
export function runsPaused() {
	const st = S.status as Status | null;
	return !!st && st.model === "unreachable";
}
/** What the page says of a model that is not answering: its title, the health line and why. */
export function modelWords(st: Status) {
	const none = st.model_configured === false;
	const ready = /^(no model key|the model's server (does not list|answered|refused))/.test(st.model_error || "");
	const title = none ? "No model yet" : ready ? "Model not ready" : "Model unreachable";
	const why = none ? "Choose the model your bots think with. Messages wait until then." : st.model_error || "";
	return { title, line: title + " · runs wait", why };
}
export const TRIGGER: Record<string, string> = { alex: "your message", message: "a message", cron: "its schedule", manual: "Run now", worker: "a brief", reflect: "its weekly review" };

/** The plugin work a run is on: its batch has a plugin's message from bots whose data names it; `href` is the plugin's page at that id. */
export function runTask(r: Run | null): Task | null {
	if (!r || (r.triggers || [])[0] !== "message") return null;
	const m = (S.messages as Any[]).find((x) => (r.consumed || []).includes(x.id) && x.from === "bots" && x.plugin && x.data && typeof x.data.id === "string");
	if (!m) return null;
	const page = ((S.pages || []) as Any[]).find((p) => p.plugin === m.plugin && (!p.place || p.place === "sidebar"));
	const d = m.data;
	return {
		id: d.id,
		title: typeof d.title === "string" ? d.title : null,
		verb: typeof d.verb === "string" ? d.verb : "working on",
		what: typeof d.what === "string" ? d.what : "item",
		href: page ? (page.alias ? "#/" + page.alias : "#/plugin/" + page.plugin + "/" + page.id) + "/" + encodeURIComponent(d.id) : undefined,
		label: page ? page.label : undefined,
	};
}
export const taskVerb = (task: Task) => task.verb + " ";
export const taskName = (task: Task) => (task.title ? "the " + task.what + " “" + task.title + "”" : (/^[aeiou]/i.test(task.what) ? "an " : "a ") + task.what);
export function workingOn(r: Run | null): string {
	if (!r) return "working";
	if (r.goal) return "on its goal, round " + r.goal.round + " of " + r.goal.of;
	const t = (r.triggers || [])[0];
	if (t === "alex") return "working on your message";
	const task = runTask(r);
	if (task) return taskVerb(task) + taskName(task);
	if (t === "message") {
		const m = (S.messages as Message[]).find((x) => (r.consumed || []).includes(x.id) && x.from !== "bots");
		return m ? (m.from === S.owner.id ? "working on your message" : "working on " + who(m.from) + "’s message") : "working on a message";
	}
	if (t === "cron") return "on its scheduled run";
	if (t === "manual") return "working (you pressed Run now)";
	if (t === "reflect") return "on its weekly review";
	return "working";
}
/** Since when the owner's pause holds a persona, its own or the house's (Pause on its page, Pause all on Home), or null. */
export function pausedByOwner(p: Persona): string | null {
	return S.housePaused || p.owner_paused || null;
}
/** The failure mute in the state line: the house's own hold, apart from the owner's pause and the rate's (docs/runs.md, Failure mute). */
export const MUTED_WORDS = "muted after 5 failures in an hour";
export function stateOf(p: Persona & { bots?: unknown }): PersonaState {
	if (S.errors[p.id] && !p.bots) return { text: "persona.md has an error", hot: true };
	if (p.running) return { text: workingOn(runningRun(p.id)), hot: true, busy: true };
	if (pausedByOwner(p)) return { text: S.housePaused ? "paused, with every bot" : "paused by you", hot: true };
	if (p.pending) return runsPaused() ? { text: "waiting for the model", hot: true } : capHolds(S.spend, p) ? { text: "waiting: the token cap is reached", hot: true } : { text: "about to start" };
	if (p.muted) return { text: MUTED_WORDS, hot: true };
	if (p.paused) return { text: "paused until " + clock(new Date(p.paused)), hot: true };
	if (p.spend?.level === "reached") return { text: "used its tokens for today", hot: true };
	if (p.next_fire) return { text: "next run " + soonAt(p.next_fire) };
	return { text: "idle" };
}
/** The house's mood, which the swarm at the top of the rail shows: a bot needs the owner (a card waits or a bot has news), or some
 * bot is working, or all is quiet. `busy` says whether a bot works too, since the swarm keeps swirling while the blob waves. */
export function houseMood(): { mood: "needs" | "busy" | "quiet"; busy: boolean } {
	const ps = S.personas as Persona[];
	const busy = ps.some((p) => p.running);
	const needs = (S.approvals as Any[]).some(needsApproval) || ps.some((p) => p.unread > 0 || !!p.muted);
	return { mood: needs ? "needs" : busy ? "busy" : "quiet", busy };
}
/** What a persona's figure shows (web/ui/Bot.tsx), most pressing first: broken, waiting on the owner, working, news, paused, idle.
 * `awake` is no state of the persona: it is the still face beside something it said or did, eyes open, since a message is not a nap. */
export type BotState = "failed" | "waiting" | "working" | "unread" | "asleep" | "idle" | "awake";
export function faceOf(p: Persona & { bots?: unknown }, unread = p.unread): BotState {
	if (S.errors[p.id] && !p.bots) return "failed";
	if ((S.approvals as Any[]).some((a) => a.persona === p.id && needsApproval(a))) return "waiting";
	if (p.running) return "working";
	if (unread > 0) return "unread";
	if (p.paused || p.muted || pausedByOwner(p)) return "asleep";
	return "idle";
}
const STATUS: Record<string, string> = { running: "running", succeeded: "finished", failed: "failed", timeout: "timed out", interrupted: "interrupted", stopped: "stopped", context_full: "context full" };
export const statusWord = (s: string) => STATUS[s] || s;
/** A run's status as the Runs page and a run's bar show it: a run that stopped with its context full but kept work is partway. */
export const runStatus = (r: { status: string; context_stopped?: boolean }) => (r.status === "succeeded" && r.context_stopped ? { text: "stopped partway (context full)", cls: "status-partial" } : { text: statusWord(r.status), cls: "status-" + r.status });
/** Whose run it is: a worker's and a build's belong to the persona that started them. */
export const runOwner = (r: Any): string => (r.worker ? r.worker.parent : r.build && r.build.persona ? r.build.persona : r.persona);
export function runWho(r: Any): string { return r.worker ? who(r.worker.parent) + "’s worker" : r.build && r.build.persona ? who(r.build.persona) + "’s build" : who(r.persona); }
export function firstLine(s: string | null | undefined) { return (s || "").split("\n").map((x) => x.trim()).find(Boolean) || ""; }
/** A text's first line as plain words, for a one-line preview: no quote bar, callout, heading, bullet, bold or link marks. */
export function plainLine(s: string | null | undefined) {
	const bare = (s || "").split("\n").filter((l) => !/^\s*(```|\|?\s*:?-{3,})/.test(l)).map((l) => l.replace(/^\s*(?:>\s*)*(?:\[![\w-]+\][+-]?\s*)?(?:#{1,6}\s+|[-*•]\s+)?/, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\[([^[\]]+)\]\([^()\s]*\)/g, "$1").trim());
	return bare.find(Boolean) || "";
}
export const plural = (n: number, one: string, many?: string) => n + " " + (n === 1 ? one : many || one + "s");
const KIND: Record<string, string> = { goal: "goal", question: "asks you", notice: "notice", "worker-report": "worker report", "build-report": "build report", "workspace-job": "background command", schedule: "schedule", feedback: "feedback", job: "script output", voice: "asked by voice" };
/** What kind of message it is, in a few words, or nothing: a request an agent passed on over MCP names the agent. */
export const kindLabel = (m: Message & { voice?: { agent?: unknown; channel?: unknown } }) => ((m.kind === "voice" || m.kind === "relay") && m.voice && typeof m.voice.agent === "string" ? (m.voice.channel === true ? "asked through " : "asked by ") + m.voice.agent : m.agent_thread && m.kind === "message" ? "for " + m.agent_thread : KIND[m.kind ?? ""]);
/** What counts as waiting on the owner: a browser card already sent waits for a persona, not the owner. */
export function needsApproval(a: { kind?: string; state?: string }) { return !(a.kind === "browser" && a.state !== "waiting" && a.state !== "later"); }
/** The number of things that need the owner, the one count the page shows (Home's place, the tab's title) and GET /api/status gives as
 * `needs_you`: the cards that wait, the open questions, and what a plugin with a section on Home holds for him (a blocked task). */
export function needsYou(): number {
	const pages = (S.pages || []) as Any[];
	const held = pages.filter((p) => p.badge && countedOnHome(p)).reduce((n, p) => n + p.badge, 0);
	return (S.approvals as Any[]).filter(needsApproval).length + S.surfaces.length + held;
}
/** Whether what waits on a plugin's page is listed on Home too, so its place in the rail shows no second number. */
export const countedOnHome = (p: { plugin: string; place?: string }) => (!p.place || p.place === "sidebar") && ((S.pages || []) as Any[]).some((q) => q.plugin === p.plugin && q.place === "home");
/** A count of tokens as the bar shows it: 12k. */
export const kTokens = (n: number) => (n < 1000 ? String(n) : Math.round(n / 1000) + "k");
