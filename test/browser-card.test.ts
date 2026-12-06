// The browser cards (src/browser-card.ts): the key, the hash, the states, the caps, what Alex is shown, and the store, with no
// browser and no model.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { domainToUnicode } from "node:url";
import { ADDRESS_MAX, allowanceKey, ALLOWED_MS, ANSWERS, BrowserCards, browserCardJson, CARD_MARGIN_MS, CARD_VALUES_MAX, CARD_WAIT_MS, cardNotices, endOf, MAX_CARDS_PER_DAY, MAX_CARDS_PER_RUN, MAX_WAITING, PRESENT_MS, present, reasonText, sendsHash, shownForm, tooLong, transition, ulidMs, VALUE_MAX, waitFor, wakeBody, wakeId, type BrowserCard, type CardField, type FileInput } from "../src/browser-card.ts";
import { appendCommit, markNotSent, readCommits } from "../src/browser-commits.ts";
import { makeHouse, persona } from "./helpers.ts";
import { sha256 } from "../src/text.ts";
import { setHouseLog, setQuarantineReport } from "../src/house-log.ts";

const FIELDS: CardField[] = [
	{ label: "Name", name: "name", type: "text", value: "Ana Silva", hidden: false, by: "persona" },
	{ label: "Party size", name: "party", type: "select-one", value: "2", shown: "2 guests", hidden: false, by: "chosen" },
	{ label: "Newsletter", name: "news", type: "checkbox", value: "yes", hidden: false, by: "page" },
	{ label: "csrf", name: "csrf", type: "hidden", value: "t0k3n", hidden: true, by: "page" },
];
const KEY = { persona: "ops", site: "tasca.pt", control: { role: "button", label: "Reserve" }, method: "POST", to: "https://www.tasca.pt/reservar", fields: FIELDS.map((f) => ({ name: f.name, sha: sha256(f.value), hidden: f.hidden })) };
const ORIGIN = { from: "alex", hop: 0, quote: "Book a table for two at Tasca" };

function setup(over: { now?: number } = {}) {
	const house = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [browser]\n"), other: persona("Other.") });
	const t = { now: over.now ?? Date.parse("2026-11-19T14:00:00") };
	const notices: { text: string; id: string; about?: string }[] = [];
	const events: { type: string; persona: string; data: Record<string, unknown> }[] = [];
	let kicks = 0;
	const cards = new BrowserCards({ house, boot: "boot-1", now: () => t.now, notice: (text, id, about) => void notices.push({ text, id, ...(about ? { about } : {}) }), emit: (type, p, _r, data) => void events.push({ type, persona: p, data }), kick: () => void kicks++, name: (id) => (id === "ops" ? "Ops" : id), log: () => {} });
	const input = (over: Partial<FileInput> = {}): FileInput => ({ persona: "ops", run: "run-1", host: "www.tasca.pt", page: "https://www.tasca.pt/", control: { role: "button", label: "Reserve" }, method: "POST", to: "https://www.tasca.pt/reservar", fields: FIELDS, reason: "words", origin: ORIGIN, key: allowanceKey(KEY), words: "Book a table for two at Tasca", ...over });
	const file = (over: Partial<FileInput> = {}) => {
		const r = cards.file(input(over));
		assert.ok("card" in r, JSON.stringify(r));
		return r.card;
	};
	return { house, t, cards, notices, events, kicks: () => kicks, input, file };
}
const name = (id: string) => (id === "ops" ? "Ops" : id);

test("the key is equal for the same step read again and differs on every value, hidden ones included, on the order, the method, the address and the button", () => {
	const k = allowanceKey(KEY);
	assert.equal(allowanceKey({ ...KEY, fields: [...KEY.fields] }), k);
	const f = (i: number, patch: object) => KEY.fields.map((x, n) => (n === i ? { ...x, ...patch } : x));
	assert.notEqual(allowanceKey({ ...KEY, fields: f(0, { sha: sha256("Ana Costa") }) }), k, "a visible value");
	assert.notEqual(allowanceKey({ ...KEY, fields: f(3, { sha: sha256("rotated") }) }), k, "a hidden value: a card sends every value");
	assert.notEqual(allowanceKey({ ...KEY, fields: [KEY.fields[1], KEY.fields[0], ...KEY.fields.slice(2)] }), k, "the order");
	assert.notEqual(allowanceKey({ ...KEY, method: "GET" }), k);
	assert.notEqual(allowanceKey({ ...KEY, to: "https://www.tasca.pt/reservar/2" }), k, "the address");
	assert.notEqual(allowanceKey({ ...KEY, control: { role: "button", label: "Reserve now" } }), k, "the button's label");
	assert.notEqual(allowanceKey({ ...KEY, persona: "other" }), k);
	assert.notEqual(allowanceKey({ ...KEY, site: "tasca.com" }), k);
	// A GET's fields are its query: the address is its origin and path, and a fragment is no part of a POST's.
	const get = { ...KEY, method: "GET", to: "https://www.tasca.pt/s?q=1" };
	assert.equal(allowanceKey({ ...get, to: "https://www.tasca.pt/s?q=2" }), allowanceKey(get));
	assert.equal(allowanceKey({ ...KEY, to: "https://www.tasca.pt/reservar#top" }), k);
});

test("the hash covers the frozen step, and the sends hash covers the fields as they are shown: a changed value or label changes both", () => {
	const { file } = setup();
	const c = file();
	assert.match(c.hash, /^[0-9a-f]{64}$/);
	const other = file({ fields: FIELDS.map((f) => (f.name === "name" ? { ...f, value: "Ana Costa" } : f)), key: "k2" });
	assert.notEqual(other.hash, c.hash);
	assert.notEqual(sendsHash(other), sendsHash(c));
	assert.notEqual(sendsHash({ ...c, form: { ...c.form, fields: c.form.fields.map((f) => (f.name === "name" ? { ...f, label: "Your name" } : f)) } }), sendsHash(c), "the label is shown");
	assert.equal(sendsHash({ ...c, state: "allowed" }), sendsHash(c), "the state is not part of what he saw");
});

test("tooLong: a value, an address, a name or all the values together over their bounds, and not a form that fits", () => {
	const f = (value: string, name = "a") => ({ name, value, hidden: false });
	assert.equal(tooLong({ to: "https://a.test/x", fields: [f("v")] }), undefined);
	assert.match(tooLong({ to: `https://a.test/${"x".repeat(ADDRESS_MAX)}`, fields: [] }) ?? "", /address/);
	assert.match(tooLong({ to: "https://a.test/", fields: [f("v".repeat(VALUE_MAX + 1))] }) ?? "", /value/);
	assert.match(tooLong({ to: "https://a.test/", fields: [f("v", "n".repeat(201))] }) ?? "", /name/);
	const many = Array.from({ length: Math.ceil(CARD_VALUES_MAX / VALUE_MAX) + 1 }, () => f("v".repeat(VALUE_MAX)));
	assert.match(tooLong({ to: "https://a.test/", fields: many }) ?? "", /values/);
});

test("he is there for 15 minutes after a message of his, a Run now or an answer of his; a wait is at most 3 minutes, never into the run's last minute, and none under 30 seconds", () => {
	const now = 1_000_000_000;
	assert.equal(present({ now }), false);
	assert.equal(present({ now, newestMs: now - PRESENT_MS }), true);
	assert.equal(present({ now, newestMs: now - PRESENT_MS - 1 }), false);
	assert.equal(present({ now, manualStart: now - 60_000 }), true);
	assert.equal(present({ now, answeredMs: now - 60_000 }), true);
	assert.equal(present({ now, newestMs: now + 3_600_000 }), false, "a time in the future is no message of his");
	assert.equal(waitFor({ now, deadline: now + 600_000, present: true }), CARD_WAIT_MS);
	assert.equal(waitFor({ now, deadline: now + CARD_MARGIN_MS + 45_000, present: true }), 45_000);
	assert.equal(waitFor({ now, deadline: now + CARD_MARGIN_MS + 29_000, present: true }), 0);
	assert.equal(waitFor({ now, deadline: now + 600_000, present: false }), 0);
	assert.equal(waitFor({ now, deadline: undefined, present: true }), 0);
});

test("the four reasons are fixed sentences, and the checker's own words are not on the card", () => {
	const c = { site: "tasca.pt", persona: "ops", repeat: "Tue 14:02" };
	assert.equal(reasonText({ ...c, reason: "words" }, name), "Your words in this run do not ask for this.");
	assert.equal(reasonText({ ...c, reason: "site" }, name), "Your words do not name tasca.pt.");
	assert.equal(reasonText({ ...c, reason: "repeat" }, name), "Ops already did this on tasca.pt, Tue 14:02.");
	assert.equal(reasonText({ ...c, reason: "unanswered" }, name), "The check did not answer.");
});

test("a notice carries only the persona's name, the domain (in its ASCII form when it differs) and the card, never a label, a value or an address", () => {
	const { file } = setup();
	const c = file({ host: "www.xn--tsca-0na.pt", control: { role: "button", label: "PAGE-LABEL-1" }, fields: FIELDS.map((f) => ({ ...f, label: "PAGE-LABEL-2", value: "PAGE-VALUE-3" })) });
	const all = [cardNotices.later(c, name), cardNotices.waiting(c, name, Date.parse("2026-11-19T14:05:00")), cardNotices.end(c, name), cardNotices.interrupted(c, name), cardNotices.expired(c, name), cardNotices.unused(c, name)];
	for (const n of all) {
		assert.ok(n.includes("xn--tsca-0na.pt") && n.includes(c.id) && n.startsWith("Ops"), n);
		assert.doesNotMatch(n, /PAGE-|tasca\.pt\/reservar|https:/, n);
	}
	assert.match(cardNotices.waiting(c, name, Date.parse("2026-11-19T14:05:00")), /; it waits until 14:05, then goes on without it\./);
});

test("the wake message holds no label and no value the page set: what the persona typed or chose, by the field's name, and a count of the rest", () => {
	const { file } = setup();
	const c = file({ fields: FIELDS.map((f) => ({ ...f, label: `LABEL-${f.name}`, ...(f.name === "news" ? { value: "PAGE-SET" } : {}) })) });
	const body = wakeBody({ ...c, allow_until: Date.parse("2026-11-20T14:10:00") }, LEGACY_OWNER);
	assert.match(body, /- name: Ana Silva/);
	assert.match(body, /- party: 2 guests/);
	assert.match(body, /2 more fields the page fills in itself/);
	assert.match(body, /The names below are the page's own field names, not labels\. An earlier step that sends something is asked about again\./);
	assert.doesNotMatch(body, /runs without asking/);
	assert.doesNotMatch(body, /LABEL-|PAGE-SET|t0k3n|Reserve/);
});

test("browserCardJson: every page string is escaped in its own way and bounded; values are whole and unmasked; a break is a visible ↵ and one already there is escaped", () => {
	const { file } = setup();
	const evil = "A\u202eB\u200bC\u0007D\u{e0041}E";
	const c = file({
		control: { role: "button", label: `[Markdown](http://evil.example) ${evil} ${"x".repeat(300)}` },
		fields: [
			{ label: `**bold** ${evil}`, name: `n${evil}`, type: "text", value: `line1\nline2\r\nline3 ↵ ${evil}`, hidden: false, by: "persona" },
			{ label: "Secret", name: "secret", type: "text", value: "hunter2 and a very private number", hidden: false, by: "persona" },
			{ label: "csrf", name: "csrf", type: "hidden", value: `tok\u202e${"y".repeat(100)}`, hidden: true, by: "page" },
		],
	});
	const j = browserCardJson(c, name, "alex", c.asked_ms);
	const text = JSON.stringify(j);
	assert.doesNotMatch(text, /[\u202e\u200b\u0007]|\u{e0041}/u, "no hidden character reaches the page");
	assert.match(j.form.fields[0].label, /^\*\*bold\*\* A\\u\{202E\}B\\u\{200B\}C\\u\{0007\}D\\u\{E0041\}E$/);
	assert.equal(j.form.fields[0].value, "line1 ↵ line2 ↵ line3 \\u{21B5} A\\u{202E}B\\u{200B}C\\u{0007}D\\u{E0041}E");
	assert.equal(j.form.fields[1].value, "hunter2 and a very private number", "values are unmasked");
	assert.equal(j.form.fields[2].hidden, true);
	assert.equal(j.form.fields[2].value, `tok\\u{202E}${"y".repeat(100)}`, "a hidden field's value is shown, whole");
	assert.equal(j.control.label.length <= 80, true);
	assert.equal(j.form.fields.every((f) => f.name.length <= 200 + 40), true);
	assert.equal(j.kind, "browser");
	assert.equal(j.hash, c.hash);
	assert.equal(j.sends, sendsHash(c));
	assert.equal(j.sends, sendsHash({ ...c }), "the sends hash is of the shown form");
	assert.deepEqual(shownForm(c).fields.map((f) => f.by), ["persona", "persona", "page"]);
});

test("browserCardJson: a lookalike host shows its ASCII form, a card older than today says so, and an older page's proposal row has what it reads (and nothing it can send back)", () => {
	const { file } = setup();
	const c = file({ host: "www.xn--tsca-0na.pt" });
	const j = browserCardJson(c, name, "alex", c.asked_ms);
	assert.equal(j.site, domainToUnicode("xn--tsca-0na.pt"));
	assert.equal(j.site_ascii, "xn--tsca-0na.pt");
	assert.equal(j.older, false);
	const plain = browserCardJson(file({ key: "k3" }), name, "alex", Date.parse("2026-11-19T14:00:00"));
	assert.equal(plain.site, "tasca.pt");
	assert.equal(plain.site_ascii, null, "no second form when there is none");
	assert.equal(browserCardJson(c, name, "alex", c.asked_ms + 36 * 3_600_000).older, true);
	assert.match(browserCardJson(c, name, "alex", c.asked_ms).asked_day, /^\w{3} \d{1,2} \w{3}$/);
	// What the older page's proposal row reads must exist: resources[0], diff, reason, additions, deletions, content, warnings.
	assert.deepEqual([j.resources, j.diff, j.content, j.warnings, j.additions, j.deletions, j.requested_by], [[], "", "", [], 0, 0, []]);
	assert.equal(typeof j.reason, "string");
});

test("transition: each state and event, and the illegal ones with their answers", () => {
	const { file, t } = setup();
	const now = t.now;
	const later = file();
	const waiting = { ...later, state: "waiting" as const, wait_until: now + 1000 };
	// Allow.
	const a = transition(later, { kind: "allow", now, boot: "boot-1" });
	assert.ok("card" in a && a.card.state === "allowed" && a.card.allow_until === now + ALLOWED_MS && !a.live && !a.end);
	const live = transition(waiting, { kind: "allow", now, boot: "boot-1" });
	assert.ok("card" in live && live.card.state === "live" && live.live === "allowed" && live.card.allow_until === undefined, "a waiting card of this boot is `live`, its waiter's to press now: it has no 24 h");
	assert.deepEqual(transition(live.card, { kind: "allow", now, boot: "boot-1" }), { error: { status: 409, message: ANSWERS.already } });
	const liveBack = transition(live.card, { kind: "refuse", now });
	assert.ok("card" in liveBack && liveBack.end === "declined" && liveBack.card.note === "taken back");
	const livePress = transition(live.card, { kind: "press", now, boot: "boot-1", run: "run-1" });
	assert.ok("card" in livePress && livePress.card.state === "pressing");
	assert.ok("error" in transition(live.card, { kind: "press", now, boot: "boot-2", run: "run-1" }), "another boot cannot press it");
	const liveRestart = transition(live.card, { kind: "restart", now });
	assert.ok("end" in liveRestart && liveRestart.end === "interrupted", "a restart ends a live card: its waiter is gone");
	const foreign = transition(waiting, { kind: "allow", now, boot: "boot-2" });
	assert.ok("card" in foreign && !foreign.live && foreign.card.allow_until === now + ALLOWED_MS, "a waiting card of another boot has no run: it is allowed for the next try");
	assert.deepEqual(transition(a.card, { kind: "allow", now, boot: "boot-1" }), { error: { status: 409, message: ANSWERS.already } });
	assert.deepEqual(transition({ ...later, state: "pressing" }, { kind: "allow", now, boot: "boot-1" }), { error: { status: 409, message: ANSWERS.already } });
	// Refuse, and take back.
	const r = transition(later, { kind: "refuse", now, message: "not now" });
	assert.ok("card" in r && r.end === "declined" && r.card.note === "not now" && !r.live);
	const rw = transition(waiting, { kind: "refuse", now });
	assert.ok("card" in rw && rw.end === "declined" && rw.live === "refused");
	const back = transition(a.card, { kind: "refuse", now, message: "ignored" });
	assert.ok("card" in back && back.end === "declined" && back.card.note === "taken back");
	assert.deepEqual(transition({ ...later, state: "pressing" }, { kind: "refuse", now }, name), { error: { status: 409, message: "Ops is pressing it now; it can no longer be taken back." } });
	// Press: only an allowed card, of this boot, before its end.
	const p = transition(a.card, { kind: "press", now, boot: "boot-1", run: "run-9" });
	assert.ok("card" in p && p.card.state === "pressing" && p.card.pressed_by === "run-9");
	for (const [card, boot, at] of [[later, "boot-1", now], [a.card, "boot-2", now], [a.card, "boot-1", now + ALLOWED_MS + 1], [p.card, "boot-1", now]] as const) assert.ok("error" in transition(card, { kind: "press", now: at, boot, run: "run-9" }), `${card.state} ${boot} ${at - now}`);
	// Restart.
	const wr = transition(waiting, { kind: "restart", now });
	assert.ok("card" in wr && wr.card.state === "later" && wr.card.why_later === "restart" && !wr.end);
	assert.ok("end" in transition({ ...later, state: "pressing" }, { kind: "restart", now }) && (transition({ ...later, state: "pressing" }, { kind: "restart", now }) as { end: string }).end === "interrupted");
	const ar = transition(a.card, { kind: "restart", now });
	assert.ok("card" in ar && ar.card.state === "allowed" && !ar.end, "an allowance survives a restart");
	// How a press ends.
	assert.deepEqual([endOf("done", true), endOf("done", false), endOf("stopped", false), endOf("redirect", true), endOf("moved", true), endOf("failed", false)], ["sent", "pressed", "stopped", "redirected", "unknown", "unknown"]);
});

test("the store: a card is a file in pending/, written once with its hash; an unanswered one has no clock; a newer card for the same persona and form replaces a later one", () => {
	const { house, file, cards, notices, events, t } = setup();
	const c = file();
	const dir = path.join(house.runsDir(), "proposals", "browser", "pending");
	assert.deepEqual(fs.readdirSync(dir), [`${c.id}.json`]);
	assert.equal(c.state, "later");
	assert.equal(ulidMs(c.id), t.now);
	assert.deepEqual(events.map((e) => [e.type, e.data.kind]), [["approval.added", "browser"]]);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].id, `browser-card-${c.id}`);
	assert.equal(notices[0].about, "ops");
	t.now += 30 * 24 * 3_600_000;
	cards.reconcile(() => undefined);
	assert.equal(cards.list().length, 1, "a month later it is still there: no clock");
	const newer = file({ run: "run-2" });
	assert.deepEqual(cards.list().map((x) => x.id), [newer.id], "the older card of the same form is replaced");
	const done = JSON.parse(fs.readFileSync(path.join(house.runsDir(), "proposals", "browser", "done", `${c.id}.json`), "utf8"));
	assert.equal(done.decision, "superseded");
	assert.deepEqual(events.slice(-1).map((e) => e.type), ["approval.added"]);
	assert.ok(events.some((e) => e.type === "approval.removed" && e.data.id === c.id));
	// A card of another form is not replaced.
	file({ run: "run-2", key: "another form" });
	assert.equal(cards.list().length, 2);
});

test("the caps: 3 cards in a run, 5 waiting for him, 6 in a local day, and a form too long to show; past one there is no card and no notice", () => {
	{
		const { cards, input, notices } = setup();
		for (let i = 0; i < MAX_CARDS_PER_RUN; i++) assert.ok("card" in cards.file(input({ key: `k${i}` })));
		const n = notices.length;
		const r = cards.file(input({ key: "k-extra" }));
		assert.deepEqual(r, { refused: "run", why: "3 cards were made in this run already" });
		assert.equal(notices.length, n);
		assert.ok("card" in cards.file(input({ key: "k-extra", run: "run-2" })), "another run is not capped by this one");
	}
	{
		const { cards, input } = setup();
		for (let i = 0; i < MAX_WAITING; i++) assert.ok("card" in cards.file(input({ key: `w${i}`, run: `r${i}` })));
		assert.deepEqual(cards.file(input({ key: "w-extra", run: "rx" })), { refused: "waiting", why: "5 of your steps already wait for Alex on cards" });
		assert.ok("card" in cards.file(input({ key: "w0", run: "ry" })), "a card that replaces a later one of the same form is not one more");
	}
	{
		const { cards, input, t } = setup();
		// Six cards in a day, each answered so none waits: the seventh is refused; the next day it goes.
		for (let i = 0; i < MAX_CARDS_PER_DAY; i++) {
			const r = cards.file(input({ key: `d${i}`, run: `r${i}` }));
			assert.ok("card" in r, `${i}: ${JSON.stringify(r)}`);
			assert.equal(cards.answer(r.card.id, "reject", {}).status, 200);
		}
		assert.deepEqual(cards.file(input({ key: "d-extra", run: "rz" })), { refused: "day", why: "6 cards were made for you today" });
		t.now += 24 * 3_600_000;
		assert.ok("card" in cards.file(input({ key: "d-extra", run: "rz" })));
	}
	{
		const { cards, input } = setup();
		assert.deepEqual(cards.file(input({ fields: [{ ...FIELDS[0], value: "v".repeat(VALUE_MAX + 1) }] })), { refused: "long", why: "the form is too long to show on a card" });
	}
});

test("answering: a wrong hash or sends hash is 409, a missing sends hash is an older page, an unknown or ended card 404; one Allow, one 409 for the second", () => {
	const { cards, file, house, kicks } = setup();
	const c = file();
	assert.equal(cards.answer(c.id, "once", { hash: "nope", sends: sendsHash(c) }).status, 409);
	assert.equal(cards.answer(c.id, "once", { hash: c.hash, sends: "nope" }).status, 409);
	assert.deepEqual(cards.answer(c.id, "once", { hash: c.hash }), { status: 409, body: { error: ANSWERS.older } });
	assert.equal(cards.answer(c.id, "once", {}).status, 400);
	assert.equal(cards.answer("browser_01ARZ3NDEKTSV4RRFFQ69G5FAV", "once", { hash: "x", sends: "y" }).status, 404);
	assert.equal(cards.answer("mcp_xx", "once", {}).status, 404);
	const ok = cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(ok.status, 200);
	assert.match((ok.body as { message: string }).message, /^Allowed once until \w{3} \d\d:\d\d; Ops gets a message and does the steps again\.$/);
	assert.equal(cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) }).status, 409, "a second Allow");
	assert.equal(cards.read(c.id)!.card.state, "allowed");
	// The wake message: a mcp-result from bots in the persona's inbox, with the card in its origin and no page text.
	const wake = house.scan("ops").messages.find((m) => m.meta.id === wakeId(c.id))!;
	assert.equal(wake.meta.kind, "mcp-result");
	assert.equal(wake.meta.from, "bots");
	assert.deepEqual([wake.meta.origin?.card, wake.meta.origin?.tool, wake.meta.origin?.outcome], [c.id, "browser", "allowed"]);
	assert.equal(kicks(), 1);
	// Taking it back ends it; a done card answers 404.
	assert.equal(cards.answer(c.id, "reject", {}).status, 200);
	assert.equal(cards.read(c.id)!.done, true);
	assert.equal(cards.read(c.id)!.card.decision, "declined");
	assert.equal(cards.answer(c.id, "reject", {}).status, 404);
});

test("an allowance is used by the run whose batch holds its wake message, for the same form only, once", () => {
	const { cards, file } = setup();
	const c = file();
	const woken = { persona: "ops", key: c.key, messages: [wakeId(c.id)] };
	assert.equal(cards.allowance(woken), undefined, "not allowed yet");
	cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(cards.allowance(woken)?.id, c.id);
	assert.equal(cards.allowance({ ...woken, messages: [] }), undefined, "a run without the wake message, the asking run included, cannot use it");
	assert.equal(cards.allowance({ ...woken, messages: ["browser-result-browser_OTHER"] }), undefined);
	assert.equal(cards.allowance({ ...woken, persona: "other" }), undefined);
	assert.equal(cards.allowance({ ...woken, key: "another form" }), undefined, "any changed value is another form");
	// The press: allowed, this boot, this run; then it is spent.
	assert.equal(cards.press(c.id, { runId: "stranger", messages: [] }), false, "not this run's");
	assert.equal(cards.press(c.id, { runId: "run-9", messages: [wakeId(c.id)] }), true);
	assert.equal(cards.read(c.id)!.card.state, "pressing");
	assert.equal(cards.allowance(woken), undefined, "pressing is not allowed any more");
	assert.equal(cards.press(c.id, { runId: "run-9", messages: [wakeId(c.id)] }), false, "once");
});

test("taking a card back right before the press stops the press: the card is read again synchronously and must still be allowed", () => {
	const { cards, file } = setup();
	const c = file();
	cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	const run = { runId: "run-9", messages: [wakeId(c.id)] };
	assert.equal(cards.answer(c.id, "reject", {}).status, 200);
	assert.equal(cards.press(c.id, run), false);
	assert.equal(cards.read(c.id)!.card.decision, "declined");
});

test("a press settles into its end: sent says nothing to him, any other end does, and a settle of a card not being pressed does nothing", () => {
	for (const [outcome, sent, end, told] of [["done", true, "sent", false], ["done", false, "pressed", true], ["stopped", false, "stopped", true], ["redirect", true, "redirected", true], ["failed", false, "unknown", true]] as const) {
		const { cards, file, notices } = setup();
		const c = file();
		cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
		cards.settle(c.id, outcome, sent);
		assert.equal(cards.read(c.id)!.card.state, "allowed", "not pressed: nothing to settle");
		cards.press(c.id, { runId: "r", messages: [wakeId(c.id)] });
		const before = notices.length;
		cards.settle(c.id, outcome, sent);
		assert.equal(cards.read(c.id)!.card.decision, end);
		assert.equal(notices.length - before, told ? 1 : 0, `${outcome}: ${notices.at(-1)?.text}`);
		if (told) assert.equal(notices.at(-1)!.id, `browser-card-end-${c.id}`);
	}
});

test("reconcile: a waiting card of another boot becomes later, a press of another boot is interrupted with a notice, an allowance stays, and a card nobody answered stays", () => {
	const { cards, file, house, notices, t } = setup();
	const dir = path.join(house.runsDir(), "proposals", "browser", "pending");
	const put = (c: BrowserCard, patch: Partial<BrowserCard>) => fs.writeFileSync(path.join(dir, `${c.id}.json`), JSON.stringify({ ...c, boot: "boot-0", ...patch }));
	const w = file({ key: "kw" });
	const p = file({ key: "kp" });
	const a = file({ key: "ka" });
	cards.answer(a.id, "once", { hash: a.hash, sends: sendsHash(a) });
	put(w, { state: "waiting", wait_until: t.now + 1000 });
	put(p, { state: "pressing" });
	put(cards.read(a.id)!.card, {});
	cards.reconcile(() => undefined);
	assert.equal(cards.read(w.id)!.card.state, "later");
	assert.equal(cards.read(w.id)!.card.why_later, "restart");
	assert.equal(cards.read(p.id)!.card.decision, "interrupted");
	assert.ok(notices.some((n) => n.id === `browser-card-end-${p.id}` && /may or may not have been sent: bots restarted/.test(n.text)));
	assert.equal(cards.read(a.id)!.card.state, "allowed");
	assert.equal(cards.read(a.id)!.card.boot, "boot-1", "the allowance is this process's now");
});

test("reconcile: an allowance ends 24 hours after he sent it when its run never started, and ends when the run that was woken has ended; a wake message that was not written is written", () => {
	const { cards, file, house, notices, t } = setup();
	const never = file({ key: "kn" });
	cards.answer(never.id, "once", { hash: never.hash, sends: sendsHash(never) });
	t.now += ALLOWED_MS + 1000;
	cards.reconcile(() => undefined);
	assert.equal(cards.read(never.id)!.card.decision, "expired");
	assert.ok(notices.some((n) => n.id === `browser-card-end-${never.id}` && /within 24 hours, so nothing was sent\.$/.test(n.text)));
	// The woken run ended: its wake message is in done/ and no run holds it.
	const ran = file({ key: "kr" });
	cards.answer(ran.id, "once", { hash: ran.hash, sends: sendsHash(ran) });
	const inbox = house.inbox("ops");
	fs.mkdirSync(path.join(inbox, "done"), { recursive: true });
	cards.reconcile(() => [wakeId(ran.id)]);
	assert.equal(cards.read(ran.id)!.card.state, "allowed", "the message is still in the inbox: the run is under way");
	fs.renameSync(path.join(inbox, `${wakeId(ran.id)}.md`), path.join(inbox, "done", `${wakeId(ran.id)}.md`));
	cards.reconcile(() => [wakeId(ran.id)]);
	assert.equal(cards.read(ran.id)!.card.state, "allowed", "a run still holds it");
	cards.reconcile(() => undefined);
	assert.equal(cards.read(ran.id)!.card.decision, "expired");
	assert.ok(notices.some((n) => n.id === `browser-card-end-${ran.id}` && /ended its run without sending the form you allowed/.test(n.text)));
	// A wake message that was lost is written again, once.
	const lost = file({ key: "kl" });
	cards.answer(lost.id, "once", { hash: lost.hash, sends: sendsHash(lost) });
	fs.rmSync(path.join(inbox, `${wakeId(lost.id)}.md`));
	cards.reconcile(() => undefined);
	assert.ok(fs.existsSync(path.join(inbox, `${wakeId(lost.id)}.md`)));
});

test("who is there: an answer of his to a card of this persona counts, and a run woken by his Allow is known by its batch", () => {
	const { cards, file, t } = setup();
	assert.equal(cards.answeredAt("ops"), undefined);
	const c = file();
	assert.equal(cards.wokenBy("ops", [wakeId(c.id)]), undefined, "not allowed: no wake");
	cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(cards.answeredAt("ops"), t.now);
	assert.equal(cards.answeredAt("other"), undefined);
	assert.equal(cards.wokenBy("ops", ["m1", wakeId(c.id)])?.id, c.id);
	assert.equal(cards.wokenBy("other", [wakeId(c.id)]), undefined);
});

test("supersede: a form that went out closes every pending card for it, the one he allowed too, withdraws a wake no run has taken and tells him once; another form's card and a card being pressed are left", () => {
	const { cards, file, house, notices, t } = setup();
	const a = file({ key: "same" });
	const b = file({ key: "other form" });
	cards.supersede("ops", "same");
	assert.equal(cards.read(a.id)!.card.decision, "superseded");
	assert.equal(cards.read(b.id)!.card.state, "later");
	assert.equal(notices.filter((n) => n.id === `browser-card-end-${a.id}`).map((n) => n.text).join(), `Ops already sent this form on tasca.pt; card ${a.id} was closed and nothing more will be sent from it.`);
	// He allowed it for later: the wake is in the inbox, and the card must not survive the form going out.
	const c = file({ key: "same", run: "run-2" });
	cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	const woken = { persona: "ops", key: "same", messages: [wakeId(c.id)] };
	assert.equal(cards.allowance(woken)?.id, c.id);
	assert.ok(house.exists("ops", wakeId(c.id)));
	cards.supersede("ops", "same");
	assert.equal(cards.read(c.id)!.card.decision, "superseded");
	assert.equal(cards.allowance(woken), undefined, "the woken run cannot use it");
	assert.equal(cards.press(c.id, { runId: "run-9", messages: [wakeId(c.id)] }), false);
	assert.equal(house.scan("ops").messages.filter((m) => m.meta.id === wakeId(c.id)).length, 0, "no run starts on a message of a card that is closed");
	assert.match(house.readDone("ops", [wakeId(c.id)])[0].body, /was closed because the same form was already sent; do nothing for it\./);
	assert.equal(notices.filter((n) => n.id === `browser-card-end-${c.id}`).length, 1);
	// A waiting card goes too; the one being pressed is its press's.
	const l = file({ key: "same", run: "run-3", wait_until: t.now + 60_000 });
	const d = file({ key: "same", run: "run-4" });
	cards.answer(d.id, "once", { hash: d.hash, sends: sendsHash(d) });
	assert.equal(cards.press(d.id, { runId: "run-5", messages: [wakeId(d.id)] }), true);
	cards.supersede("ops", "same");
	assert.equal(cards.read(l.id)!.card.decision, "superseded");
	assert.equal(cards.read(d.id)!.card.state, "pressing");
});

test("the same form under another button label is the same form: a send of it closes a card he allowed and takes its use away, and one card replaces the other", () => {
	const s = setup();
	const SENT = "sent-key-without-label";
	const k2 = allowanceKey({ ...KEY, control: { role: "button", label: "Book a table" } });
	const a = s.file({ why_later: "steer", sent: SENT });
	// Another button, the same form: a replaced card for later, and none beside an allowed one.
	const b = s.file({ why_later: "away", sent: SENT, key: k2, control: { role: "button", label: "Book a table" }, run: "run-2" });
	assert.equal(s.cards.read(a.id)!.card.decision, "superseded");
	assert.deepEqual(s.cards.list().map((c) => c.id), [b.id]);
	s.cards.answer(b.id, "once", { hash: b.hash, sends: sendsHash(b) });
	assert.deepEqual(s.cards.file(s.input({ sent: SENT, run: "run-3" })), { refused: "open", why: `card ${b.id} for this form is already allowed` });
	const woken = { persona: "ops", key: b.key, messages: [wakeId(b.id)] };
	assert.equal(s.cards.allowance(woken)?.id, b.id);
	// The form went out on his words through the first button: its record has another key and the same form.
	appendCommit(s.house, { at: new Date(s.t.now + 1000).toISOString(), persona: "ops", run: "run-1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/reservar", basis: "words", source: "m:M1", key: allowanceKey(KEY), sent: SENT });
	assert.equal(s.cards.allowance(woken), undefined, "the label is no way round the record");
	s.cards.supersede("ops", allowanceKey(KEY), undefined, SENT);
	assert.equal(s.cards.read(b.id)!.card.decision, "superseded");
});

test("a record counts as a send unless a later outcome line says the form did not go: a record with no outcome (a crash) blocks, and an outcome line is never a record", () => {
	const s = setup();
	const a = s.file({ why_later: "steer" });
	s.cards.answer(a.id, "once", { hash: a.hash, sends: sendsHash(a) });
	const woken = { persona: "ops", key: a.key, messages: [wakeId(a.id)] };
	const at = new Date(s.t.now + 1000).toISOString();
	const rec = (id: string) => appendCommit(s.house, { at, persona: "ops", run: "run-1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/reservar", basis: "words", source: "m:M1", key: a.key, id });
	rec("r-crash");
	assert.equal(s.cards.allowance(woken), undefined, "a record with no outcome counts");
	markNotSent(s.house, "r-other");
	assert.equal(s.cards.allowance(woken), undefined, "an outcome line for another record changes nothing");
	markNotSent(s.house, "r-crash");
	assert.equal(s.cards.allowance(woken)?.id, a.id, "a form that did not go does not take the allowance away");
	assert.deepEqual(readCommits(s.house).map((r) => [r.id, r.notSent]), [["r-crash", true]], "the outcome lines are not records");
	rec("r-sent");
	assert.equal(s.cards.allowance(woken), undefined, "a send after it does");
});

test("a press of the same form after the card was asked blocks it also when he allowed the card after that press, and a press that may have gone closes the card with its own words", () => {
	const s = setup();
	const a = s.file({ why_later: "steer" });
	// The same form goes on his words and the process dies before it settles: no card was closed, no outcome was written.
	s.t.now += 1000;
	appendCommit(s.house, { at: new Date(s.t.now).toISOString(), persona: "ops", run: "run-1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/reservar", basis: "words", source: "m:M1", key: a.key, id: "r-before-allow" });
	s.t.now += 60_000;
	assert.equal(s.cards.read(a.id)!.card.decision, undefined, "the card is still open");
	s.cards.answer(a.id, "once", { hash: a.hash, sends: sendsHash(a) });
	assert.equal(s.cards.allowance({ persona: "ops", key: a.key, messages: [wakeId(a.id)] }), undefined, "a press older than his Allow and newer than the card blocks");
	// A press whose end does not say whether the form went closes the other cards, and says so.
	const s2 = setup();
	const b = s2.file({ why_later: "steer" });
	s2.cards.supersede("ops", b.key, undefined, undefined, false);
	assert.equal(s2.cards.read(b.id)!.card.decision, "superseded");
	assert.equal(s2.notices.filter((n) => n.id === `browser-card-end-${b.id}`).map((n) => n.text).join(), `Ops pressed this form on tasca.pt and it may have gone; card ${b.id} was closed and nothing more will be sent from it.`);
});

test("a card he allowed holds its form: no second card is made for it, and a form that went out since his Allow takes its use away; an unreadable record says nothing, so nothing is allowed", () => {
	const s = setup();
	const a = s.file({ why_later: "steer" });
	s.cards.answer(a.id, "once", { hash: a.hash, sends: sendsHash(a) });
	const woken = { persona: "ops", key: a.key, messages: [wakeId(a.id)] };
	assert.equal(s.cards.allowance(woken)?.id, a.id);
	// A second card for the same form, live or for later, is refused: the first answers it.
	assert.deepEqual(s.cards.file(s.input({ run: "run-1", wait_until: s.t.now + 60_000 })), { refused: "open", why: `card ${a.id} for this form is already allowed` });
	assert.deepEqual(s.cards.file(s.input({ run: "run-2" })), { refused: "open", why: `card ${a.id} for this form is already allowed` });
	assert.equal(s.cards.list().length, 1);
	assert.ok("card" in s.cards.file(s.input({ key: "another form" })), "another form is another card");
	// The form went out since he allowed it (on his words, or on another card): the allowance is not used a second time.
	const rec = (at: number, over: object = {}) => appendCommit(s.house, { at: new Date(at).toISOString(), persona: "ops", run: "run-1", host: "www.tasca.pt", dest: "POST https://www.tasca.pt/reservar", basis: "words", source: "m:M1", key: a.key, ...over });
	rec(s.t.now - 1000);
	assert.equal(s.cards.allowance(woken)?.id, a.id, "a send before his Allow does not count");
	rec(s.t.now + 1000, { persona: "other" });
	rec(s.t.now + 1000, { key: "another form" });
	rec(s.t.now + 1000, { basis: "card", source: `card:${a.id}` });
	assert.equal(s.cards.allowance(woken)?.id, a.id, "another persona's, another form's and its own record do not count");
	rec(s.t.now + 1000);
	assert.equal(s.cards.allowance(woken), undefined, "the same form since his Allow");
	// Records that cannot be read: nothing is allowed.
	const t = setup();
	const b = t.file();
	t.cards.answer(b.id, "once", { hash: b.hash, sends: sendsHash(b) });
	fs.mkdirSync(path.join(t.house.runsDir(), "browser", "commits.jsonl"), { recursive: true });
	assert.equal(t.cards.allowance({ persona: "ops", key: b.key, messages: [wakeId(b.id)] }), undefined);
});

test("taking back an allowance withdraws a wake no run has taken, so no run starts believing he allowed it, and that run is no longer a run of his", () => {
	const s = setup();
	const c = s.file();
	s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.ok(s.house.exists("ops", wakeId(c.id)));
	assert.equal(s.cards.answer(c.id, "reject", {}).status, 200);
	assert.equal(s.house.scan("ops").messages.filter((m) => m.meta.id === wakeId(c.id)).length, 0, "the wake is not in the inbox");
	assert.equal(s.house.readDone("ops", [wakeId(c.id)])[0].body.trim(), `Alex took back card ${c.id}; do nothing for it.`);
	assert.equal(s.cards.wokenBy("ops", [wakeId(c.id)]), undefined);
	assert.equal(s.cards.allowance({ persona: "ops", key: c.key, messages: [wakeId(c.id)] }), undefined);
	// A wake a run already took (it is in done/ already) stays as it is.
	const d = s.file({ key: "d" });
	s.cards.answer(d.id, "once", { hash: d.hash, sends: sendsHash(d) });
	const inbox = s.house.inbox("ops");
	fs.mkdirSync(path.join(inbox, "done"), { recursive: true });
	fs.renameSync(path.join(inbox, `${wakeId(d.id)}.md`), path.join(inbox, "done", `${wakeId(d.id)}.md`));
	const before = s.house.readDone("ops", [wakeId(d.id)])[0].body;
	assert.equal(s.cards.answer(d.id, "reject", {}).status, 200);
	assert.equal(s.house.readDone("ops", [wakeId(d.id)])[0].body, before);
});

test("who counts as woken: only a card still allowed for later, and a Refuse or Send counts as his being there by when he answered, however old the card", () => {
	const s = setup();
	const c = s.file();
	const woke = () => s.cards.wokenBy("ops", [wakeId(c.id)])?.id;
	assert.equal(woke(), undefined, "a later card");
	s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(woke(), c.id, "allowed for later");
	s.cards.press(c.id, { runId: "r", messages: [wakeId(c.id)] });
	assert.equal(woke(), undefined, "pressing");
	s.cards.settle(c.id, "done", true);
	assert.equal(woke(), undefined, "sent");
	// A live card is its waiter's, not a woken run's.
	const w = waiting(s, { key: "w" });
	void s.cards.wait(w.id, WAIT(w.id).i);
	s.cards.answer(w.id, "once", { hash: w.hash, sends: sendsHash(w) });
	assert.equal(s.cards.wokenBy("ops", [wakeId(w.id)]), undefined);
	// A card asked two days ago and refused now: he is there now.
	const old = s.file({ key: "old" });
	s.t.now += 2 * 24 * 3_600_000;
	assert.equal(s.cards.answer(old.id, "reject", {}).status, 200);
	assert.equal(s.cards.answeredAt("ops"), s.t.now);
	assert.equal(present({ now: s.t.now + 60_000, answeredMs: s.cards.answeredAt("ops")! }), true);
	// And one answered long ago does not.
	assert.equal(present({ now: s.t.now + PRESENT_MS + 1000, answeredMs: s.cards.answeredAt("ops")! }), false);
});

test("no silent endings: a live Send whose page changed, a card replaced by a newer one, each tell him with the persona, the domain and the card, and no page text", async () => {
	const s = setup();
	const c = waiting(s);
	const waited = s.cards.wait(c.id, WAIT(c.id).i);
	s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	await waited;
	const before = s.notices.length;
	s.cards.drop(c.id);
	assert.equal(s.cards.read(c.id)!.card.decision, "stale");
	assert.equal(s.notices.length - before, 1);
	assert.equal(s.notices.at(-1)!.text, `Ops's form on card ${c.id} on tasca.pt was not sent: the page had changed since you saw it. Nothing was pressed.`);
	assert.equal(s.notices.at(-1)!.id, `browser-card-end-${c.id}`);
	// A newer card for the same form replaces one nobody answered, and says so.
	const a = s.file({ key: "k" });
	const b = s.file({ key: "k", run: "run-2" });
	assert.equal(s.cards.read(a.id)!.card.decision, "superseded");
	assert.equal(s.notices.filter((n) => n.id === `browser-card-end-${a.id}`).map((n) => n.text).join(), `Ops asked about this form on tasca.pt again; card ${a.id} was replaced by card ${b.id} and nothing was sent from it.`);
	for (const n of s.notices) assert.doesNotMatch(n.text, /Ana|t0k3n|reservar|https:/);
});

test("a settle that cannot write the end does not leave the card pressing: it ends interrupted, and he is told it may or may not have gone", () => {
	const s = setup();
	const c = s.file();
	s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(s.cards.press(c.id, { runId: "r", messages: [wakeId(c.id)] }), true);
	const real = (s.cards as unknown as { finish(c: BrowserCard, e: string): void }).finish.bind(s.cards);
	let n = 0;
	(s.cards as unknown as { finish(c: BrowserCard, e: string): void }).finish = (card, end) => {
		if (n++ === 0) throw new Error("no space left");
		real(card, end);
	};
	assert.doesNotThrow(() => s.cards.settle(c.id, "done", true));
	assert.deepEqual([s.cards.read(c.id)!.card.decision, s.cards.read(c.id)!.done], ["interrupted", true]);
	assert.match(s.notices.at(-1)!.text, /may or may not have been sent: bots restarted while it was pressed/);
});

test("a card file that is not a whole card is skipped with one WARN, never listed, read, answered or swept: a file without a form, with a field of the wrong type, of an unknown state, or named for another id", () => {
	const logs: string[] = [];
	const s = setup();
	const unset = setHouseLog(s.house.root, (l) => void logs.push(l));
	const cards = new BrowserCards({ house: s.house, boot: "boot-1", now: () => s.t.now, notice: () => {}, emit: () => {}, kick: () => {}, name, log: () => {} });
	const good = s.file({ key: "good" });
	const dir = path.join(s.house.runsDir(), "proposals", "browser", "pending");
	const bad: [string, (c: Record<string, unknown>) => unknown][] = [
		["no form", ({ form: _f, ...rest }) => rest],
		["a field of the wrong type", (c) => ({ ...c, form: { ...(c.form as object), fields: [{ label: "x", name: "n", type: "text", value: 5, hidden: false, by: "persona" }] } })],
		["fields that are not a list", (c) => ({ ...c, form: { ...(c.form as object), fields: "none" } })],
		["an unknown state", (c) => ({ ...c, state: "sent" })],
		["an origin with no sender", (c) => ({ ...c, origin: {} })],
		["a clock that is a string", (c) => ({ ...c, asked_ms: "yesterday" })],
		["an unknown reason", (c) => ({ ...c, reason: "because" })],
	];
	const ids: string[] = [];
	for (const [i, [, make]] of bad.entries()) {
		const id = `browser_01ARZ3NDEKTSV4RRFFQ69G5F${String.fromCharCode(65 + i)}${i}`;
		ids.push(id);
		fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(make({ ...good, id })));
	}
	// A good card filed under another card's name is not that card.
	const renamed = `browser_01ARZ3NDEKTSV4RRFFQ69G5FAX`;
	fs.writeFileSync(path.join(dir, `${renamed}.json`), JSON.stringify(good));
	ids.push(renamed);
	for (let n = 0; n < 3; n++) {
		assert.deepEqual(cards.list().map((x) => x.id), [good.id]);
		assert.doesNotThrow(() => cards.reconcile(() => undefined));
		assert.doesNotThrow(() => cards.list().map((x) => browserCardJson(x, name, "alex", s.t.now)));
	}
	for (const id of ids) {
		assert.equal(cards.read(id), undefined, id);
		assert.equal(cards.answer(id, "reject", {}).status, 404, id);
		assert.equal(cards.wokenBy("ops", [wakeId(id)]), undefined);
	}
	assert.equal(logs.filter((l) => /^WARN skipped .*browser_\w+\.json: it (is not a browser card|has an id that does not match its file name), so it is not shown$/.test(l)).length, ids.length, "one WARN for each, however often the folder is read");
	assert.equal(cards.count(), 1);
	unset();
});

test("Send on a card whose persona is gone or has no browser any more is a 409 with that sentence and the row says it cannot be sent; Refuse still works", () => {
	const s = setup();
	const ghost = s.file({ persona: "ghost", key: "g" });
	const body = { hash: ghost.hash, sends: sendsHash(ghost) };
	assert.deepEqual(s.cards.answer(ghost.id, "once", body), { status: 409, body: { error: "ghost is gone or has no browser any more; this card cannot be sent." } });
	assert.equal(s.cards.read(ghost.id)!.card.state, "later", "nothing was allowed");
	assert.equal(s.house.scan("ghost").messages.length, 0, "and nobody was woken");
	assert.equal(browserCardJson(ghost, name, "alex", s.t.now, s.cards.canSend("ghost")).sendable, false);
	assert.equal(s.cards.answer(ghost.id, "reject", {}).status, 200);
	// A persona that is there but lost the browser.
	const h = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [browser]\n") });
	const cards = new BrowserCards({ house: h, boot: "boot-1", now: () => s.t.now, notice: () => {}, emit: () => {}, kick: () => {}, name, log: () => {}, canSend: () => false });
	const r = cards.file(s.input({ key: "x" }));
	assert.ok("card" in r);
	assert.deepEqual(cards.answer(r.card.id, "once", { hash: r.card.hash, sends: sendsHash(r.card) }), { status: 409, body: { error: "Ops is gone or has no browser any more; this card cannot be sent." } });
	assert.equal(browserCardJson(r.card, name, "alex", s.t.now, cards.canSend("ops")).sendable, false);
	const fine = s.file({ key: "fine" });
	assert.equal(browserCardJson(fine, name, "alex", s.t.now, s.cards.canSend("ops")).sendable, true);
});

test("browserCardJson: who asked is said once, the times are the notices' 24-hour form, and a card that went on after its wait keeps when the wait ended", async () => {
	const s = setup();
	const you = (id: string) => (id === "alex" ? "you" : id);
	let n = 0;
	const asked = (over: Partial<FileInput>) => browserCardJson(s.file({ key: `k${++n}`, run: `r${n}`, ...over }), you, "alex", s.t.now);
	assert.equal(asked({}).asked_line, null, "his words are shown on the card, so it does not say he asked");
	assert.equal(asked({ words: undefined as unknown as string }).asked_line, "From a run you started.");
	assert.equal(asked({ origin: { from: "scout", hop: 0, quote: "q" } }).asked_line, "scout asked.");
	assert.equal(asked({}).asked, "You asked.", "the Home list line keeps what it read");
	const s2 = setup();
	const c = s2.file({ key: "w", run: "rw", wait_until: Date.parse("2026-11-19T14:05:00") });
	assert.equal(browserCardJson(c, name, "alex", s2.t.now).wait_at, "14:05");
	const waited = s2.cards.wait(c.id, { ...WAIT(c.id).i, ms: 20 });
	assert.equal(await waited, "timeout");
	const later = s2.cards.read(c.id)!.card;
	assert.deepEqual([later.state, later.why_later, browserCardJson(later, name, "alex", s2.t.now).wait_at], ["later", "timeout", "14:05"]);
	const a = s2.file({ key: "a", run: "ra" });
	s2.cards.answer(a.id, "once", { hash: a.hash, sends: sendsHash(a) });
	assert.match(browserCardJson(s2.cards.read(a.id)!.card, name, "alex", s2.t.now).allowed_until!, /^\w{3} \d\d:\d\d$/);
	assert.equal(browserCardJson(a, name, "alex", s2.t.now).allowed_until, null);
});

test("the count is the cards he can answer: later and waiting, not a card he sent (allowed, live or being pressed)", async () => {
	const s = setup();
	const l = s.file({ key: "l" });
	const w = s.file({ key: "w", wait_until: s.t.now + 60_000 });
	assert.equal(s.cards.count(), 2);
	void s.cards.wait(w.id, WAIT(w.id).i);
	s.cards.answer(w.id, "once", { hash: w.hash, sends: sendsHash(w) });
	assert.equal(s.cards.read(w.id)!.card.state, "live");
	assert.equal(s.cards.count(), 1);
	s.cards.press(w.id, { runId: "run-1", messages: [] });
	assert.equal(s.cards.read(w.id)!.card.state, "pressing");
	assert.equal(s.cards.count(), 1, "a card being pressed is not asked about either, as the page has it");
	s.cards.answer(l.id, "once", { hash: l.hash, sends: sendsHash(l) });
	assert.equal(s.cards.count(), 0);
});

test("a card file that does not parse is moved aside and told once, one not named like a card is skipped, and the rest still read; the count leaves out an allowed card", () => {
	const { cards, file, house } = setup();
	const told: string[] = [];
	const unset = setQuarantineReport(house.root, (from, to, why) => void told.push(`${path.basename(from)} ${path.basename(to)} ${why}`));
	const dir = path.join(house.runsDir(), "proposals", "browser", "pending");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "browser_NOTACARD.json"), "{}");
	fs.writeFileSync(path.join(dir, "browser_01ARZ3NDEKTSV4RRFFQ69G5FAV.json"), "{not json");
	fs.writeFileSync(path.join(dir, "notes.txt"), "x");
	const c = file();
	assert.deepEqual(cards.list().map((x) => x.id), [c.id]);
	assert.deepEqual(cards.list().map((x) => x.id), [c.id], "read again");
	assert.equal(told.length, 1, "told once");
	assert.match(told[0], /^browser_01ARZ3NDEKTSV4RRFFQ69G5FAV\.json browser_01ARZ3NDEKTSV4RRFFQ69G5FAV\.json\.corrupt-\S+ it is not JSON$/);
	const names = fs.readdirSync(dir);
	assert.ok(!names.includes("browser_01ARZ3NDEKTSV4RRFFQ69G5FAV.json") && names.some((n) => n.startsWith("browser_01ARZ3NDEKTSV4RRFFQ69G5FAV.json.corrupt-")), "kept beside under a new name");
	assert.ok(names.includes("browser_NOTACARD.json"), "a file not named like a card is left alone");
	unset();
	assert.equal(cards.count(), 1);
	cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(cards.count(), 0, "an allowed card is not a card waiting on him");
	assert.equal(cards.list().length, 1, "but he can take it back");
});

// ---- the live wait: a run holds its page and waits for his answer ----

const waiting = (s: ReturnType<typeof setup>, over: Partial<FileInput> = {}) => s.file({ wait_until: s.t.now + 60_000, ...over });
const WAIT = (id: string, over: Partial<Parameters<BrowserCards["wait"]>[1]> = {}) => ({ id, i: { ms: 60_000, run: "run-1", live: () => true, pollMs: 20, ...over } });

test("a waiting card: his Send ends the wait at once with 202, the card is allowed for the run holding the page, and the press goes", async () => {
	const s = setup();
	const c = waiting(s);
	assert.equal(c.state, "waiting");
	assert.match(s.notices[0].text, /^Ops asks you to send a form on tasca\.pt; it waits until \d\d:\d\d, then goes on without it\. Send it or refuse it on the Approvals page \(card browser_/);
	const w = WAIT(c.id);
	const waited = s.cards.wait(w.id, w.i);
	const t0 = Date.now();
	const r = s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(r.status, 202);
	assert.deepEqual(r.body, { ok: true, message: "Ops sends it now if the page is unchanged; you get a notice if it does not go." });
	assert.equal(await waited, "allowed");
	assert.ok(Date.now() - t0 < 500);
	const now = s.cards.read(c.id)!.card;
	assert.deepEqual([now.state, now.allow_until, now.allowed_ms], ["live", undefined, s.t.now]);
	assert.equal(s.cards.press(c.id, { runId: "run-2", messages: [wakeId(c.id)] }), false, "no other run presses it, a wake message or not");
	assert.equal(s.cards.press(c.id, { runId: "run-1", messages: [] }), true, "the run that waited presses it, with no wake message");
	assert.equal(s.house.scan("ops").messages.filter((m) => m.meta.id === wakeId(c.id)).length, 0, "no wake: the run is there");
	s.cards.settle(c.id, "done", true);
	assert.equal(s.cards.read(c.id)!.card.decision, "sent");
	assert.equal(s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) }).status, 404);
});

test("a waiting card: two Sends at once are one 202 and one 409, and a Refuse ends the wait as refused with his reason on the card", async () => {
	const s = setup();
	const c = waiting(s);
	const waited = s.cards.wait(c.id, WAIT(c.id).i);
	const body = { hash: c.hash, sends: sendsHash(c) };
	assert.deepEqual([s.cards.answer(c.id, "once", body).status, s.cards.answer(c.id, "once", body).status], [202, 409]);
	assert.equal(await waited, "allowed");
	const d = waiting(s, { key: "d" });
	const waitedD = s.cards.wait(d.id, WAIT(d.id).i);
	assert.equal(s.cards.answer(d.id, "reject", { message: "no, not that" }).status, 200);
	assert.equal(await waitedD, "refused");
	assert.deepEqual([s.cards.read(d.id)!.card.decision, s.cards.read(d.id)!.card.note], ["declined", "no, not that"]);
});

test("a wait ends on its time, on a steer, on the browser closing and on an abort, and the card is then one for later with the reason; his Send after that wakes the persona", async () => {
	for (const [how, why, drive] of [
		["timeout", "timeout", (_s: ReturnType<typeof setup>) => ({ ms: 40 })],
		["steer", "steer", (s: ReturnType<typeof setup>) => (setTimeout(() => s.cards.steered("run-1"), 20), {})],
		["closed", "closed", (_s: ReturnType<typeof setup>) => ({ live: () => false })],
		["stopped", "stopped", (_s: ReturnType<typeof setup>) => ({ signal: AbortSignal.timeout(20) })],
	] as const) {
		const s = setup();
		const c = waiting(s);
		const t0 = Date.now();
		assert.equal(await s.cards.wait(c.id, { ...WAIT(c.id).i, ...drive(s) }), how);
		assert.ok(Date.now() - t0 < 500, how);
		const later = s.cards.read(c.id)!.card;
		assert.deepEqual([later.state, later.why_later, later.wait_until], ["later", why, c.wait_until], how);
		const r = s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
		assert.equal(r.status, 200, how);
		assert.ok(s.house.scan("ops").messages.some((m) => m.meta.id === wakeId(c.id)), `${how}: his Send wakes the persona`);
	}
	// A steer of another run leaves the wait alone.
	const s = setup();
	const c = waiting(s);
	const p = s.cards.wait(c.id, { ...WAIT(c.id).i, ms: 80 });
	s.cards.steered("another-run");
	assert.equal(await p, "timeout");
	// An abort that came before the wait ends it before it starts.
	const d = waiting(s, { key: "d" });
	assert.equal(await s.cards.wait(d.id, { ...WAIT(d.id).i, signal: AbortSignal.abort() }), "stopped");
});

test("a card that took too long and a new Send: a waiting card whose run is gone is allowed for the next try, not pressed now", () => {
	const s = setup();
	const c = waiting(s);
	const r = s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	assert.equal(r.status, 200, "no run holds its page in this process: it is a later card");
	assert.ok(s.cards.read(c.id)!.card.allow_until !== undefined);
});

test("a card he sent for a run that waited and that did not go is dropped: the step is asked again and he is asked by a new card", () => {
	const s = setup();
	const c = waiting(s);
	void s.cards.wait(c.id, WAIT(c.id).i);
	s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) });
	s.cards.drop(c.id);
	assert.equal(s.cards.read(c.id)!.card.decision, "stale");
	// An allowance for a woken run is not dropped: it holds until the run ends.
	const l = s.file({ key: "later" });
	s.cards.answer(l.id, "once", { hash: l.hash, sends: sendsHash(l) });
	s.cards.drop(l.id);
	assert.equal(s.cards.read(l.id)!.card.state, "allowed");
});

// ---- a live Send is its own state, owned by the run that waited ----

const wakeFiles = (s: ReturnType<typeof setup>, id: string) => s.house.scan("ops").messages.filter((m) => m.meta.id === wakeId(id)).length + (fs.existsSync(path.join(s.house.inbox("ops"), "done", `${wakeId(id)}.md`)) ? 1 : 0);
const sendLive = async (s: ReturnType<typeof setup>, over: Partial<FileInput> = {}) => {
	const c = waiting(s, over);
	const waited = s.cards.wait(c.id, WAIT(c.id).i);
	assert.equal(s.cards.answer(c.id, "once", { hash: c.hash, sends: sendsHash(c) }).status, 202);
	assert.equal(await waited, "allowed");
	return c;
};

test("a live Send: a sweep between it and the press writes no wake and rebinds nothing, only the waiting run presses, and a stray wake id opens nothing", async () => {
	const s = setup();
	const c = await sendLive(s);
	s.cards.reconcile(() => ["m1"], (p) => (p === "ops" ? "run-1" : undefined));
	s.cards.reconcile(() => ["m1"], (p) => (p === "ops" ? "run-1" : undefined));
	assert.equal(wakeFiles(s, c.id), 0, "no wake for a card its waiter is about to press");
	const live = s.cards.read(c.id)!.card;
	assert.deepEqual([live.state, live.boot, live.allow_until], ["live", "boot-1", undefined]);
	assert.equal(s.cards.allowance({ persona: "ops", key: c.key, messages: [wakeId(c.id)] }), undefined, "a live card is not an allowance for a woken run");
	assert.equal(s.cards.press(c.id, { runId: "run-2", messages: [wakeId(c.id)] }), false);
	assert.equal(s.cards.press(c.id, { runId: "run-1", messages: [] }), true);
	s.cards.settle(c.id, "done", true);
	assert.equal(s.cards.read(c.id)!.card.decision, "sent");
	s.cards.reconcile(() => undefined, () => undefined);
	assert.equal(wakeFiles(s, c.id), 0, "and none after it either");
});

test("a live Send whose run is gone before the press ends interrupted with a notice, and is not woken for", async () => {
	const s = setup();
	const c = await sendLive(s);
	const before = s.notices.length;
	s.cards.reconcile(() => undefined, () => undefined);
	assert.deepEqual([s.cards.read(c.id)!.card.decision, s.cards.read(c.id)!.done], ["interrupted", true]);
	assert.equal(s.notices.length - before, 1);
	assert.equal(s.notices.at(-1)!.text, `Ops's form on card ${c.id} on tasca.pt was not sent: the run ended before it could press it.`);
	assert.equal(s.notices.at(-1)!.id, `browser-card-end-${c.id}`);
	assert.equal(wakeFiles(s, c.id), 0);
	assert.equal(s.cards.press(c.id, { runId: "run-1", messages: [] }), false);
	// Another run active for the persona is not the waiter.
	const d = await sendLive(s, { key: "d", run: "run-5" });
	s.cards.reconcile(() => undefined, () => "run-6");
	assert.equal(s.cards.read(d.id)!.card.decision, "interrupted");
});

test("a restart with a live Send not yet pressed ends it with that notice and a month later nothing of it is usable and no wake or date was written", async () => {
	const s = setup();
	const c = await sendLive(s);
	const next = new BrowserCards({ house: s.house, boot: "boot-2", now: () => s.t.now + 30 * 24 * 3_600_000, notice: (text, id) => void s.notices.push({ text, id }), emit: () => {}, kick: () => {}, name, log: () => {} });
	next.reconcile(() => undefined);
	next.reconcile(() => undefined);
	assert.equal(next.read(c.id)!.card.decision, "interrupted");
	assert.equal(s.notices.filter((n) => n.id === `browser-card-end-${c.id}`).length, 1);
	assert.match(s.notices.at(-1)!.text, /was not sent: the run ended before it could press it\.$/);
	assert.equal(wakeFiles(s, c.id), 0);
	assert.equal(next.allowance({ persona: "ops", key: c.key, messages: [wakeId(c.id)] }), undefined);
	assert.equal(next.press(c.id, { runId: "run-1", messages: [wakeId(c.id)] }), false);
});

test("an allowed card that has no clock is not one this code makes: a sweep ends it with that notice and writes no wake", () => {
	const s = setup();
	const c = s.file();
	const dir = path.join(s.house.runsDir(), "proposals", "browser", "pending");
	fs.writeFileSync(path.join(dir, `${c.id}.json`), JSON.stringify({ ...c, state: "allowed", allowed_ms: s.t.now }));
	s.cards.reconcile(() => undefined);
	assert.equal(s.cards.read(c.id)!.card.decision, "interrupted");
	assert.equal(wakeFiles(s, c.id), 0);
});
