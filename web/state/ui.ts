// What the page holds that is not the server's: text typed and not sent, which disclosures and clamped texts are open, the Approvals page's
// lines and ticks, the day the Runs page shows, a search's answer, the page's own build, and what each page's last load said went wrong.
// The server's data is in the query cache (web/data/server.ts); none of this is. A change here is announced with changed() (web/lib/late.ts
// redraw() calls it), and every component that reads this state subscribes with useUi(): those draw again, and nothing else does.
import { useSyncExternalStore } from "react";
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

/** What is typed and not yet sent, by key: a composer's text (by persona, or "home"), a goal, a feedback note, About you. */
export const draft: Record<string, string> = {};
/** <details> left open, by key, kept across draws. */
export const opened = new Set<string>();
/** Clamped texts shown in full, by message id. */
export const expanded = new Set<string>();

export type Always = { on: boolean; free: string[]; never: Record<string, string> };

/** The page's own lines and choices. */
export const ui = {
	/** A refusal or an outcome said over the Approvals page. */
	flash: "",
	note: "",
	/** Card id -> what is ticked under "Always allow" and not yet sent. */
	always: {} as Record<string, Always>,
	/** Card id -> the hash of the script that has been read to its end. */
	scriptSeen: {} as Record<string, string>,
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
};

/** Files picked, dropped or pasted into a composer and not yet sent, by composer key. */
export const picked: Record<string, { file: File; thumb: string }[]> = {};
/** Composer keys with a send in flight: a draw mid-send keeps the composer off. */
export const sending = new Set<string>();

/** The answer being written and the tools running, by persona, from run.live events: a stream's state, not a query. */
export const live: Record<string, { run?: string; text: string; tools: { name: string; status: string }[] }> = {};

const fresh = { ...ui };
/** For tests: a page that has just started. */
export function resetForTest() {
	for (const k of Object.keys(draft)) delete draft[k];
	opened.clear();
	expanded.clear();
	Object.assign(ui, { ...fresh, always: {}, scriptSeen: {} });
	for (const k of Object.keys(live)) delete live[k];
	for (const k of Object.keys(picked)) delete picked[k];
	sending.clear();
}
