// Approval cards for browser steps. A click the checker refused on a control the page's scripts handle (a button, or a choice outside a
// form) can be put on a card too: it shows the control, the page and what the persona typed or chose on that site, says that the page's
// scripts decide what goes out, and binds the click (the control's label and every value the persona entered there), not what is sent.
// A form the checker refused (a click on a plain native submit button, in the main frame) can be
// put on a card on the Approvals page: the card freezes exactly what the browser would send, every value of it, hidden ones
// included, and the owner sends it or refuses it. A card he sent lets exactly that form go once, under a grant that binds every value;
// anything else, a changed value included, is a new card. Everything a page or the persona controls is untrusted here: on the card it
// is escaped and bounded and never rendered as Markdown, and a notice or a message to a persona carries no page text, only the
// persona's name, the site's domain and the card.
//
// Files are the truth: a pending card is runs/proposals/browser/pending/browser_<ULID>.json, an ended one moves to done/. A
// rollback ignores the folder. The rules here are pure; `BrowserCards` is the store and reads and writes the files.
//
// A card is `later` (nothing waits for it), `waiting` (a run holds its page and waits), `live` (he sent it while that run waited: only
// that run may press it, and nothing wakes for it), `allowed` (he sent it for later: one woken run may use it) or `pressing` (a run
// passed its last check and the press is going). An unanswered card has no clock: it stays until he answers or a newer card for the
// same persona and form replaces it. An allowed card is used only by the run whose batch holds its wake message, once, and ends when
// that run ends, when he takes it back, or 24 hours after he sent it if that run never started.
import fs from "node:fs";
import path from "node:path";
import { askedLine, canonical } from "./approval.ts";
import { readCommits } from "./browser-commits.ts";
import { siteDomain } from "./site.ts";
import { viaOutcome, type Origin } from "./gate.ts";
import { render, TOKEN, ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { localDate, localIso } from "./records.ts";
import { escapeControls, isObj, pad, sha256, shortStamp, stamp, truncateBytes } from "./text.ts";
import { domainToASCII } from "node:url";
import { cap, type Owner } from "./owner.ts";
import { dropAnswered } from "./pending-cards.ts";
import type { CardKind } from "./cards.ts";

/** How long a run waits for him, at most. */
export const CARD_WAIT_MS = 180_000;
/** A wait leaves at least this much of the run's own time. */
export const CARD_MARGIN_MS = 60_000;
/** A wait shorter than this is not made. */
export const CARD_MIN_WAIT_MS = 30_000;
/** He is probably there when he wrote, started a run or answered a card in this long. */
export const PRESENT_MS = 15 * 60_000;
/** An allowance whose woken run never started ends this long after he sent it. */
export const ALLOWED_MS = 24 * 60 * 60_000;
export const MAX_CARDS_PER_RUN = 3;
export const MAX_WAITING = 5;
export const MAX_CARDS_PER_DAY = 6;
/** What a card shows of values, in all (hidden ones included), and of each; over it no card is made. */
export const CARD_VALUES_MAX = 16 * 1024;
export const VALUE_MAX = 2000;
export const LABEL_MAX = 80;
export const NAME_MAX = 200;
export const ADDRESS_MAX = 500;
export const WORDS_MAX = 600;

export type CardField = {
	label: string;
	name: string;
	type: string;
	/** Whole and unmasked: what the browser would send. */
	value: string;
	/** The page's label for the option chosen in a select. */
	shown?: string;
	hidden: boolean;
	/** Who put the value there: the persona typed it, chose it in a select, or the page filled it in. */
	by: "persona" | "chosen" | "page";
};
export type CardState = "waiting" | "later" | "live" | "allowed" | "pressing";
export type CardEnd = "sent" | "pressed" | "stopped" | "redirected" | "unknown" | "declined" | "expired" | "superseded" | "interrupted" | "stale";
/** Why he is asked: his words do not ask for it, do not name the site, it was done before, or the check did not answer. */
export type CardReason = "words" | "site" | "repeat" | "unanswered";

export type BrowserCard = {
	id: string;
	persona: string;
	run: string;
	/** The process that made it: a `waiting` card of another boot has no run left to wait. */
	boot: string;
	state: CardState;
	host: string;
	/** The registrable domain as written (IDN decoded) and its punycode form. */
	site: string;
	site_ascii: string;
	/** Where the page was: its origin and path. */
	page: string;
	control: { role: string; label: string };
	/** A form card: what the browser would send. A click card: `to` is the page (origin and path) and `fields` what the persona typed or chose on the site. */
	form: { method: "POST" | "GET"; to: string; fields: CardField[] };
	/** A click card: a control the page's scripts handle. What it sends is the scripts' to choose; the card binds the click and the values entered. */
	click?: { action: string; option?: string };
	reason: CardReason;
	/** For `repeat`: when it was done before. */
	repeat?: string;
	/** His newest message of the run, when he wrote one (at most WORDS_MAX characters). */
	words?: string;
	origin: Origin;
	/** What makes a step this card: the persona, the site, the button, the method, the address and every value. */
	key: string;
	/** The same form whatever the button's label or a hidden value (`sentKey`): what the same-form checks use. A card made before it was kept has none. */
	sent?: string;
	/** What he sends: the card as frozen. */
	hash: string;
	asked_ms: number;
	asked_at: string;
	/** The run's own deadline is not past: a waiting card's end, epoch ms. */
	wait_until?: number;
	/** Why a `later` card did not wait. */
	why_later?: "away" | "time" | "steer" | "closed" | "stopped" | "restart" | "timeout";
	allowed_ms?: number;
	allow_until?: number;
	/** The run that passed its last check on this card, and whether the press has settled. */
	pressed_by?: string;
	answered_ms?: number;
	decision?: CardEnd;
	decided_at?: string;
	note?: string;
};

export const sha = sha256;
const line = (v: unknown, max: number): string => (typeof v === "string" ? escapeControls(v.toWellFormed().replace(/\s+/g, " ").trim()).slice(0, max) : "");
/** A value as the card shows it: the characters that hide something escaped, a break written as a visible ↵ (one already in the value is escaped first, so a page cannot draw the card's own marks). */
export const valueLine = (v: string): string =>
	escapeControls(
		v
			.toWellFormed()
			// The marks this line draws are escaped where the value has them, so a page cannot draw one.
			.replace(/↵/g, "\\u{21B5}")
			.replace(/·/g, "\\u{B7}")
			.replace(/⇥/g, "\\u{21E5}")
			// A tab is ⇥; of a run of spaces (a no-break space and U+3000 count) each beyond the first is a middle dot, and a lone no-break space or U+3000 is one: a padded value cannot wrap into what looks like another line.
			.replace(/\t/g, "⇥")
			.replace(/[ \u00A0\u3000]{2,}|[\u00A0\u3000]/g, (run) => (run[0] === " " ? " " : "·") + "·".repeat(run.length - 1))
			.replace(/\r\n|\r|\n/g, " ↵ "),
	);

// ---- the key, the hash and what he is shown ----

export type KeyInput = { persona: string; site: string; control: { role: string; label: string }; method: string; to: string; fields: { name: string; sha: string; hidden: boolean }[] };
/** The same step, read again: the persona, the site, the button, the method, the address, and the name and value of every entry, hidden ones included. A GET's address is its origin and path (its fields are the query). It leaves out the tab, the frame, the node and the page's path (booking pages carry a session in it). */
export function allowanceKey(i: KeyInput): string {
	let to = i.to;
	try {
		const u = new URL(i.to);
		to = i.method.toUpperCase() === "GET" ? `${u.origin}${u.pathname}` : u.href.split("#")[0];
	} catch {}
	return sha256(canonical({ persona: i.persona, site: i.site, action: "click", control: [i.control.role, i.control.label], method: i.method.toUpperCase(), to, fields: i.fields.map((f) => [f.name, f.sha, f.hidden]) }));
}

/** A click on a control the page's scripts handle, read again: the persona, the site, the step, the control and the option, and every value the persona typed or chose on the site (by the field, its name and the value's hash). The page's path is left out, as for a form. */
export function clickKey(i: { persona: string; site: string; action: string; control: { role: string; label: string }; option?: string; entered: { field: string; name?: string; value: string; chosen?: boolean }[] }): string {
	return sha256(canonical({ persona: i.persona, site: i.site, action: `click:${i.action}`, control: [i.control.role, i.control.label], option: i.option ?? null, entered: i.entered.map((e) => [e.field, e.name ?? null, sha256(e.value), e.chosen === true]) }));
}

/** The same form, whatever its button says: the same `sent` key, or (a card or record made before that was kept) the same every-value key. The page controls the label, so the label never decides it. */
export const sameForm = (a: { key?: string; sent?: string }, b: { key?: string; sent?: string }): boolean => (a.sent !== undefined && a.sent === b.sent) || (a.key !== undefined && a.key === b.key);

/** Why no card can show this form: a value, a name or the address too long, or all the values together. Undefined when it fits. */
export function tooLong(i: { to: string; fields: { name: string; value: string; hidden: boolean }[] }): string | undefined {
	if (i.to.length > ADDRESS_MAX) return "its address is too long";
	if (i.fields.some((f) => f.name.length > NAME_MAX)) return "a field's name is too long";
	if (i.fields.some((f) => f.value.length > VALUE_MAX)) return "a value is too long";
	if (i.fields.reduce((n, f) => n + f.value.length, 0) > CARD_VALUES_MAX) return "its values are too long";
	return undefined;
}

export type ShownField = { label: string; name: string; type: string; value: string; shown: string | null; hidden: boolean; by: CardField["by"] };
/** The form as the owner reads it: every string escaped and bounded. This, and nothing else, is what `sends` hashes. */
export function shownForm(c: BrowserCard): { method: string; to: string; fields: ShownField[] } {
	return {
		method: c.form.method,
		to: line(c.form.to, ADDRESS_MAX),
		fields: c.form.fields.map((f) => ({ label: line(f.label, LABEL_MAX), name: line(f.name, NAME_MAX), type: line(f.type, 40), value: valueLine(f.value), shown: f.shown === undefined ? null : line(f.shown, LABEL_MAX), hidden: f.hidden, by: f.by })),
	};
}
/** What a card's button sends back besides the card's hash: a hash of the fields as they were shown. A page that does not send it is an older page, and is refused. */
export const sendsHash = (c: BrowserCard): string => sha256(canonical(shownForm(c)));
const cardHashOf = (c: Pick<BrowserCard, "id" | "persona" | "host" | "page" | "control" | "form" | "key" | "click">): string => sha256(canonical({ id: c.id, persona: c.persona, host: c.host, page: c.page, control: c.control, form: c.form, key: c.key, ...(c.click ? { click: c.click } : {}) }));

// ---- when he is probably there, and how long a run may wait ----

/** He is probably there: a message of his in this run, a Run now, or an answer of his to a card of this persona, within PRESENT_MS. */
export function present(i: { now: number; newestMs?: number; manualStart?: number; answeredMs?: number }): boolean {
	return [i.newestMs, i.manualStart, i.answeredMs].some((t) => t !== undefined && i.now - t <= PRESENT_MS && i.now - t >= -60_000);
}
/** How long a run waits: at most CARD_WAIT_MS, and never into the last CARD_MARGIN_MS of its own time; 0 when that is under CARD_MIN_WAIT_MS or he is not there. */
export function waitFor(i: { now: number; deadline: number | undefined; present: boolean }): number {
	if (!i.present || i.deadline === undefined) return 0;
	const ms = Math.min(CARD_WAIT_MS, i.deadline - i.now - CARD_MARGIN_MS);
	return ms >= CARD_MIN_WAIT_MS ? ms : 0;
}

// ---- the sentences the owner reads ----

/** Why he is asked: one of four fixed sentences. The checker's own words are never shown. */
export function reasonText(c: Pick<BrowserCard, "reason" | "site" | "persona" | "repeat">, name: (id: string) => string): string {
	if (c.reason === "site") return `Your words do not name ${line(c.site, 100)}.`;
	if (c.reason === "repeat") return `${line(name(c.persona), 60)} already did this on ${line(c.site, 100)}, ${c.repeat ?? "earlier"}.`;
	if (c.reason === "unanswered") return "The check did not answer.";
	return "Your words in this run do not ask for this.";
}
/** The domain as a notice says it: the punycode form when it differs from the Unicode one, so a lookalike stands out. */
export const domainOf = (c: Pick<BrowserCard, "site" | "site_ascii">): string => line(c.site_ascii && c.site_ascii !== c.site ? c.site_ascii : c.site, 100);
export const cardNotices = {
	/** A card that nothing waits for. */
	later: (c: BrowserCard, name: (id: string) => string) => (c.click ? `${line(name(c.persona), 60)} asks you to let it take a step on ${domainOf(c)}; your words do not cover it, so nothing was pressed. Allow it or refuse it on the Approvals page (card ${c.id}).` : `${line(name(c.persona), 60)} asks you to send a form on ${domainOf(c)}; your words do not cover it, so nothing was sent. Send it or refuse it on the Approvals page (card ${c.id}).`),
	/** A card a run waits on, until `until`. */
	waiting: (c: BrowserCard, name: (id: string) => string, until: number) => `${line(name(c.persona), 60)} asks you to ${c.click ? "let it take a step" : "send a form"} on ${domainOf(c)}; it waits until ${clock(until)}, then goes on without it. ${c.click ? "Allow" : "Send"} it or refuse it on the Approvals page (card ${c.id}).`,
	/** The press went, and what came after is not what he saw or not known. */
	end: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)} pressed the form you sent on card ${c.id} on ${domainOf(c)}; it may not have gone as you saw it; check ${domainOf(c)}.`,
	/** A click he allowed was taken, and the browser stopped what the page then sent, or what happened is not known. */
	clickEnd: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)} took the step you allowed on card ${c.id} on ${domainOf(c)}; it may not have gone as you expected; check ${domainOf(c)}.`,
	interrupted: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)}'s form on card ${c.id} on ${domainOf(c)} may or may not have been sent: bots restarted while it was pressed. Check ${domainOf(c)}.`,
	/** The same form went out on his words or on another card, so this card was closed. */
	superseded: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)} already sent this form on ${domainOf(c)}; card ${c.id} was closed and nothing more will be sent from it.`,
	/** The press was dispatched and what the page did with it is not known (a crash, a page that did not answer, a script that took the form). */
	maybeSent: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)} pressed this form on ${domainOf(c)} and it may have gone; card ${c.id} was closed and nothing more will be sent from it.`,
	/** He sent it while a run waited, and the page was not as he saw it when the run came to press. */
	stale: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)}'s form on card ${c.id} on ${domainOf(c)} was not sent: the page had changed since you saw it. Nothing was pressed.`,
	/** A newer card for the same form took the place of one nobody answered. */
	replaced: (c: BrowserCard, by: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)} asked about this form on ${domainOf(c)} again; card ${c.id} was replaced by card ${by.id} and nothing was sent from it.`,
	/** He sent it while a run waited, and that run was gone before it could press. */
	gone: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)}'s form on card ${c.id} on ${domainOf(c)} was not sent: the run ended before it could press it.`,
	/** The woken run never started within 24 hours. */
	expired: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)} did not get to the form you sent on card ${c.id} on ${domainOf(c)} within 24 hours, so nothing was sent.`,
	/** The woken run ended without using it. */
	unused: (c: BrowserCard, name: (id: string) => string) => `${line(name(c.persona), 60)} ended its run without sending the form you allowed on card ${c.id} on ${domainOf(c)}; nothing was sent.`,
};
export const clock = (ms: number): string => {
	const d = new Date(ms);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** The id of the message that wakes the persona to use an allowance. */
export const wakeId = (card: string): string => `browser-result-${card}`;
export const CARD_ID = /^browser_[0-9A-Z]{26}$/;
/** The wake message's body: no label and no value the page set; what the persona typed or chose, by the field's name. */
export function wakeBody(c: BrowserCard, owner: Owner): string {
	if (c.click) {
		const typed = c.form.fields.map((f) => `- ${line(f.name || f.label, LABEL_MAX)}: ${line(f.by === "chosen" ? (f.shown ?? f.value) : f.value, 200)}`);
		return [
			`${cap(owner.name)} allowed, once, the step you were refused on ${domainOf(c)}. It holds until ${stamp(c.allow_until!)}, and only in this run.`,
			`Open the site again, do the steps up to it, enter exactly the values below, and take the same step on the same control. If the control or any value differs, nothing is allowed from this card and ${owner.name} is asked again. A form the page then sends may go to ${domainOf(c)} only.`,
			...(typed.length ? ["", "What you typed or chose:", ...typed] : []),
		].join("\n");
	}
	const mine = c.form.fields.filter((f) => !f.hidden && f.by !== "page");
	const rest = c.form.fields.length - mine.length;
	const lines = mine.map((f) => `- ${line(f.name, LABEL_MAX)}: ${line(f.by === "chosen" ? (f.shown ?? f.value) : f.value, 200)}`);
	return [
		`${cap(owner.name)} allowed, once, a form on ${domainOf(c)}. It holds until ${stamp(c.allow_until!)}, and only in this run.`,
		`Open the site again, do the steps up to that form, and enter exactly the values below; then press the form's own submit button. The names below are the page's own field names, not labels. An earlier step that sends something is asked about again. If anything differs, even a value the page fills in itself, nothing is sent from this card and ${owner.name} is asked again.`,
		...(lines.length ? ["", "What you typed or chose:", ...lines] : []),
		...(rest > 0 ? ["", `${rest} more ${rest === 1 ? "field" : "fields"} the page fills in itself, which must be as they were.`] : []),
	].join("\n");
}

// ---- the list entry ----

/** The approvals list entry. A page of an older version does not know `browser` and draws it as a proposal: the inert fields below keep that from throwing, and its Approve button sends no `sends`, so the server refuses it. */
export function browserCardJson(c: BrowserCard, name: (id: string) => string, ownerId: string, now: number, sendable = true) {
	const older = localDate(c.asked_ms) !== localDate(now);
	const form = shownForm(c);
	return {
		kind: "browser",
		id: c.id,
		persona: c.persona,
		run: c.run,
		state: c.state,
		/** Whether Send can still do anything: the persona is there and holds the browser. */
		sendable,
		asked: askedLine(c.origin, name, ownerId),
		/** What the row says of who asked: nothing when "What you asked" is shown, since it says it. */
		asked_line: askedLine(c.origin, name, ownerId) === "You asked." ? (c.words === undefined ? "From a run you started." : null) : askedLine(c.origin, name, ownerId),
		asked_at: c.asked_at,
		older,
		asked_day: stamp(c.asked_ms).split(" ").slice(0, 3).join(" "),
		site: line(c.site, 100),
		// Only when it differs from the Unicode form: a lookalike host stands out.
		site_ascii: c.site_ascii && c.site_ascii !== c.site ? line(c.site_ascii, 100) : null,
		control: { role: line(c.control.role, 40), label: line(c.control.label, LABEL_MAX) },
		form,
		/** A click card: the step and the option chosen; null for a form card. */
		click: c.click ? { action: line(c.click.action, 20), option: c.click.option === undefined ? null : line(c.click.option, LABEL_MAX) } : null,
		reason: reasonText(c, name),
		words: c.words === undefined ? null : escapeControls(c.words).slice(0, WORDS_MAX),
		wait_until: c.wait_until ?? null,
		/** Times as the notices say them: 24-hour. */
		wait_at: c.wait_until === undefined ? null : clock(c.wait_until),
		allowed_until: c.allow_until === undefined ? null : shortStamp(c.allow_until),
		why_later: c.why_later ?? null,
		allow_until: c.allow_until ?? null,
		hash: c.hash,
		sends: sendsHash(c),
		// What an older page's proposal row reads.
		requested_by: [],
		action: "write",
		new: true,
		target: "a form: reload this page to see it",
		resources: [],
		additions: 0,
		deletions: 0,
		diff: "",
		content: "",
		warnings: [],
		approved: c.state === "allowed" || c.state === "live" || c.state === "pressing",
	};
}

// ---- the states ----

export type CardEvent =
	| { kind: "allow"; now: number; boot: string }
	| { kind: "refuse"; now: number; message?: string }
	| { kind: "press"; now: number; boot: string; run: string }
	| { kind: "end"; now: number; outcome: CardEnd; note?: string }
	| { kind: "restart"; now: number };
export type Moved = { card: BrowserCard; /** The card is over: it moves to done/. */ end?: CardEnd; /** A held run is answered (a live wait). */ live?: "allowed" | "refused" } | { error: { status: number; message: string } };

const ASKED = "This is not the card you saw; reload the page and look again.";
export const ANSWERS = {
	notSeen: ASKED,
	already: "This card is already allowed.",
	pressing: (n: string) => `${line(n, 60)} is pressing it now; it can no longer be taken back.`,
	older: "This page is an older version; reload it and look again.",
	gone: (n: string) => `${line(n, 60)} is gone or has no browser any more; this card cannot be sent.`,
	/** A card that is waiting for a run in this process: the press goes now if the page is unchanged. */
	sendsNow: (n: string) => `${line(n, 60)} sends it now if the page is unchanged; you get a notice if it does not go.`,
	allowed: (n: string, until: number) => `Allowed once until ${shortStamp(until)}; ${line(n, 60)} gets a message and does the steps again.`,
};

/** The card after an event: a new card, or why not. Pure: no file is read or written. */
export function transition(c: BrowserCard, e: CardEvent, name: (id: string) => string = (id) => id): Moved {
	const copy = (patch: Partial<BrowserCard>): BrowserCard => ({ ...c, ...patch });
	switch (e.kind) {
		case "allow": {
			if (c.state === "allowed" || c.state === "live" || c.state === "pressing") return { error: { status: 409, message: ANSWERS.already } };
			// A waiting card of this process has a run holding its page: it is `live`, that run's to press now and nobody else's. Any other card is allowed for the next try.
			if (c.state === "waiting" && c.boot === e.boot) return { card: copy({ state: "live", allowed_ms: e.now, answered_ms: e.now }), live: "allowed" };
			return { card: copy({ state: "allowed", allowed_ms: e.now, allow_until: e.now + ALLOWED_MS, answered_ms: e.now, ...(c.state === "waiting" ? { why_later: "restart" as const } : {}) }) };
		}
		case "refuse": {
			if (c.state === "pressing") return { error: { status: 409, message: ANSWERS.pressing(name(c.persona)) } };
			const note = c.state === "allowed" || c.state === "live" ? "taken back" : e.message;
			return { card: copy({ answered_ms: e.now, ...(note !== undefined ? { note } : {}) }), end: "declined", ...(c.state === "waiting" ? { live: "refused" as const } : {}) };
		}
		case "press": {
			// A card goes down once, and only as it stands: allowed or live, in this process, for the run that holds it.
			if ((c.state !== "allowed" && c.state !== "live") || c.boot !== e.boot) return { error: { status: 409, message: ASKED } };
			if (c.state === "allowed" && (c.allow_until === undefined || e.now > c.allow_until)) return { error: { status: 409, message: ASKED } };
			return { card: copy({ state: "pressing", pressed_by: e.run }) };
		}
		case "end":
			return { card: copy({ ...(e.note !== undefined ? { note: e.note } : {}) }), end: e.outcome };
		case "restart": {
			// A card that waited for a run of the last process has no run left; one that was being pressed may or may not have gone; one he sent to a waiting run was not pressed by it.
			if (c.state === "waiting") return { card: copy({ state: "later", why_later: "restart" }) };
			if (c.state === "pressing" || c.state === "live") return { card: c, end: "interrupted" };
			return { card: c };
		}
	}
}

/** How a settled press ends the card: what the browser did with the form. */
export function endOf(outcome: string, sent: boolean): CardEnd {
	if (outcome === "redirect") return "redirected";
	if (outcome === "stopped") return "stopped";
	if (outcome === "done") return sent ? "sent" : "pressed";
	return "unknown";
}

// ---- the store ----

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "browser", "pending"), done: path.join(house.runsDir(), "proposals", "browser", "done") });
/** The time a ULID names, epoch ms. */
export function ulidMs(id: string): number {
	const t = id.replace(/^browser_/, "").slice(0, 10);
	let n = 0;
	for (const ch of t) n = n * 32 + "0123456789ABCDEFGHJKMNPQRSTVWXYZ".indexOf(ch);
	return n;
}

const STATES = ["waiting", "later", "live", "allowed", "pressing"];
const ENDS = ["sent", "pressed", "stopped", "redirected", "unknown", "declined", "expired", "superseded", "interrupted", "stale"];
const REASONS = ["words", "site", "repeat", "unanswered"];
const LATERS = ["away", "time", "steer", "closed", "stopped", "restart", "timeout"];
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const optional = (v: unknown, f: (x: unknown) => boolean): boolean => v === undefined || f(v);
/** Whether a parsed file has every field `browserCardJson` and `shownForm` read, of the type they read it as: a card that does not is skipped, never listed and never usable. */
export function isCard(c: unknown): c is BrowserCard {
	if (!isObj(c)) return false;
	const { control, form, origin } = c;
	if (!isStr(c.id) || !CARD_ID.test(c.id) || !isStr(c.persona) || !isStr(c.run) || !isStr(c.boot) || !isStr(c.state) || !STATES.includes(c.state)) return false;
	if (!isStr(c.host) || !isStr(c.site) || !isStr(c.site_ascii) || !isStr(c.page) || !isStr(c.key) || !isStr(c.hash) || !isNum(c.asked_ms) || !isStr(c.asked_at)) return false;
	if (!isObj(control) || !isStr(control.role) || !isStr(control.label)) return false;
	if (!isObj(form) || (form.method !== "POST" && form.method !== "GET") || !isStr(form.to) || !Array.isArray(form.fields)) return false;
	for (const f of form.fields) if (!isObj(f) || !isStr(f.label) || !isStr(f.name) || !isStr(f.type) || !isStr(f.value) || typeof f.hidden !== "boolean" || !(f.by === "persona" || f.by === "chosen" || f.by === "page") || !optional(f.shown, isStr)) return false;
	if (!optional(c.click, (k) => isObj(k) && isStr(k.action) && optional(k.option, isStr))) return false;
	if (!isStr(c.reason) || !REASONS.includes(c.reason)) return false;
	if (!isObj(origin) || !isStr(origin.from) || !isNum(origin.hop) || !isStr(origin.quote) || !optional(origin.senders, (s) => Array.isArray(s) && s.every(isStr)) || !optional(origin.after, isStr) || !optional(origin.via, isStr)) return false;
	if (!optional(c.sent, isStr) || !optional(c.repeat, isStr) || !optional(c.words, isStr) || !optional(c.note, isStr) || !optional(c.pressed_by, isStr) || !optional(c.decided_at, isStr)) return false;
	if (!optional(c.wait_until, isNum) || !optional(c.allowed_ms, isNum) || !optional(c.allow_until, isNum) || !optional(c.answered_ms, isNum)) return false;
	if (!optional(c.why_later, (v) => isStr(v) && LATERS.includes(v)) || !optional(c.decision, (v) => isStr(v) && ENDS.includes(v))) return false;
	return true;
}

function readDir(dir: string, since?: number, bad?: (name: string) => void): BrowserCard[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: BrowserCard[] = [];
	for (const n of names.sort()) {
		if (n.startsWith(".") || !n.endsWith(".json") || !CARD_ID.test(n.slice(0, -5))) continue;
		if (since !== undefined && ulidMs(n) < since) continue;
		try {
			const c = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as unknown;
			if (isCard(c) && c.id === n.slice(0, -5)) out.push(c);
			else bad?.(n);
			} catch {
			bad?.(n);
			}
	}
	return out;
}

export type CardsEnv = {
	house: House;
	/** This process's id: a `waiting` card of another one has no run left. */
	boot: string;
	now(): number;
	notice(text: string, id: string, about?: string): void;
	emit(type: string, persona: string, run: string | null, data: Record<string, unknown>): void;
	kick(): void;
	name(id: string): string;
	log(line: string): void;
	/** Whether the persona still exists and holds the browser; absent: whether it still exists. */
	canSend?(persona: string): boolean;
};
/** A request to make a card. */
export type FileInput = {
	persona: string;
	run: string;
	host: string;
	page: string;
	control: { role: string; label: string };
	method: string;
	to: string;
	fields: CardField[];
	reason: CardReason;
	repeat?: string;
	words?: string;
	origin: Origin;
	key: string;
	/** `sentKey` of the form: the same form under any label. */
	sent?: string;
	/** A click card (a control the page's scripts handle). */
	click?: { action: string; option?: string };
	/** The run waits for him until then (epoch ms); absent: nothing waits. */
	wait_until?: number;
	why_later?: BrowserCard["why_later"];
	/** Whether he is there (the notice says so). */
	notify?: boolean;
};
/** How a wait ended: he sent it or refused it, the time ran out, he wrote to the persona, the browser closed, or the run was stopped. */
export type WaitEnd = "allowed" | "refused" | "timeout" | "steer" | "closed" | "stopped";
export type Filed = { card: BrowserCard } | { refused: "run" | "waiting" | "day" | "long" | "open"; why: string };

export class BrowserCards {
	/** Live waits of this process: the card's id, the run holding its page, and what ends the wait. */
	protected waiters = new Map<string, { run: string; end(how: WaitEnd): void }>();
	protected env: CardsEnv;
/** Files already reported as not cards: the sweep reads the folder every 2 seconds, and says it once. */
private reported = new Set<string>();
constructor(env: CardsEnv) {
this.env = env;
}
private readDir(dir: string, since?: number): BrowserCard[] {
return readDir(dir, since, (n) => {
	const key = path.join(dir, n);
	if (this.reported.has(key)) return;
	this.reported.add(key);
	this.env.log(`WARN browser card ${n} is not a card (a field is missing or of the wrong type) and is skipped`);
});
}

	/** Whether a card of this persona can still be sent: the persona is there and holds the browser. */
	canSend(persona: string): boolean {
	return this.env.canSend ? this.env.canSend(persona) : fs.existsSync(this.env.house.personaDir(persona));
	}
	pending(): BrowserCard[] {
		const d = dirs(this.env.house);
		// done/ is authoritative: a pending file left beside its end (a crash while moving it) is removed.
		return dropAnswered(this.readDir(d.pending), d);
	}
	/** A card by id: pending, else done. */
	read(id: string): { card: BrowserCard; done: boolean } | undefined {
		if (!CARD_ID.test(id)) return undefined;
		for (const [dir, done] of [[dirs(this.env.house).done, true], [dirs(this.env.house).pending, false]] as const) {
			try {
				const card = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8")) as unknown;
				if (isCard(card) && card.id === id) return { card, done };
				} catch {}
		}
		return undefined;
	}
	private write(c: BrowserCard): void {
		writeAtomic(path.join(dirs(this.env.house).pending, `${c.id}.json`), JSON.stringify(c, null, 2));
	}
	private finish(c: BrowserCard, end: CardEnd): void {
		const done: BrowserCard = { ...c, decision: end, decided_at: localIso(this.env.now()) };
		writeAtomic(path.join(dirs(this.env.house).done, `${c.id}.json`), JSON.stringify(done, null, 2));
		fs.rmSync(path.join(dirs(this.env.house).pending, `${c.id}.json`), { force: true });
		this.env.emit("approval.removed", c.persona, c.run, { id: c.id });
	}
	/** The cards of the last 24 hours, pending and done, for the caps and for who is there. */
	private recent(persona: string): BrowserCard[] {
		const since = this.env.now() - 24 * 60 * 60_000;
		const { pending, done } = dirs(this.env.house);
		return [...this.readDir(pending), ...this.readDir(done, since)].filter((c) => c.persona === persona);
	}
	count(): number {
		return this.pending().filter((c) => c.state === "waiting" || c.state === "later").length;
	}
	list(): BrowserCard[] {
		return this.pending();
	}
	/**
	 * The browser card as one kind of card (src/cards.ts). It writes the decision line of its arrival itself (the checker's). One a run
	 * waits on is listed before every other card: it has about three minutes, and the run holds a slot and a browser until he answers.
	 */
	kind(): CardKind<BrowserCard> {
		return {
			kind: "browser",
			id: CARD_ID,
			logs: "added",
			pending: () => this.list(),
			count: () => this.count(),
			json: (c) => browserCardJson(c, this.env.name, this.env.house.owner.id, this.env.now(), this.canSend(c.persona)),
			who: (c) => ({ persona: c.persona, run: c.run }),
			first: (c) => c.state === "waiting",
			// A card already sent waits for a persona, not the owner (needsApproval in web/lib/status.ts).
			waits: (c) => c.state === "waiting" || c.state === "later",
			answer: (id, decision, body) => this.answer(id, decision, body),
		};
	}
	/** The newest answer of his to a card of this persona, epoch ms: by when he answered, not by how old the card is. */
	answeredAt(persona: string): number | undefined {
	const { pending, done } = dirs(this.env.house);
	return [...this.readDir(pending), ...this.readDir(done)].filter((c) => c.persona === persona).reduce<number | undefined>((m, c) => (c.answered_ms !== undefined && (m === undefined || c.answered_ms > m) ? c.answered_ms : m), undefined);
	}
	/** A run woken by his Allow: its batch holds the wake message of a card he allowed for this persona, which is still allowed for later. */
	wokenBy(persona: string, messages: readonly string[]): BrowserCard | undefined {
	for (const m of messages) {
	const id = /^browser-result-(browser_[0-9A-Z]{26})$/.exec(m)?.[1];
	const found = id ? this.read(id) : undefined;
	if (found && !found.done && found.card.persona === persona && found.card.state === "allowed") return found.card;
	}
	return undefined;
	}

	/** Makes a card, or says why not (the caps, a form too long to show). A newer card for the same persona and form replaces an unanswered one. */
	file(i: FileInput): Filed {
		const now = this.env.now();
		const long = tooLong({ to: i.to, fields: i.fields });
		if (long) return { refused: "long", why: "the form is too long to show on a card" };
		const mine = this.recent(i.persona);
		// A card he already sent for this very form is the question's answer: a second card would be a second way to send it.
		const open = mine.find((c) => c.decision === undefined && sameForm(c, i) && (c.state === "allowed" || c.state === "live" || c.state === "pressing"));
		if (open) return { refused: "open", why: `card ${open.id} for this form is already ${open.state === "allowed" ? "allowed" : "being sent"}` };
		if (mine.filter((c) => c.run === i.run).length >= MAX_CARDS_PER_RUN) return { refused: "run", why: `${MAX_CARDS_PER_RUN} cards were made in this run already` };
		const same = (c: BrowserCard) => sameForm(c, i) && c.state === "later";
		if (mine.filter((c) => c.decision === undefined && (c.state === "waiting" || c.state === "later") && !same(c)).length >= MAX_WAITING) return { refused: "waiting", why: `${MAX_WAITING} of your steps already wait for ${this.env.house.owner.name} on cards` };
		if (mine.filter((c) => localDate(c.asked_ms) === localDate(now)).length >= MAX_CARDS_PER_DAY) return { refused: "day", why: `${MAX_CARDS_PER_DAY} cards were made for you today` };
		const id = `browser_${ulid(now)}`;
		const domain = siteDomain(i.host);
		const base = {
			id,
			persona: i.persona,
			run: i.run,
			boot: this.env.boot,
			state: i.wait_until !== undefined ? ("waiting" as const) : ("later" as const),
			host: i.host,
			site: domain || i.host,
			site_ascii: domain ? domainToASCII(domain) : i.host,
			page: i.page,
			control: i.control,
			form: { method: i.method.toUpperCase() === "GET" ? ("GET" as const) : ("POST" as const), to: i.to, fields: i.fields },
			reason: i.reason,
			...(i.repeat !== undefined ? { repeat: i.repeat } : {}),
			...(i.words !== undefined ? { words: i.words } : {}),
			origin: i.origin,
			key: i.key,
			...(i.sent !== undefined ? { sent: i.sent } : {}),
			...(i.click ? { click: i.click } : {}),
			asked_ms: now,
			asked_at: localIso(now),
			...(i.wait_until !== undefined ? { wait_until: i.wait_until } : {}),
			...(i.why_later !== undefined && i.wait_until === undefined ? { why_later: i.why_later } : {}),
		};
		const card: BrowserCard = { ...base, hash: cardHashOf(base) };
		// The new card first, then the one it replaces: a crash between leaves two, never none.
		this.write(card);
		for (const old of mine.filter(same)) {
			const fresh = this.read(old.id);
			if (fresh && !fresh.done) {
			this.finish(fresh.card, "superseded");
			this.env.notice(cardNotices.replaced(fresh.card, card, this.env.name), `browser-card-end-${old.id}`, i.persona);
			}
		}
		this.env.emit("approval.added", i.persona, i.run, { id, kind: "browser" });
		if (i.notify !== false) this.env.notice(card.state === "waiting" ? cardNotices.waiting(card, this.env.name, card.wait_until!) : cardNotices.later(card, this.env.name), `browser-card-${id}`, i.persona);
		return { card };
	}

	/** An answer of his: `once` with the hash and the sends hash of the card he saw, or `reject`. */
	answer(id: string, decision: "once" | "reject", body: Record<string, unknown>): { status: number; body: unknown } {
		const found = this.read(id);
		if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
		const c = found.card;
		const now = this.env.now();
		if (decision === "once") {
			if (typeof body.hash !== "string") return { status: 400, body: { error: "sending a card needs its hash" } };
			if (typeof body.sends !== "string") return { status: 409, body: { error: ANSWERS.older } };
			if (body.hash !== c.hash || body.sends !== sendsHash(c)) return { status: 409, body: { error: ANSWERS.notSeen } };
			// A persona that is gone, or has no browser any more, cannot redo the form: Send would promise what nobody can do.
			if (!this.canSend(c.persona)) return { status: 409, body: { error: ANSWERS.gone(this.env.name(c.persona)) } };
		}
		const message = decision === "reject" && typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()).slice(0, 300) : undefined;
		// A waiting card with no run holding its page here is a later card.
		const held = c.state === "waiting" && this.waiters.has(c.id);
		const moved = transition(c, decision === "once" ? { kind: "allow", now, boot: held || c.state !== "waiting" ? this.env.boot : "gone" } : { kind: "refuse", now, ...(message !== undefined ? { message } : {}) }, this.env.name);
		if ("error" in moved) return { status: moved.error.status, body: { error: moved.error.message } };
		// A card allowed for the next try is this process's: one the last process left `later` keeps its old boot otherwise, and the run his Allow wakes could not press it until a sweep. Only a waiting or later card becomes allowed; a live or pressing one is refused above.
		if (moved.card.state === "allowed") moved.card = { ...moved.card, boot: this.env.boot };
		if (moved.end) {
		this.finish(moved.card, moved.end);
		// An allowance taken back: a wake no run has taken is withdrawn, so no run starts believing he allowed it.
		if (c.state === "allowed") this.withdraw(c, `${cap(this.env.house.owner.name)} took back card ${c.id}; do nothing for it.`);
			this.waiters.get(c.id)?.end("refused");
			return { status: 200, body: { ok: true } };
		}
		this.write(moved.card);
		this.env.emit("approval.changed", c.persona, c.run, { id: c.id, kind: "browser" });
		if (moved.live) {
			this.waiters.get(c.id)?.end("allowed");
			return { status: 202, body: { ok: true, message: ANSWERS.sendsNow(this.env.name(c.persona)) } };
		}
		this.wake(moved.card);
		return { status: 200, body: { ok: true, message: ANSWERS.allowed(this.env.name(c.persona), moved.card.allow_until!) } };
	}

	/**
	 * A run holds its page and waits for his answer to a `waiting` card. Ends at once on his answer, when the persona's run is steered, when
	 * the browser is gone (`live()`, polled), when the run is stopped (`signal`) or after `ms`; any end but his answer makes the card `later`.
	 */
	wait(id: string, i: { ms: number; run: string; signal?: AbortSignal; live(): boolean; pollMs?: number }): Promise<WaitEnd> {
		return new Promise((resolve) => {
			let over = false;
			const end = (how: WaitEnd) => {
				if (over) return;
				over = true;
				clearTimeout(timer);
				clearInterval(poll);
				i.signal?.removeEventListener("abort", stopped);
				this.waiters.delete(id);
				if (how !== "allowed" && how !== "refused") {
					// Nothing waits any more: the card stays for him, as one for later.
					const found = this.read(id);
					if (found && !found.done && found.card.state === "waiting") {
						// Its end stays on the card: "waited until 14:05, then went on".
						this.write({ ...found.card, state: "later", why_later: how });
						this.env.emit("approval.changed", found.card.persona, found.card.run, { id, kind: "browser" });
					}
				}
				resolve(how);
			};
			const stopped = () => end("stopped");
			const timer = setTimeout(() => end("timeout"), i.ms);
			const poll = setInterval(() => {
				if (!i.live()) end("closed");
			}, i.pollMs ?? 500);
			if (i.signal?.aborted) return end("stopped");
			i.signal?.addEventListener("abort", stopped, { once: true });
			this.waiters.set(id, { run: i.run, end });
		});
	}
	/** The owner wrote to a persona whose run is waiting: the wait ends, and the persona reads his message. */
	steered(run: string): void {
		for (const w of [...this.waiters.values()]) if (w.run === run) w.end("steer");
	}
	/** A card he sent for a run that was waiting did not go: the page changed, or the step was refused first. It is over, and he is asked again by a new card. */
	drop(id: string): void {
		const found = this.read(id);
		if (found && !found.done && found.card.state === "live") {
		this.finish(found.card, "stale");
		this.env.notice(cardNotices.stale(found.card, this.env.name), `browser-card-end-${id}`, found.card.persona);
		}
	}

	/**
	 * The run his Allow woke found the same form with something on it not as he saw it (a value the page fills in changed, or the button's
	 * label): the card is over, with the stale notice. Nothing else can use it, and without this it would wait for this very run until its clock ran out.
	 * Returns whether it was this run's card.
	 */
	changed(id: string, messages: readonly string[]): boolean {
		const found = this.read(id);
		if (!found || found.done || found.card.state !== "allowed" || !messages.includes(wakeId(id))) return false;
		this.finish(found.card, "stale");
		this.env.notice(cardNotices.stale(found.card, this.env.name), `browser-card-end-${id}`, found.card.persona);
		return true;
	}

	/** The message that wakes the persona for an allowance: a `mcp-result` from bots, in the thread of whoever asked. It carries no page text. */
	private wake(c: BrowserCard): void {
		const id = wakeId(c.id);
		const { house } = this.env;
		// Only a card allowed for later has a clock, and so a wake: a `live` one is its waiter's.
		if (c.state !== "allowed" || c.allow_until === undefined || !fs.existsSync(house.personaDir(c.persona)) || house.exists(c.persona, id)) return;
		const thread = c.origin.thread && TOKEN.test(c.origin.thread) ? c.origin.thread : id;
		const origin = { from: c.origin.from, thread: c.origin.thread, quote: c.origin.quote, card: c.id, tool: "browser", outcome: "allowed" , ...viaOutcome(c.origin) };
		house.write({ id, from: "bots", to: c.persona, thread, hop: c.origin.hop, created: new Date(this.env.now()).toISOString(), kind: "mcp-result", origin }, truncateBytes(wakeBody(c, this.env.house.owner), 16 * 1024));
		this.env.emit("message.created", c.persona, null, { id, from: "bots", to: c.persona, kind: "mcp-result" });
		this.env.kick();
	}

	/**
	 * The card this run may send now, or none: allowed, of this persona, for this very form (every value), and the run is the one
	 * its wake message started. Nothing else can use it.
	 */
	allowance(i: { persona: string; key: string; messages: readonly string[] }): BrowserCard | undefined {
	const card = this.pending().find((c) => c.state === "allowed" && c.persona === i.persona && c.key === i.key && i.messages.includes(wakeId(c.id)) && c.allow_until !== undefined && this.env.now() <= c.allow_until);
	if (!card) return undefined;
	// The same form was pressed since this card was asked (not only since he allowed it: a send that crashed or ended unclear closed no card, and he may have allowed this one after it): it must not go twice. Records that cannot be read say nothing, so nothing is allowed.
	try {
		if (readCommits(this.env.house).some((r) => !r.notSent && r.persona === card.persona && sameForm(r, card) && r.source !== `card:${card.id}` && r.ms >= card.asked_ms)) return undefined;
	} catch {
		return undefined;
	}
	return card;
	}

	/**
	 * The press is about to go: the card is read again, synchronously, and must be allowed, of this process and for this run; it is then
	 * `pressing`. Returns false and writes nothing otherwise (he took it back, or it was used). `dry` only asks.
	 */
	press(id: string, run: { runId: string; messages: readonly string[] }, dry = false): boolean {
		const found = this.read(id);
		if (!found || found.done) return false;
		const c = found.card;
		// A live card is its waiting run's; one allowed for later is the run's whose batch holds its wake message.
		const mine = c.state === "live" ? c.run === run.runId : run.messages.includes(wakeId(c.id));
		if (!mine) return false;
		const moved = transition(c, { kind: "press", now: this.env.now(), boot: this.env.boot, run: run.runId });
		if ("error" in moved) return false;
		if (dry) return true;
		this.write(moved.card);
		this.env.emit("approval.changed", c.persona, c.run, { id: c.id, kind: "browser" });
		return true;
	}

	/** How a press settled: the card ends, and he hears when it did not plainly go as he saw it. */
	settle(id: string, outcome: string, sent: boolean): void {
		const found = this.read(id);
		if (!found || found.done || found.card.state !== "pressing") return;
		const end = endOf(outcome, sent);
		try {
		this.finish(found.card, end);
		// A click he allowed was pressed: what the scripts sent was never shown, so "pressed" and "sent" are the ends he expects. Anything else is told.
		if (end !== "sent" && !(found.card.click && end === "pressed")) this.env.notice(found.card.click ? cardNotices.clickEnd(found.card, this.env.name) : cardNotices.end(found.card, this.env.name), `browser-card-end-${id}`, found.card.persona);
		} catch (err) {
		// A press that went and could not be written down is not left `pressing`: it may or may not have gone, and he is told so.
		this.env.log(`ERROR browser card ${id}: ${(err as Error).message}`);
		const left = this.read(id);
		if (left && !left.done) {
			try {
				this.finish(left.card, "interrupted");
				this.env.notice(cardNotices.interrupted(left.card, this.env.name), `browser-card-end-${id}`, left.card.persona);
			} catch (again) {
				this.env.log(`ERROR browser card ${id}: ${(again as Error).message}`);
			}
		}
		}
	}

	/**
	 * A form with this key went out (on his words, or on a card): every pending card of the persona for the same form is closed, the ones
	 * he allowed too, since they could send it a second time. The wake message of an allowed one that no run has taken yet is withdrawn.
	 * A card being pressed is left to its press.
	 */
	supersede(persona: string, key: string, except?: string, sent?: string, went = true): void {
	for (const c of this.pending()) {
		if (c.persona !== persona || !sameForm(c, { key, ...(sent !== undefined ? { sent } : {}) }) || c.id === except || c.state === "pressing") continue;
		this.finish(c, "superseded");
		this.withdraw(c, `Card ${c.id} was closed because the same form was already sent; do nothing for it.`);
		this.env.notice((went ? cardNotices.superseded : cardNotices.maybeSent)(c, this.env.name), `browser-card-end-${c.id}`, c.persona);
	}
	}
	/** The wake message of a card that is over, when no run has taken it: it goes to done/ with a note, and no run starts on it. */
	private withdraw(c: BrowserCard, note: string): void {
	const { house } = this.env;
	const m = house.scan(c.persona).messages.find((x) => x.meta.id === wakeId(c.id));
	if (!m) return;
	writeAtomic(m.path, render(m.meta, note));
	house.moveToDone(m);
	}

	/**
	 * Each sweep: what the last process left (a waiting card has no run, a press may or may not have gone), an allowance whose
	 * woken run has ended or never started, and a wake message that was not written.
	 */
	reconcile(activeMessages: (persona: string) => readonly string[] | undefined, activeRun?: (persona: string) => string | undefined): void {
		const now = this.env.now();
		for (const c of this.pending()) {
			try {
				if (c.boot !== this.env.boot) {
					const moved = transition(c, { kind: "restart", now });
					if ("card" in moved && moved.end) {
						this.finish(moved.card, moved.end);
						this.env.notice((c.state === "live" ? cardNotices.gone : cardNotices.interrupted)(c, this.env.name), `browser-card-end-${c.id}`, c.persona);
						continue;
						}
						if ("card" in moved && moved.card !== c) {
						this.write({ ...moved.card, boot: this.env.boot });
						continue;
					}
					// An allowed card of the last process: the card is this process's now, and its wake message is kept below.
					if (c.state === "allowed") this.write({ ...c, boot: this.env.boot });
					continue;
				}
				// He sent it to a waiting run: nobody is woken for it, and it is nobody's but that run's.
				if (c.state === "live") {
					if (activeRun && activeRun(c.persona) !== c.run) {
						this.finish(c, "interrupted");
						this.env.notice(cardNotices.gone(c, this.env.name), `browser-card-end-${c.id}`, c.persona);
					}
					continue;
				}
				if (c.state !== "allowed") continue;
				// An allowance with no clock is not one this code makes.
				if (c.allow_until === undefined) {
					this.finish(c, "interrupted");
					this.env.notice(cardNotices.gone(c, this.env.name), `browser-card-end-${c.id}`, c.persona);
					continue;
				}
				const wake = wakeId(c.id);
				const ran = fs.existsSync(path.join(this.env.house.inbox(c.persona), "done", `${wake}.md`));
				if (!ran) {
					if (now > c.allow_until) {
						this.finish(c, "expired");
						this.env.notice(cardNotices.expired(c, this.env.name), `browser-card-end-${c.id}`, c.persona);
					} else this.wake(c);
				} else if (!activeMessages(c.persona)?.includes(wake)) {
					this.finish(c, "expired");
					this.env.notice(cardNotices.unused(c, this.env.name), `browser-card-end-${c.id}`, c.persona);
				}
			} catch (err) {
				this.env.log(`ERROR browser card ${c.id}: ${(err as Error).message}`);
			}
		}
	}
}
