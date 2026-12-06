// The rule for a paused document request (src/browser-veto.ts), as a pure function: one test for each row of the decision
// table of the plan, the grant's matching, and the sentences. No browser, no container.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import { test } from "node:test";
import { capSentence, decide, MAX_BODY, MAX_STOPPED_STEPS, noteSentence, parsePaused, stopSentence, where, type Grant, type Input, type Paused, type Verdict } from "../src/browser-veto.ts";
import { sha256 } from "../src/text.ts";

const URL1 = "https://example.com/page";
/** A paused request on tab t1: a GET with no reason, nothing touched, no run of the runtime's own navigation. */
type Over = Partial<Omit<Input, "p">> & { p?: Partial<Paused> };
const input = (over: Over = {}): Input => ({
	p: { requestId: "R1", sessionId: "S1", method: "GET", url: "https://example.com/next", frameId: "F1", ...over.p },
	tab: { id: "t1", own: 0, popupFirst: false },
	now: 0,
	anyTouched: false,
	hop: false,
	...Object.fromEntries(Object.entries(over).filter(([k]) => k !== "p")),
});
const verdict = (over: Over = {}): Verdict => decide(input(over));
const abort = (stop?: string, closeTab = false) => ({ act: "abort", ...(stop ? { stop } : {}), ...(closeTab ? { closeTab: true } : {}) });
const picks = (v: Verdict) => ({ act: v.act, ...("stop" in v && v.stop ? { stop: v.stop } : {}), ...("closeTab" in v && v.closeTab ? { closeTab: true } : {}) });

test("decide 1: a session that is not an armed page session aborts, with nothing recorded as a stop", () => {
	assert.deepEqual(picks(verdict({ tab: undefined })), abort());
});

test("decide 2: a redirect hop of a request already continued goes on, even after input and as a POST", () => {
	assert.deepEqual(picks(verdict({ hop: true, anyTouched: true, reason: "formSubmissionPost", p: { method: "POST" } })), { act: "continue" });
});

const field = (name: string, value: string, hidden = false) => ({ name, sha: sha256(value), hidden });
/** A grant for a POST to /book of two visible fields and a hidden token, and the paused request that is exactly it. */
const grant: Grant = { tab: "t1", frameId: "F1", loaderId: "L1", method: "POST", to: "https://example.com/book", fields: [field("name", "Ana"), field("csrf", "tok", true), field("party", "2")], until: 10_000, bindHash: "h" };
const post = (body: string, over: Over = {}): Over => ({ anyTouched: true, reason: "formSubmissionPost", loaderId: "L1", grant, now: 1000, p: { method: "POST", url: "https://example.com/book", postData: body, contentType: "application/x-www-form-urlencoded" }, ...over });
const SENT = "name=Ana&csrf=tok&party=2";

test("decide 3: a grant goes on for exactly the form it names, once: its frame and document, method, address and every field", () => {
	assert.deepEqual(verdict(post(SENT)), { act: "continue", grantUsed: true });
	// A second match: the caller dropped the grant when it was used, and the form is stopped like any other.
	assert.deepEqual(picks(verdict(post(SENT, { grant: undefined }))), abort("form"));
	// What was typed arrives encoded: spaces as +, non-ASCII as UTF-8, a line break as CRLF.
	const typed: Grant = { ...grant, fields: [field("name", "Zoë & co"), field("note", "a\r\nb")] };
	assert.equal(verdict(post("name=Zo%C3%AB+%26+co&note=a%0D%0Ab", { grant: typed })).act, "continue");
	assert.equal(verdict(post("name=Zo%C3%AB+%26+co&note=a%0Ab", { grant: typed })).act, "continue", "a bare line feed is read as the CRLF the encoder makes");
	// A GET compares the origin and the path, and the query is the fields.
	const get: Grant = { ...grant, method: "GET", to: "https://example.com/search", fields: [field("q", "a b")] };
	const search = (q: string): Over => ({ anyTouched: true, reason: "formSubmissionGet", loaderId: "L1", grant: get, now: 1000, p: { method: "GET", url: `https://example.com/search${q}` } });
	assert.equal(verdict(search("?q=a+b")).act, "continue");
	assert.equal(verdict(search("?q=a%20b#frag")).act, "continue");
	for (const q of ["", "?q=a+c", "?q=a+b&extra=1", "?q=a+b&q=a+b", "?x=a+b"]) assert.deepEqual(picks(verdict(search(q))), abort("form"), `GET ${q}`);
});

test("decide 3: a grant is not matched by another address, method, field, frame, document or tab, nor by a body it cannot read, nor after it ended", () => {
	const stopped = (over: Over) => assert.deepEqual(picks(verdict(over)), abort("form"));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/other", postData: SENT, contentType: "application/x-www-form-urlencoded" } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book?x=1", postData: SENT, contentType: "application/x-www-form-urlencoded" } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://other.example/book", postData: SENT, contentType: "application/x-www-form-urlencoded" } }));
	stopped(post(SENT, { p: { method: "PUT", url: "https://example.com/book", postData: SENT, contentType: "application/x-www-form-urlencoded" } }));
	stopped(post("name=Ana&csrf=tok&party=2&extra=1"));
	stopped(post("name=Ana&csrf=tok"));
	stopped(post("name=Eve&csrf=tok&party=2"));
	stopped(post("name=Ana&party=2&csrf=tok"));
	stopped(post("csrf=tok&name=Ana&party=2"));
	stopped(post("name=Ana&csrf=tok&party=2&party=2"));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book", postData: SENT, contentType: "multipart/form-data; boundary=x" } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book", postData: SENT, contentType: "text/plain" } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book", postData: SENT } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book", contentType: "application/x-www-form-urlencoded" } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book", bodyCut: true, contentType: "application/x-www-form-urlencoded" } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book", postData: SENT, contentType: "application/x-www-form-urlencoded", urlCut: true } }));
	stopped(post(SENT, { p: { method: "POST", url: "https://example.com/book", postData: SENT, contentType: "application/x-www-form-urlencoded", frameId: "F2" } }));
	stopped(post(SENT, { loaderId: "L2" }));
	stopped(post(SENT, { loaderId: undefined }));
	stopped(post(SENT, { tab: { id: "t2", own: 0, popupFirst: false } }));
	assert.deepEqual(picks(verdict(post(SENT, { tab: { id: "t1", own: 0, popupFirst: true, opener: "t1" } }))), abort("formTab", true), "a new tab's first request is not the grant's");
	stopped(post(SENT, { reason: "scriptInitiated" }));
	stopped(post(SENT, { now: 10_001 }));
	assert.equal(verdict(post(SENT, { now: 10_000 })).act, "continue", "the grant lives up to its last millisecond");
	// An urlencoded type with a parameter is still urlencoded; the name of the type is not case-sensitive.
	assert.equal(verdict(post(SENT, { p: { method: "POST", url: "https://example.com/book", postData: SENT, contentType: "Application/X-WWW-Form-Urlencoded; charset=UTF-8" } })).act, "continue");
	// No reason at all is a POST's, as measured; for a GET it is not a form's.
	assert.equal(verdict(post(SENT, { reason: undefined })).act, "continue");
	const get: Grant = { ...grant, method: "GET", to: "https://example.com/search", fields: [] };
	assert.deepEqual(picks(verdict({ anyTouched: true, loaderId: "L1", grant: get, now: 1000, p: { method: "GET", url: "https://example.com/search" } })), abort("unclear"));
});

test("decide 3: a hidden field is bound by its name and place, a visible one by its value; a cut address never matches, even when its first 20,000 characters are the granted query", () => {
	assert.equal(verdict(post("name=Ana&csrf=another-token&party=2")).act, "continue", "a page that fills a token in on submit still goes");
	assert.equal(verdict(post("name=Ana&csrf=&party=2")).act, "continue");
	assert.deepEqual(picks(verdict(post("name=Ana&other=tok&party=2"))), abort("form"), "a hidden field under another name is another field");
	// "https://example.com/search?q=" is 29 characters: with 19,971 more the address is exactly 20,000.
	const q = "q=" + "a".repeat(19_971);
	const get: Grant = { ...grant, method: "GET", to: "https://example.com/search", fields: [field("q", "a".repeat(19_971))] };
	const raw = (tail: string) => ({ requestId: "R1", request: { url: `https://example.com/search?${q}${tail}`, method: "GET" }, frameId: "F1", resourceType: "Document" });
	const via = (tail: string) => decide(input({ anyTouched: true, reason: "formSubmissionGet", loaderId: "L1", grant: get, now: 1000, p: parsePaused(raw(tail), "S1")! }));
	assert.equal(via("").act, "continue", "the address that is exactly the granted query goes");
	const cut = via("&b");
	assert.equal(parsePaused(raw("&b"), "S1")!.urlCut, true);
	assert.deepEqual(picks(cut), abort("form"), "20,001 characters or more, whose first 20,000 are the granted query, is stopped");
});

test("decide 2: a hop of a granted request that is not a GET and goes to another origin is stopped as a redirect; a same-origin 307, a 302 or 303 (a GET) and every hop of an ungranted request go on", () => {
	const hop = (over: Over) => verdict({ hop: true, anyTouched: true, p: { method: "POST", url: "https://example.com/confirm", redirectedRequestId: "R0" }, ...over });
	assert.deepEqual(picks(hop({ hopOf: "https://example.com", p: { method: "POST", url: "https://other.example/confirm" } })), abort("redirect"));
	assert.deepEqual(picks(hop({ hopOf: "https://example.com", p: { method: "PUT", url: "https://example.com:8443/confirm" } })), abort("redirect"), "another port is another origin");
	assert.deepEqual(picks(hop({ hopOf: "https://example.com", p: { method: "POST", url: "not a url" } })), abort("redirect"), "an address that cannot be read is another origin");
	assert.deepEqual(picks(hop({ hopOf: "https://example.com" })), { act: "continue" }, "the same origin, another path");
	assert.deepEqual(picks(hop({ hopOf: "https://example.com", p: { method: "GET", url: "https://other.example/confirm" } })), { act: "continue" }, "a GET carries no fields");
	assert.deepEqual(picks(hop({ p: { method: "POST", url: "https://other.example/confirm" } })), { act: "continue" }, "the hops of a request that was not granted are the page's own");
});

test("decide 4: a POST while the runtime's own navigation is under way aborts: a reload or a history move never posts", () => {
	assert.deepEqual(picks(verdict({ tab: { id: "t1", own: 1, popupFirst: false }, p: { method: "POST" } })), abort("form"));
	assert.deepEqual(picks(verdict({ tab: { id: "t1", own: 1, popupFirst: false }, p: { method: "GET" } })), { act: "continue" });
});

test("decide 5: a new tab's first request that is a form: aborted and the tab closed when a tab was touched, goes on when none was", () => {
	const popup = { id: "t2", own: 0, popupFirst: true };
	assert.deepEqual(picks(verdict({ tab: popup, anyTouched: true, p: { method: "POST" } })), abort("formTab", true));
	assert.deepEqual(picks(verdict({ tab: popup, anyTouched: true, reason: "formSubmissionGet", p: { method: "GET" } })), abort("formTab", true));
	assert.deepEqual(picks(verdict({ tab: popup, anyTouched: false, p: { method: "POST" } })), { act: "continue" });
});

test("decide 6: a new tab's first GET goes on when nothing is touched or it is the link the step pressed; anything else aborts and closes the tab", () => {
	const popup = { id: "t2", own: 0, popupFirst: true };
	assert.deepEqual(picks(verdict({ tab: popup, anyTouched: false })), { act: "continue" });
	assert.deepEqual(picks(verdict({ tab: popup, anyTouched: true, expect: "https://example.com/next", p: { url: "https://example.com/next#top" } })), { act: "continue" }, "the pressed link, a fragment apart");
	assert.deepEqual(picks(verdict({ tab: popup, anyTouched: true, expect: "https://example.com/other" })), abort("tab", true));
	assert.deepEqual(picks(verdict({ tab: popup, anyTouched: true })), abort("tab", true), "no link pressed at all");
});

test("decide 7 and 8: a form (a reason of a submission, or any method but GET) aborts only when a tab is touched", () => {
	for (const over of [{ reason: "formSubmissionPost" }, { reason: "formSubmissionGet" }, { p: { method: "POST" } }, { p: { method: "PUT" } }] as const) {
		assert.deepEqual(picks(verdict({ ...over, anyTouched: true })), abort("form"), JSON.stringify(over));
		assert.deepEqual(picks(verdict({ ...over, anyTouched: false })), { act: "continue" }, `${JSON.stringify(over)} before any input`);
	}
});

test("decide 9: a GET with a reason that is not a form goes on after input: links, scripts, meta refresh, reloads", () => {
	for (const reason of ["anchorClick", "scriptInitiated", "metaTagRefresh", "initialFrameNavigation", "reload", "httpHeaderRefresh", "other"])
		assert.deepEqual(picks(verdict({ reason, anyTouched: true })), { act: "continue" }, reason);
});

test("decide 9: a reason this rule does not know is no reason: after input the GET is stopped as unclear, and before it or in the runtime's own navigation it goes on", () => {
	for (const reason of ["unknownThing", "", "formSubmission", "anchorclick", "x".repeat(40)]) {
		assert.deepEqual(picks(verdict({ reason, anyTouched: true })), abort("unclear"), JSON.stringify(reason));
		assert.deepEqual(picks(verdict({ reason, anyTouched: false })), { act: "continue" }, `${JSON.stringify(reason)} before input`);
		assert.deepEqual(picks(verdict({ reason, anyTouched: true, tab: { id: "t1", own: 1, popupFirst: false } })), { act: "continue" }, `${JSON.stringify(reason)} in the runtime's own navigation`);
	}
});

test("decide 10 and 11: a GET with no reason goes on when the runtime's own navigation is under way or nothing is touched, and aborts as unclear otherwise", () => {
	assert.deepEqual(picks(verdict({ anyTouched: true, tab: { id: "t1", own: 1, popupFirst: false } })), { act: "continue" });
	assert.deepEqual(picks(verdict({ anyTouched: false })), { act: "continue" });
	assert.deepEqual(picks(verdict({ anyTouched: true })), abort("unclear"));
});

test("decide: a verdict is always continue or abort, and no row lets a form after input through", () => {
	const reasons = [undefined, "formSubmissionPost", "formSubmissionGet", "anchorClick", "scriptInitiated", "other", "reload"];
	for (const method of ["GET", "POST", "PUT", "DELETE"])
		for (const reason of reasons)
			for (const popupFirst of [false, true])
				for (const own of [0, 1])
					for (const expect of [undefined, "https://example.com/next"]) {
						const v = verdict({ reason, anyTouched: true, expect, tab: { id: "t1", own, popupFirst }, p: { method } });
						const form = method !== "GET" || reason?.startsWith("formSubmission");
						if (form && !popupFirst) assert.equal(v.act, "abort", `${method} ${reason} own=${own}`);
						if (form && popupFirst) assert.equal(v.act, "abort", `a form into a new tab: ${method} ${reason}`);
					}
});

test("parsePaused: a request is read with type checks, and anything else is not a request", () => {
	const ok = { requestId: "R1", request: { url: URL1, method: "post" }, frameId: "F1", resourceType: "Document", redirectedRequestId: "R0" };
	assert.deepEqual(parsePaused(ok, "S1"), { requestId: "R1", sessionId: "S1", method: "POST", url: URL1, frameId: "F1", redirectedRequestId: "R0" });
	assert.equal(parsePaused({ ...ok, resourceType: "Script" }, "S1"), undefined);
	assert.equal(parsePaused({ ...ok, request: { url: 5, method: "GET" } }, "S1"), undefined);
	assert.equal(parsePaused({ ...ok, request: null }, "S1"), undefined);
	assert.equal(parsePaused({ ...ok, frameId: 3 }, "S1"), undefined);
	assert.equal(parsePaused("x", "S1"), undefined);
	assert.equal(parsePaused({ ...ok, requestId: "" }, "S1"), undefined);
});

test("parsePaused: the body of a POST, whether it is whole, its type read whatever the case of the header, and an address over 20,000 characters marked cut", () => {
	const ok = (r: object) => ({ requestId: "R1", request: { url: URL1, method: "POST", ...r }, frameId: "F1", resourceType: "Document" });
	assert.deepEqual(parsePaused(ok({ postData: "a=1", hasPostData: true, headers: { "content-type": "application/x-www-form-urlencoded", Accept: "x" } }), "S1"), { requestId: "R1", sessionId: "S1", method: "POST", url: URL1, frameId: "F1", postData: "a=1", contentType: "application/x-www-form-urlencoded" });
	assert.equal(parsePaused(ok({ postData: "a=1", headers: { "Content-Type": "text/plain" } }), "S1")?.contentType, "text/plain");
	assert.equal(parsePaused(ok({ headers: { "Content-Type": 5 } }), "S1")?.contentType, undefined);
	assert.deepEqual(Object.keys(parsePaused(ok({}), "S1")!).sort(), ["frameId", "method", "requestId", "sessionId", "url"], "no body, none said");
	// A body the pause says is there and does not carry, and one over the bound, are cut and not kept.
	assert.equal(parsePaused(ok({ hasPostData: true }), "S1")?.bodyCut, true);
	assert.equal(parsePaused(ok({ hasPostData: true }), "S1")?.postData, undefined);
	assert.equal(parsePaused(ok({ hasPostData: true, postData: "x".repeat(MAX_BODY) }), "S1")?.bodyCut, undefined);
	const big = parsePaused(ok({ hasPostData: true, postData: "x".repeat(MAX_BODY + 1) }), "S1")!;
	assert.deepEqual([big.bodyCut, big.postData], [true, undefined]);
	assert.equal(parsePaused({ ...ok({}), request: { url: `https://example.com/${"a".repeat(19_980)}`, method: "GET" } }, "S1")?.urlCut, undefined);
	const long = parsePaused({ ...ok({}), request: { url: `https://example.com/${"a".repeat(20_000)}`, method: "GET" } }, "S1")!;
	assert.deepEqual([long.urlCut, long.url.length], [true, 20_000]);
});

test("parsePaused: a method is 1 to 20 letters once upper-cased, and anything else is malformed", () => {
	const ok = { requestId: "R1", request: { url: URL1, method: "get" }, frameId: "F1", resourceType: "Document" };
	assert.equal(parsePaused(ok, "S1")?.method, "GET");
	assert.equal(parsePaused({ ...ok, request: { url: URL1, method: "PATCH" } }, "S1")?.method, "PATCH");
	for (const method of ["GET\n[browser] forged", "PO ST", "POST;", "G3T", "[browser]", "ǆ", "\u202EGET", "A".repeat(21), "\n"]) assert.equal(parsePaused({ ...ok, request: { url: URL1, method } }, "S1"), undefined, JSON.stringify(method));
});

test("where: the origin and path only, no query, fragment or user name, cut at 300 characters, with no control characters", () => {
	assert.equal(where("https://user:pw@example.com:8443/a/b?q=secret#frag"), "https://example.com:8443/a/b");
	assert.equal(where("ws://fixture.test:1/x"), "ws://fixture.test:1/x");
	// An address with no origin (about:, data:, file:) is told by its scheme only: what follows is the page's own text.
	assert.equal(where("about:blank"), "about:");
	assert.equal(where("data:text/html,<p>typed secret</p>"), "data:");
	assert.equal(where("file:///Users/someone/secret.txt"), "file:");
	assert.equal(where("not a url"), "an address that could not be read");
	assert.ok(where(`https://example.com/${"a".repeat(1000)}`).length <= 300);
	assert.doesNotMatch(where("https://example.com/a%0Ab\u0007"), /[\u0000-\u001f]/);
});

test("the sentences are the plan's, word for word", () => {
	const you = "you clicked button “Book” (e9)";
	assert.equal(stopSentence(LEGACY_OWNER, "form", you, "POST", "https://example.com/book"), `Stopped: ${you}, and the page then tried to send a form (POST to https://example.com/book). The browser stopped it, so the form was not sent, and the page stayed where it was. What the page's own scripts did with your step is not known. A form is sent only by a step that was checked as sending it, and this one was not: do not try again, or another way. Tell Alex with bots_send what the form would send, and on which site.`);
	assert.equal(stopSentence(LEGACY_OWNER, "formTab", you, "GET", "https://example.com/book"), `Stopped: ${you}, and the page then tried to send a form into a new tab (GET to https://example.com/book). The browser stopped it and closed the tab, so the form was not sent. What the page's own scripts did with your step is not known. A form is sent only by a step that was checked as sending it, and this one was not: do not try again, or another way. Tell Alex with bots_send what the form would send, and on which site.`);
	for (const [kind, what] of [["form", "send a form (POST to https://example.com/book). The browser stopped it, so the form was not sent, and the page stayed where it was."], ["formTab", "send a form into a new tab (POST to https://example.com/book). The browser stopped it and closed the tab, so the form was not sent."]] as const)
		assert.equal(stopSentence(LEGACY_OWNER, kind, you, "POST", "https://example.com/book", true), `Stopped: ${you}, and the page then tried to ${what} What the page's own scripts did with your step is not known. A form goes only exactly as a check read it for this step, and this one did not: do not try again, or another way. Tell Alex with bots_send what the form would send, and on which site.`);
	assert.equal(stopSentence(LEGACY_OWNER, "tab", you, "GET", "https://example.com/x"), `Stopped: ${you}, and the page then tried to open https://example.com/x in a new tab, which is not the link you pressed. The browser stopped it and closed the tab, so nothing was loaded there. What the page's own scripts did with your step is not known. Do not try again; tell Alex with bots_send if the task needs it.`);
	assert.equal(stopSentence(LEGACY_OWNER, "unclear", you, "GET", "https://example.com/x"), `Stopped: ${you}, and the page then tried to load https://example.com/x in a way the browser could not tell from sending a form. The browser stopped it, and the page stayed where it was. What the page's own scripts did with your step is not known. Do not try again; tell Alex with bots_send if the task needs it.`);
	assert.equal(noteSentence(LEGACY_OWNER, "form", "POST", "https://example.com/book"), "[browser] After your last step the page tried to send a form (POST to https://example.com/book) by itself; the browser stopped it, so the form was not sent. Do not try to send it another way.");
	assert.equal(stopSentence(LEGACY_OWNER, "redirect", you, "POST", "https://other.example/confirm"), `Stopped: ${you}; the form went as it was checked, and the site then sent it on to https://other.example/confirm, another site, with the same fields. The browser stopped that, so the other site did not get them. What the page's own scripts did with your step is not known. Tell Alex with bots_send what happened.`);
	assert.equal(noteSentence(LEGACY_OWNER, "redirect", "POST", "https://other.example/confirm"), "[browser] After your last step the site sent the form on to https://other.example/confirm, another site; the browser stopped that, so the other site did not get it. Tell Alex with bots_send what happened.");
	assert.equal(noteSentence(LEGACY_OWNER, "tab", "GET", "https://example.com/x"), "[browser] After your last step the page tried to open https://example.com/x in a new tab; the browser stopped it and closed the tab.");
	assert.equal(MAX_STOPPED_STEPS, 3);
	assert.equal(capSentence(LEGACY_OWNER), "Not done: pages tried to send a form after 3 of your steps in this run, and the browser stopped each one. Nothing was pressed. Clicking, typing, choosing and keys are off for the rest of this run; open, read, snapshot and screenshot still work. Tell Alex with bots_send what you were trying to do, and on which site.");
});

// ---- a site grant: a click Alex allowed on a card, on a control the page's scripts handle ----

const siteGrant: Grant = { kind: "site", tab: "t1", frameId: "F1", loaderId: "L1", site: "example.com", until: 10_000, bindHash: "h" };
const scriptForm = (over: Over = {}): Over => ({ anyTouched: true, reason: "formSubmissionPost", loaderId: "L1", grant: siteGrant, now: 1000, site: "example.com", p: { method: "POST", url: "https://www.example.com/schedule", postData: "{}", contentType: "application/json" }, ...over });

test("decide 3: a site grant lets one form the page sends after the allowed click go to the same site, in the tab's main frame and document, within its time; another site is stopped", () => {
	assert.deepEqual(verdict(scriptForm()), { act: "continue", grantUsed: true });
	// Its method and fields are the scripts' (the card says so): a GET form to the site goes too.
	assert.deepEqual(verdict(scriptForm({ reason: "formSubmissionGet", p: { method: "GET", url: "https://example.com/s?q=1" } })), { act: "continue", grantUsed: true });
	const stopped = (over: Over, what: string) => assert.deepEqual(picks(verdict(scriptForm(over))), abort("form"), what);
	stopped({ site: "other.example", p: { method: "POST", url: "https://other.example/schedule" } }, "another site");
	stopped({ site: "?", p: { method: "POST", url: "data:," } }, "an address with no site");
	stopped({ site: undefined }, "a site the host did not compute");
	stopped({ p: { method: "POST", url: "https://www.example.com/schedule", frameId: "F2" } }, "another frame");
	stopped({ loaderId: "L2" }, "another document");
	stopped({ now: 20_000 }, "after its time");
	stopped({ p: { method: "POST", url: "https://www.example.com/schedule", urlCut: true } }, "an address cut short");
	assert.deepEqual(picks(verdict(scriptForm({ tab: { id: "t2", own: 0, popupFirst: false } }))), abort("form"), "another tab");
	// A 307 hop of the granted request to another origin is stopped, as for a form grant (the caller passes its origin).
	assert.deepEqual(picks(verdict({ hop: true, hopOf: "https://www.example.com", anyTouched: true, p: { method: "POST", url: "https://evil.example/x" } })), abort("redirect"));
	// A form grant's rules are unchanged by the site field.
	assert.deepEqual(verdict(post(SENT, { site: "example.com" })), { act: "continue", grantUsed: true });
});
