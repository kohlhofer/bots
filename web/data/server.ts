// What keeps the cache (web/data/cache.ts) current: soon(), which marks the queries an event touched stale and reads again those a component on
// screen shows (web/data/queries.ts), and the reads an action asks for after it changed something on the server. A page names what it reads
// with hooks; nothing here knows which page is open.
import type { QueryKey } from "@tanstack/react-query";
import { put, QK, queryClient, resetCache, S } from "./cache.ts";
import { FETCH, refresh } from "./queries.ts";
import { draft, ui } from "../state/ui.ts";
import { api } from "../lib/net.ts";
import { today } from "../lib/time.ts";
import { ownerOf } from "../lib/status.ts";
import { connState } from "../lib/conn.ts";
import type { RunFull } from "../lib/types.ts";

export { QK, queryClient, S } from "./cache.ts";
export { noteBuild } from "./queries.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/** "persona/name" -> an archived skill's text (or an error), fetched when its block is opened. */
export const archivedBody: Record<string, string> = {};

/** The owner's Pause or Resume of one persona (`id`), or of every one (null); what it changed is read again at once. */
export async function setPaused(id: string | null, on: boolean) {
	await api("/api/" + (on ? "pause" : "resume"), { method: "POST", body: JSON.stringify(id === null ? { all: true } : { persona: id }) });
	soon("personas", "status", "runs");
}

/** The owner's Unmute of a persona the failure mute holds (docs/runs.md, Failure mute). */
export async function unmute(id: string) {
	await api("/api/unmute", { method: "POST", body: JSON.stringify({ persona: id }) });
	soon("personas", "status", "runs");
}

/** The open chat marks its messages read: at once in the cache, and the persona's unread count from the server's answer. */
export async function markPersonaRead(id: string) {
	try {
		const d = await api("/api/personas/" + encodeURIComponent(id) + "/read", { method: "POST" });
		put(QK.messages, S.messages.map((m: Any) => (m.to === S.owner.id && ownerOf(m) === id && !m.done ? { ...m, done: true } : m)));
		if (typeof d.unread === "number") S.personas = S.personas.map((p: Any) => (p.id === id ? { ...p, unread: d.unread } : p));
	} catch { /* the count follows on the next refresh */ }
}

/** The runs the Runs page lists: today's, or the day it was moved to. */
export const shownRuns = (): RunFull[] => (ui.runsDate && ui.runsDate !== today() ? S.dayRuns || [] : S.runs);

// ---- reads an action asks for: the resource now, into its query; a failure stays on the query for the page to say ----

const quiet = (p: Promise<unknown>) => p.then(() => {}, () => {});
export const loadSetup = (id: string) => quiet(refresh(QK.setup(id), () => FETCH.setup(id)));
export const loadSettings = () => quiet(refresh(QK.settings, FETCH.settings));
/** The cards, now: what an answer on one changed. */
export const loadApprovals = () => quiet(refresh(QK.approvals, FETCH.approvals));
export const loadCast = () => quiet(refresh(QK.cast, FETCH.cast));
/** About you: a draft in progress keeps the version it started from, so a save over a newer file is refused. */
export const loadAbout = () => (draft.about === undefined || !S.about ? quiet(refresh(QK.about, FETCH.about)) : Promise.resolve());
/**
 * A sign-in link is done with once its app turns ready: each app not ready in `before` and ready in `after` drops its link (a Reconnect of an
 * app that stays ready keeps it). Says whether it dropped one. The controller runs it on every change of the apps, whatever read them.
 */
export function signInsDone(before: Any[], after: Any[]): boolean {
	let dropped = false;
	for (const c of after) {
		const was = before.find((x: Any) => x.name === c.name);
		if (c.status === "ready" && was && was.status !== "ready" && connState[c.name]?.url) { connState[c.name].url = ""; dropped = true; }
	}
	return dropped;
}
/** The apps (connections) and their state, now. */
export async function loadConnections() {
	const was = S.connections;
	await quiet(refresh(QK.connections, FETCH.connections));
	signInsDone(was, S.connections);
}

// ---- refresh on events, debounced ----

/** What an event's word names: the queries it makes stale. */
const STALE: Record<string, QueryKey[]> = {
	status: [QK.status], model: [QK.model], personas: [QK.personas], messages: [QK.messages], approvals: [QK.approvals], grants: [QK.grants], surfaces: [QK.surfaces], feed: [QK.feed],
	runs: [["runs"]], tx: [["tx"], ["ptx"]], decisions: [["decisions"]], sessions: [["sessions"]], feedback: [["feedback"]], outcomes: [["outcomes"], QK.review], skills: [["skills"], ["setup"]],
	settings: [QK.settings], connections: [QK.connections],
};

/** Every word soon() knows: what a reconnect after a drop reads again, since any event may have been missed. */
export const STALE_WORDS: readonly string[] = Object.keys(STALE);

/** Marks what these words name stale (all of it without any) and reads again, now, those a component on screen shows; the rest wait until shown. */
export async function load(what?: Set<string>) {
	const words = what ? [...what] : Object.keys(STALE);
	const keys = words.flatMap((w) => STALE[w] ?? []);
	await Promise.all(keys.map((k) => queryClient.invalidateQueries({ queryKey: k, refetchType: "active" }, { throwOnError: false })));
}

let pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
/** As load(), a moment later, with the words of every event in between. */
export function soon(...what: string[]) {
	for (const w of what) pending.add(w);
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		const w = pending;
		pending = new Set();
		timer = null;
		void load(w).catch(() => { /* the next event tries again */ });
	}, 400);
}

/** For tests: an empty cache, no refresh waiting, no archived skill text kept. */
export function resetForTest() {
	if (timer) clearTimeout(timer);
	pending = new Set();
	timer = null;
	resetCache();
	for (const k of Object.keys(archivedBody)) delete archivedBody[k];
}
