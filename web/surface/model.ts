// A question with buttons or a form a persona made (docs/surfaces.md): the A2UI v1.0 message the server stored, read; what the owner typed and
// has not sent; and the press, held 4 seconds with an Undo, then sent. The drawing is Surface.tsx.
import { api, soon } from "../lib/index.ts";
import { render } from "../ui/rerender.ts";
import { markEditing } from "../state/ui.ts";

/** A surface as GET /api/messages carries it on a message (`surface_view`). */
export type SurfaceView = {
	id: string;
	persona: string;
	kind: "choice" | "form";
	state: "open" | "answered" | "expired" | "closed" | "gone";
	rev: number;
	expires: string;
	origin?: { browsed?: boolean; tainted?: boolean; by?: string };
	actions?: { component: string; at: string; values?: Record<string, string | string[]> }[];
	a2ui?: { createSurface?: { components?: unknown[]; dataModel?: unknown } };
};
export type Component = { id: string; component: string; children?: string[]; child?: string; text?: string; variant?: string; label?: string; value?: { "@path"?: string }; options?: { label: string; value: string }[]; action?: { event?: { name?: string } }; "@checks"?: { condition?: { "@call"?: string } }[] };
export type Model = { byId: Map<string, Component>; dm: Record<string, unknown> };
export type Input = { id: string; key: string; label: string; required: boolean; type: "text" | "number" | "date" | "choice"; options: { label: string; value: string }[] };
export type Values = Record<string, string | string[]>;
type Hold = { label: string; component: string; view: SurfaceView; timer: ReturnType<typeof setTimeout> };
export type Draft = { values: Values; errors: Record<string, string>; busy: boolean; note: string; hold: Hold | null };

/** What the owner typed and has not sent, by surface id. It outlives the component, so a draw of the chat (or leaving it and coming back) keeps it. */
const drafts = new Map<string, Draft>();
/** For tests: nothing typed. */
export function resetForTest() {
	for (const d of drafts.values()) if (d.hold) clearTimeout(d.hold.timer);
	drafts.clear();
}

export const CAPS = { depth: 12, nodes: 200 };
const NUMBER = /^-?\d{1,15}(\.\d{1,6})?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A web address: the server refuses one in a surface, so this only holds if a file was changed by hand. Such text is shown plain, never a link. */
export const URLISH = /[a-z][a-z0-9+.-]*:\/\/|\bwww\./i;

// ---- what is said aloud: two regions that stay outside the root React draws, so a screen reader hears a change of their words ----
function region(urgent: boolean) {
	const id = urgent ? "sf-live-alert" : "sf-live-status";
	let el = document.getElementById(id);
	if (!el) {
		el = document.createElement("div");
		el.id = id;
		el.className = "sr-only";
		el.setAttribute("role", urgent ? "alert" : "status");
		document.body.append(el);
	}
	return el;
}
/** Progress and the answer are polite; a refusal is an alert. Cleared first, so the same words said twice are heard twice; the other region's old words go. */
function say(text: string, urgent = false) {
	region(!urgent).textContent = "";
	const el = region(urgent);
	el.textContent = "";
	el.textContent = text;
}
const focus = (id: string) => document.getElementById(id)?.focus();

// ---- the message, read: components by id, the inputs in order ----
export function modelOf(view: SurfaceView | null | undefined): Model | null {
	const cs = view && view.a2ui && view.a2ui.createSurface;
	if (!cs || !Array.isArray(cs.components)) return null;
	const byId = new Map<string, Component>();
	for (const c of cs.components) if (c && typeof c === "object" && typeof (c as Component).id === "string") byId.set((c as Component).id, c as Component);
	if (!byId.has("root")) return null;
	return { byId, dm: cs.dataModel && typeof cs.dataModel === "object" ? (cs.dataModel as Record<string, unknown>) : {} };
}
export const textOf = (model: Model, id: string | undefined) => {
	const c = id ? model.byId.get(id) : undefined;
	return c && typeof c.text === "string" ? c.text : "";
};
const required = (c: Component) => (c["@checks"] || []).some((k) => k && k.condition && k.condition["@call"] === "required");
export const inputOf = (c: Component): Input => ({
	id: c.id,
	key: String((c.value && c.value["@path"]) ?? "").replace(/^\//, ""),
	label: String(c.label || ""),
	required: required(c),
	type: c.component === "ChoicePicker" ? "choice" : c.component === "DateTimeInput" ? "date" : c.variant === "number" ? "number" : "text",
	options: c.component === "ChoicePicker" && Array.isArray(c.options) ? c.options : [],
});
/** The inputs of a surface, in the order of the message. */
export function inputs(view: SurfaceView): Input[] {
	const model = modelOf(view);
	if (!model) return [];
	return [...model.byId.values()].filter((c) => c.component === "TextField" || c.component === "DateTimeInput" || c.component === "ChoicePicker").map(inputOf);
}
/** What each input holds before anyone touches it, by input id. */
export function defaults(view: SurfaceView): Values {
	const out: Values = {};
	for (const i of inputs(view)) out[i.id] = i.type === "choice" ? [] : "";
	return out;
}
/** A keypad in a comma-decimal locale offers only a comma: one of them and no point is a decimal comma, read as a point (the server does the same). */
const point = (v: string) => (/^-?\d+,\d+$/.test(v) ? v.replace(",", ".") : v);
/** Only the values that differ from the default: what is sent. The rest keep the default on the server. */
export function changed(view: SurfaceView, values: Values): Values {
	const out: Values = {};
	const base = defaults(view);
	const numbers = new Set(inputs(view).filter((i) => i.type === "number").map((i) => i.id));
	for (const [id, v] of Object.entries(values || {})) {
		if (!(id in base)) continue;
		if (Array.isArray(v) ? v.length : v !== base[id]) out[id] = numbers.has(id) ? point(v as string) : v;
	}
	return out;
}
function realDate(s: string) {
	const m = DATE.exec(s);
	if (!m) return false;
	const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
	return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
/** What the server would refuse, said first: {input id: words}. The server checks again. */
export function problems(view: SurfaceView, values: Values): Record<string, string> {
	const out: Record<string, string> = {};
	for (const i of inputs(view)) {
		const v = (values || {})[i.id] ?? (i.type === "choice" ? [] : "");
		const empty = Array.isArray(v) ? v.length === 0 : String(v).trim() === "";
		if (empty) {
			if (i.required) out[i.id] = i.type === "choice" ? "Pick one." : i.type === "date" ? "Pick a date." : "Fill this in.";
			continue;
		}
		if (i.type === "number" && !NUMBER.test(point(v as string))) out[i.id] = "A number, like 12 or 3.5.";
		else if (i.type === "date" && !realDate(v as string)) out[i.id] = "A date, like 2026-12-24.";
		else if (i.type === "text" && String(v).length > 2000) out[i.id] = "That is too long.";
		else if (i.type === "choice" && (v.length > 1 || !i.options.some((o) => o.value === (v as string[])[0]))) out[i.id] = "Pick one of the options.";
		else if (i.type !== "choice" && /[\r\n]/.test(v as string)) out[i.id] = "One line only.";
	}
	return out;
}
/** Whether the owner has answered it: its action is in the file (a choice or a form has exactly one, and the server holds the file to that). */
export const answered = (view: SurfaceView | null | undefined) => !!view && view.state === "answered" && Array.isArray(view.actions) && view.actions.length > 0;
/** Whether there is anything to say about where it came from. */
export const marked = (view: SurfaceView | null | undefined) => {
	const o = (view && view.origin) || {};
	return !!(o.browsed || o.tainted || o.by);
};

export function draftOf(view: SurfaceView): Draft {
	let d = drafts.get(view.id);
	if (!d) {
		d = { values: defaults(view), errors: {}, busy: false, note: "", hold: null };
		drafts.set(view.id, d);
	}
	// A server state that says it is closed, expired or answered (it moved on while the press was held) is what to show: the press is dropped, not left "Sending" until the 409.
	if (view.state !== "open") markEditing("surface:" + view.id, false);
	if (d.hold && view.state !== "open") {
		clearTimeout(d.hold.timer);
		d.hold = null;
		d.busy = false;
		d.note = "";
	}
	return d;
}

export const statusId = (view: SurfaceView) => "sf-" + view.id + "-status";

// ---- pressing ----
/** A press is held this long before it is sent, with an Undo: a mis-tap on a phone costs nothing, and the persona is woken the moment it goes. */
export const HOLD_MS = 4000;

export function press(view: SurfaceView, component: string, event: string, label: string) {
	const d = draftOf(view);
	if (d.busy || view.state !== "open") return;
	if (event === "submit") {
		const bad = problems(view, d.values);
		if (Object.keys(bad).length) {
			d.errors = bad;
			d.note = "";
			render();
			say("Not sent. " + inputs(view).filter((i) => bad[i.id]).map((i) => i.label + ": " + bad[i.id]).join(" "), true);
			const first = inputs(view).find((i) => bad[i.id]);
			if (first) focus("sf-" + view.id + "-" + first.id + (first.type === "choice" ? "-0" : ""));
			return;
		}
	}
	d.busy = true;
	d.errors = {};
	d.note = "";
	d.hold = { label, component, view, timer: setTimeout(() => void send(view, component, d, label), HOLD_MS) };
	render();
	say("Sending " + label + ". Undo is available for " + HOLD_MS / 1000 + " seconds; leaving this tab sends it now.");
	focus(statusId(view));
}

/** Undo: nothing was sent, so nothing changes but the controls coming back, with what was typed still in them. */
export function undo(view: SurfaceView, component: string) {
	const d = draftOf(view);
	if (!d.hold) return;
	clearTimeout(d.hold.timer);
	d.hold = null;
	d.busy = false;
	d.note = "";
	render();
	say("Cancelled. Nothing was sent.");
	focus("sf-" + view.id + "-" + component);
}

/**
 * A tab that is closing or going to the background sends what it holds at once: a backgrounded tab on a phone stops its timers, so the press
 * would otherwise come minutes late or never, though the status said "Sending". `keepalive` lets the request outlive the page.
 * web/shell/mount.tsx calls it on pagehide and on visibilitychange to hidden.
 */
export function flush() {
	for (const d of drafts.values()) {
		if (!d.hold || !d.hold.view) continue;
		clearTimeout(d.hold.timer);
		const { view, component, label } = d.hold;
		void send(view, component, d, label, true);
	}
}

async function send(view: SurfaceView, component: string, d: Draft, label: string, keepalive = false) {
	d.hold = null;
	d.note = "Sending…";
	render();
	focus(statusId(view));
	try {
		await api("/api/surfaces/" + encodeURIComponent(view.id) + "/action", {
			method: "POST",
			...(keepalive ? { keepalive: true } : {}),
			body: JSON.stringify({ persona: view.persona, rev: view.rev, component, values: changed(view, d.values) }),
		});
		// It stays disabled until the messages come back with the answer in the file; the status line is what holds focus until then.
		d.note = "Sent.";
		markEditing("surface:" + view.id, false);
		say("You answered: " + label);
		soon("messages", "surfaces");
	} catch (err) {
		const e = err as Error & { status?: number; data?: { field?: string } };
		d.busy = false;
		if (e.status === 409 || e.status === 410) {
			// What was held no longer applies: drop it, and let the status come from the server's state once the messages come back.
			drafts.delete(view.id);
			markEditing("surface:" + view.id, false);
			d.note = "";
			say(e.status === 410 ? "This one is closed." : "This changed or was already answered; here is the latest.", true);
			soon("messages", "surfaces");
			render();
			return;
		} else if (e.status === 400 && e.data && e.data.field && inputs(view).some((i) => i.id === e.data!.field)) {
			d.errors = { [e.data.field]: e.message };
			d.note = "";
		} else d.note = e.message || "That did not go through.";
		say(d.note || e.message || "That did not go through.", true);
	}
	render();
	focus(statusId(view));
}

/** A field's typing: kept in the draft, its refusal gone once it changes. */
export function setValue(view: SurfaceView, id: string, value: string | string[]) {
	const d = draftOf(view);
	d.values[id] = value;
	// What is typed and not sent holds the page from reloading itself after an update (web/app/controller.ts).
	markEditing("surface:" + view.id, true);
	if (d.errors[id]) delete d.errors[id];
}
