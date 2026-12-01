// The rule for a paused document request of the operator browser (src/browser.ts), as a pure function. Every page session is
// armed before it runs: its document requests are paused (`Fetch.enable`, Document pattern) and each is answered at once by
// `decide`. It does not read markup. After a step has sent a page input, a native form submission is aborted
// (`Fetch.failRequest Aborted`: the server sees nothing and the page stays as it was); a link, a script's navigation, the
// runtime's own navigation and a redirect hop of a request already let through go on. What it cannot see is a script's own send
// (fetch, XHR, beacon, WebSocket, an image): those never pause. docs/browser.md has the table; test/browser-veto.test.ts has a
// test for each row. One thing lets a form through after input: a grant, which a checked step mints from what the browser would
// send (src/browser.ts) and which names that one request by frame, document, method, address and fields.
import { createHash } from "node:crypto";
import { escapeControls } from "./text.ts";
import { reach, type Owner } from "./owner.ts";

/** Steps whose own result was a form stop (a form, or a form into a new tab; a new tab or an unclear load is told and does not count), after which the steps that send input are refused for the rest of the run. */
export const MAX_STOPPED_STEPS = 3;
/** The redirect hops of requests this browser let through that are remembered, oldest dropped first. */
export const MAX_CONTINUED = 256;

/** The most of a form's urlencoded body, and of an address, the rule reads: a request past either never matches a grant. Measured: Chromium carries the whole body of a form to 8 MB in the pause. */
export const MAX_BODY = 256 * 1024;
export const MAX_URL = 20_000;
/** How long a grant lives at most; it ends with its step anyway. Measured: a click's form is paused within 25 ms, a page's 300 ms timer within 315 ms. */
export const GRANT_MS = 5_000;

/** A paused request as `Fetch.requestPaused` carries it, read with type checks: the guest is untrusted. */
export type Paused = {
	requestId: string;
	sessionId: string | undefined;
	method: string;
	url: string;
	frameId: string;
	redirectedRequestId?: string;
	/** The address was over MAX_URL and is cut: it never matches a grant, whatever its first characters are. */
	urlCut?: true;
	/** The body of a POST, when the pause carried all of it and it is within MAX_BODY. */
	postData?: string;
	/** The pause says there is a body and it is not whole here (absent, or over MAX_BODY): a body that is not read never matches a grant. */
	bodyCut?: true;
	contentType?: string;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The paused request in `params`, or undefined when it is not a well-formed document request (it is then aborted, if it can be answered at all). */
export function parsePaused(raw: unknown, sessionId?: string): Paused | undefined {
	if (!isObj(raw) || !isObj(raw.request)) return undefined;
	const r = raw.request;
	if (typeof raw.requestId !== "string" || !raw.requestId || raw.requestId.length > 200) return undefined;
	if (typeof r.url !== "string" || typeof r.method !== "string" || !r.method || r.method.length > 20) return undefined;
	const method = r.method.toUpperCase();
	if (!/^[A-Z]{1,20}$/.test(method)) return undefined;
	if (typeof raw.frameId !== "string" || raw.resourceType !== "Document") return undefined;
	const hop = typeof raw.redirectedRequestId === "string" && raw.redirectedRequestId.length <= 200 ? { redirectedRequestId: raw.redirectedRequestId } : {};
	const body = typeof r.postData === "string" ? r.postData : undefined;
	const cut = (r.hasPostData === true && body === undefined) || (body !== undefined && body.length > MAX_BODY);
	const type = isObj(r.headers) ? Object.entries(r.headers).find(([k, v]) => k.toLowerCase() === "content-type" && typeof v === "string") : undefined;
	return {
		requestId: raw.requestId,
		sessionId,
		method,
		url: r.url.slice(0, MAX_URL),
		frameId: raw.frameId,
		...hop,
		...(r.url.length > MAX_URL ? { urlCut: true as const } : {}),
		...(cut ? { bodyCut: true as const } : body !== undefined ? { postData: body } : {}),
		...(type ? { contentType: String(type[1]).slice(0, 200) } : {}),
	};
}

/** One field of the form a grant names, as the check read it: the value is bound by its hash. A hidden field is bound by its name and place only: the check never saw its value, and pages fill a token in on submit. */
export type Field = { name: string; sha: string; hidden: boolean };
export const sha = (v: string): string => createHash("sha256").update(v).digest("hex");

/** What a step may cause: a form exactly as read, or (a click the owner allowed on a card) one form to the same site. */
export type Grant = FormGrant | SiteGrant;

/**
 * One form navigation a click the owner allowed on a card may cause (a button the page's scripts handle): in the tab's main frame and its
 * current document, a POST or a form submission whose address is on `site` (the registrable domain), once, within GRANT_MS. Its method and
 * fields are not bound (the scripts choose them, and the card says so); a 307 or 308 hop of it to another origin is stopped as any granted
 * request's is. A script's own send (fetch, XHR, beacon, WebSocket) never pauses and is not bound by it.
 */
export type SiteGrant = { kind: "site"; tab: string; frameId: string; loaderId: string; site: string; until: number; bindHash: string };

/** One native submission a checked step may cause (a click on a submit button, in the main frame, into its own frame), made from the last read of the form right before the press. */
export type FormGrant = {
	kind?: "form";
	tab: string;
	frameId: string;
	loaderId: string;
	method: "GET" | "POST";
	/** The action's address without a fragment: a GET compares origin and path (the query is the fields), a POST the whole address. */
	to: string;
	/** The entry list as the check saw it, in order. */
	fields: Field[];
	/** Epoch ms: the grant is set now plus GRANT_MS, and cleared when its step ends, whichever comes first. */
	until: number;
	/** What the decision log calls it. */
	bindHash: string;
};

/** What the rule reads, all of it kept by the host: nothing in it comes from a page's input. */
export type Input = {
	p: Paused;
	/** The tab whose armed session paused; undefined for a session that is not an armed page session. `own` counts the runtime's own navigations under way, `popupFirst` says this is the first request of a tab a page opened. */
	tab?: { id: string; own: number; popupFirst: boolean; opener?: string };
	/** `Page.frameRequestedNavigation`'s reason for this frame and address, when one arrived. */
	reason?: string;
	/** Whether any tab has had input since its page was last opened: a form can target another window by name. */
	anyTouched: boolean;
	/** The request is a redirect hop of one this browser continued. */
	hop: boolean;
	/** The link this step pressed, without a fragment. */
	expect?: string;
	grant?: Grant;
	/** The main frame's current document, for the grant. */
	loaderId?: string;
	/** Epoch ms, for the grant's end. */
	now: number;
	/** The origin of the granted request that this pause is a redirect hop of, down any number of hops. */
	hopOf?: string;
	/** The registrable domain of the paused address, for a site grant (the host computes it). */
	site?: string;
};

/** What a stop was, as the sentences tell it: a form, a form into a new tab, a new tab that was not the link, a load that could not be told from a form, or a checked form that the site sent on to another site. */
export type Stop = "form" | "formTab" | "tab" | "unclear" | "redirect";
export type Verdict = { act: "continue"; grantUsed?: true } | { act: "abort"; stop?: Stop; closeTab?: true };

const noFragment = (u: string): string => u.split("#")[0];
const FORM_REASONS = new Set(["formSubmissionPost", "formSubmissionGet"]);
/** The reasons of a navigation that is not a form (`Page.frameRequestedNavigation`); one that is not listed, a value a Chromium update brings, reads as no reason. */
const OTHER_REASONS = new Set(["anchorClick", "scriptInitiated", "metaTagRefresh", "initialFrameNavigation", "reload", "httpHeaderRefresh", "other"]);

const URLENCODED = /^application\/x-www-form-urlencoded\s*(;|$)/i;
const crlf = (v: string): string => v.replace(/\r\n|\r|\n/g, "\r\n");
export const originOf = (url: string): string => {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
};

/** The fields the request sends against the grant's: the same names in the same order, the same values of the visible ones. */
function fieldsMatch(want: Field[], sent: [string, string][]): boolean {
	return want.length === sent.length && want.every((f, n) => f.name === sent[n][0] && (f.hidden || f.sha === sha(crlf(sent[n][1]))));
}

/** A site grant: the tab's main frame and document, within its time, a form navigation (a POST, or a form submission) to its site. */
function sameSite(g: SiteGrant, i: Input): boolean {
	const { p, tab } = i;
	if (!tab || tab.id !== g.tab || tab.popupFirst || i.now > g.until || p.urlCut) return false;
	if (p.frameId !== g.frameId || i.loaderId !== g.loaderId) return false;
	if (!(p.method !== "GET" || (i.reason !== undefined && FORM_REASONS.has(i.reason)))) return false;
	// A host with no site of its own (`?…`) is never the same site as anything.
	return i.site !== undefined && i.site !== "" && !i.site.startsWith("?") && i.site === g.site;
}

function same(g: FormGrant, i: Input): boolean {
	const { p, tab } = i;
	if (!tab || !g || tab.id !== g.tab || tab.popupFirst || i.now > g.until) return false;
	if (p.frameId !== g.frameId || i.loaderId !== g.loaderId || p.urlCut) return false;
	if (p.method !== g.method) return false;
	// A form's reason, or none when the method says POST.
	if (!(i.reason !== undefined ? FORM_REASONS.has(i.reason) : p.method === "POST")) return false;
	try {
		const a = new URL(noFragment(p.url));
		const b = new URL(noFragment(g.to));
		if (g.method === "GET") return a.origin === b.origin && a.pathname === b.pathname && fieldsMatch(g.fields, [...a.searchParams]);
		// A POST is read only when it is urlencoded, and the pause carried all of its body.
		if (a.href !== b.href || p.bodyCut || !URLENCODED.test(p.contentType ?? "")) return false;
		return fieldsMatch(g.fields, [...new URLSearchParams(p.postData ?? "")]);
	} catch {
		return false;
	}
}

/** The verdict for one paused request, the first row of the table that matches. Never throws on what a page can make of the input. */
export function decide(i: Input): Verdict {
	const { p, tab } = i;
	// 1. Not an armed page session.
	if (!tab) return { act: "abort" };
	// 2. A redirect hop of a request already continued: the first hop was judged. A 307 or 308 re-sends the fields (measured: the hop is paused as a POST with its body), so a hop of a granted request that is not a GET and goes to another origin is stopped; a 302 or 303 became a GET with no fields (measured) and goes on.
	if (i.hop) return i.hopOf !== undefined && p.method !== "GET" && originOf(p.url) !== i.hopOf ? { act: "abort", stop: "redirect" } : { act: "continue" };
	// 3. A grant that names exactly this one: its frame and document, method, address and fields.
	if (i.grant && (i.grant.kind === "site" ? sameSite(i.grant, i) : same(i.grant, i))) return { act: "continue", grantUsed: true };
	const post = p.method !== "GET";
	const form = post || (i.reason !== undefined && FORM_REASONS.has(i.reason));
	// 4. The runtime's own reload or history move never posts.
	if (tab.own > 0 && post) return { act: "abort", stop: "form" };
	if (tab.popupFirst) {
		// 5. A form into a new tab.
		if (form) return i.anyTouched ? { act: "abort", stop: "formTab", closeTab: true } : { act: "continue" };
		// 6. A GET into a new tab goes on only when it is the link the step pressed (a popup's request carries no reason: measured).
		if (!i.anyTouched || (i.expect !== undefined && noFragment(p.url) === i.expect)) return { act: "continue" };
		return { act: "abort", stop: "tab", closeTab: true };
	}
	// 7 and 8. A form is stopped after input and is the page's own before it.
	if (form) return i.anyTouched ? { act: "abort", stop: "form" } : { act: "continue" };
	// 9. A GET with a reason it knows: a link, a script, a meta refresh, a reload.
	if (i.reason !== undefined && OTHER_REASONS.has(i.reason)) return { act: "continue" };
	// 10 and 11. A GET with no reason: the runtime's own navigation and a history move have none; after input a missing reason must not fail open, since a GET form carries typed values.
	return tab.own > 0 || !i.anyTouched ? { act: "continue" } : { act: "abort", stop: "unclear" };
}

/** An address as the persona is told it: the origin and path only (the query holds the fields; an address with no origin, such as data: or about:, only its scheme, since what follows is the page's own text), no user name, no control characters, at most 300 characters. */
export function where(url: string): string {
	let shown: string;
	try {
		const u = new URL(url);
		shown = u.origin === "null" ? u.protocol : `${u.origin}${u.pathname}`;
	} catch {
		return "an address that could not be read";
	}
	return escapeControls(shown).replace(/\[browser\]/gi, "(browser)").slice(0, 300);
}

const TAIL = "What the page's own scripts did with your step is not known.";
const send = (owner: Owner) => `A form is sent only by a step that was checked as sending it, and this one was not: do not try again, or another way. Tell ${owner.name} ${reach(owner)} what the form would send, and on which site.`;
/** For a checked step whose form was not the one the check read. */
const sendChecked = (owner: Owner) => `A form goes only exactly as a check read it for this step, and this one did not: do not try again, or another way. Tell ${owner.name} ${reach(owner)} what the form would send, and on which site.`;
const tell = (owner: Owner) => `Do not try again; tell ${owner.name} ${reach(owner)} if the task needs it.`;

/** The result of a step that ended in a stop. `you` is the step's own sentence lowercased with "you" in front ("you clicked button “Book” (e9)"), `at` is `where(url)`, `checked` says the step was checked and the form was not the one the check read. */
export function stopSentence(owner: Owner, kind: Stop, you: string, method: string, at: string, checked = false): string {
	if (kind === "form") return `Stopped: ${you}, and the page then tried to send a form (${method} to ${at}). The browser stopped it, so the form was not sent, and the page stayed where it was. ${TAIL} ${checked ? sendChecked(owner) : send(owner)}`;
	if (kind === "formTab") return `Stopped: ${you}, and the page then tried to send a form into a new tab (${method} to ${at}). The browser stopped it and closed the tab, so the form was not sent. ${TAIL} ${checked ? sendChecked(owner) : send(owner)}`;
	if (kind === "redirect") return `Stopped: ${you}; the form went as it was checked, and the site then sent it on to ${at}, another site, with the same fields. The browser stopped that, so the other site did not get them. ${TAIL} Tell ${owner.name} ${reach(owner)} what happened.`;
	if (kind === "tab") return `Stopped: ${you}, and the page then tried to open ${at} in a new tab, which is not the link you pressed. The browser stopped it and closed the tab, so nothing was loaded there. ${TAIL} ${tell(owner)}`;
	return `Stopped: ${you}, and the page then tried to load ${at} in a way the browser could not tell from sending a form. The browser stopped it, and the page stayed where it was. ${TAIL} ${tell(owner)}`;
}

/** What a stop between steps is told as, on the next result of any kind. */
export function noteSentence(owner: Owner, kind: Stop, method: string, at: string): string {
	if (kind === "form" || kind === "formTab") return `[browser] After your last step the page tried to send a form (${method} to ${at}) by itself; the browser stopped it, so the form was not sent. Do not try to send it another way.`;
	if (kind === "redirect") return `[browser] After your last step the site sent the form on to ${at}, another site; the browser stopped that, so the other site did not get it. Tell ${owner.name} ${reach(owner)} what happened.`;
	if (kind === "tab") return `[browser] After your last step the page tried to open ${at} in a new tab; the browser stopped it and closed the tab.`;
	return `[browser] After your last step the page tried to load ${at} in a way the browser could not tell from sending a form; the browser stopped it. Do not try to load it another way.`;
}

export const capSentence = (owner: Owner): string => `Not done: pages tried to send a form after ${MAX_STOPPED_STEPS} of your steps in this run, and the browser stopped each one. Nothing was pressed. Clicking, typing, choosing and keys are off for the rest of this run; open, read, snapshot and screenshot still work. Tell ${owner.name} ${reach(owner)} what you were trying to do, and on which site.`;
