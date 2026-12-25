// What the page holds that is not the server's: text typed and not sent, which disclosures and clamped texts are open, the Approvals page's
// lines and ticks, the day the Runs page shows, a search's answer, the page's own build, and what each page's last load said went wrong.
// The server's data is in the query cache (web/data/server.ts); none of this is. A change here is announced with changed() (web/lib/late.ts
// redraw() calls it), and every component that reads this state subscribes with useUi(): those draw again, and nothing else does.
import { useEffect, useId, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

/** A change a component can subscribe to: bump() draws the components that use() it, before it returns. */
export function signal() {
	let version = 0;
	const subs = new Set<() => void>();
	const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
	return {
		bump() { flushSync(() => { version++; for (const f of subs) f(); }); },
		use(): number { return useSyncExternalStore(subscribe, () => version); },
	};
}
const page = signal();
/** Draws every component that reads the page's own state, before it returns: a caller reads the DOM right after (focus, scroll). */
export const changed = () => page.bump();
/** Subscribes a component to the page's own state (this module, the chat's reply, a dialog, a form's lines kept in a module). */
export const useUi = () => page.use();
const liveSignal = signal();
/** The live line changed (a run.live event): only the components that show it draw again. */
export const liveChanged = () => liveSignal.bump();
export const useLive = () => liveSignal.use();

/**
 * The page's line to the server's event stream (web/lib/events.ts): `out` with no token, `connecting` until the first stream answers, `up`
 * while it reads, `down` after it dropped, until a reconnect answers. While down the cache keeps the last status the page read, so a run it
 * said was running keeps its Stop; what needs the server to start something (Run now, Retry) is off.
 */
export type Connection = "out" | "connecting" | "up" | "down";
let conn: Connection = "out";
const connSignal = signal();
export const connection = (): Connection => conn;
export function setConnection(c: Connection) {
	if (c === conn) return;
	conn = c;
	connSignal.bump();
}
/** Subscribes a component to the connection: it draws again when the stream drops or comes back. */
export const useConnection = (): Connection => { connSignal.use(); return conn; };
/** While the stream is down, an action that would start something on the server is off. */
export const offline = () => conn === "down";

/** What is typed and not yet sent, by key: a composer's text (by persona, or "home"), a goal, a feedback note, About you. */
export const draft: Record<string, string> = {};
/** <details> left open, by key, kept across draws. */
export const opened = new Set<string>();
/** Clamped texts shown in full, by message id. */
export const expanded = new Set<string>();

export type Always = { on: boolean; free: string[]; never: Record<string, string>; /** Opened by the offer under the card, which fills it in. */ offered?: boolean };

/** The page's own lines and choices. */
export const ui = {
	/** A refusal or an outcome said over the Approvals page. */
	flash: "",
	note: "",
	/** Card id -> what is ticked under "Always allow" and not yet sent. */
	always: {} as Record<string, Always>,
	/** Card id -> the hash of the script that has been read to its end. */
	scriptSeen: {} as Record<string, string>,
	/** Card id -> an answer to it is in flight: every button of the card is off, on the Approvals page and in the chat alike. */
	answering: {} as Record<string, true>,
	/** Card id -> what its last answer said went wrong, drawn on the card itself. */
	cardError: {} as Record<string, string>,
	/** The day the Runs page shows when it is not today. */
	runsDate: "",
	/** The page's build as the first status gave it, and whether bots restarted on other page code since. */
	build: "",
	stale: false,
	/** What an action on a page said went wrong (a failed read says so through its query: web/data/queries.ts). */
	feedError: "",
	setupError: "",
	aboutError: "",
	castError: "",
	/** The provider chosen on Home's first step, for the Model form to open on; read once. */
	modelKind: "",
};

/** Files picked, dropped or pasted into a composer and not yet sent, by composer key. */
export const picked: Record<string, { file: File; thumb: string }[]> = {};
/** Composer keys with a send in flight: a draw mid-send keeps the composer off. */
export const sending = new Set<string>();

/** The answer being written and the tools running, by persona, from run.live events: a stream's state, not a query. */
export const live: Record<string, { run?: string; text: string; tools: { name: string; status: string }[] }> = {};

/**
 * What is being edited in a component's own state (a Setup or Settings form, an add-app form, a surface's typed values): the stale-build
 * reload (web/app/controller.ts) waits while anything is here, as it does for a draft. A form joins with useEditing(on) or markEditing(key, on).
 */
const editingKeys = new Set<string>();
export function markEditing(key: string, on: boolean) {
	if (on) editingKeys.add(key);
	else editingKeys.delete(key);
}
export const editing = () => editingKeys.size > 0;
/** Holds the page from reloading itself while `on`: a form open with what was typed in it. Let go when `on` turns false or the form unmounts. */
export function useEditing(on: boolean) {
	const id = "form:" + useId();
	useEffect(() => {
		if (!on) return;
		markEditing(id, true);
		return () => markEditing(id, false);
	}, [id, on]);
}

const fresh = { ...ui };
/** For tests: a page that has just started. */
export function resetForTest() {
	for (const k of Object.keys(draft)) delete draft[k];
	opened.clear();
	expanded.clear();
	Object.assign(ui, { ...fresh, always: {}, scriptSeen: {}, answering: {}, cardError: {} });
	editingKeys.clear();
	conn = "out";
	for (const k of Object.keys(live)) delete live[k];
	for (const k of Object.keys(picked)) delete picked[k];
	sending.clear();
}
