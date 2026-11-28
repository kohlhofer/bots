// What a persona sees of a page and acts on (src/browser.ts holds the browser and its steps): the accessibility tree as lines
// with refs, and the refs themselves. Everything here is pure: what the guest sent is parsed, bounded and escaped, and nothing
// the page said is ever called. A page string is one line of at most a few hundred characters, so it cannot make a line that
// looks like the runtime's `[browser]` line or like a ref line of its own.
import { cap, reach, type Owner } from "./owner.ts";
import { escapeControls } from "./text.ts";

/** At most this many characters of a snapshot in one result, cut at a line; `from` reads on. */
export const SNAPSHOT_CHARS = 24_000;
/** The first part of a fresh snapshot that follows each step. */
export const AFTER_ACTION_CHARS = 6_000;
/** One budget for every command of a snapshot. */
export const SNAPSHOT_MS = 15_000;
/** Raw size is 270 bytes (an empty div) to 1.65 KB (a list item) per element, measured, and a message over the 32 MiB DevTools cap kills the browser: a frame with this many elements or more is walked in the page instead of asked for its tree. */
export const AX_ELEMENT_LIMIT = 12_000;
/** A snapshot stops being built at about this much text on the host, however many nodes the page's tree holds. */
export const SNAPSHOT_TEXT_MAX = 1_000_000;
export const MAX_FRAMES = 16;
export const MAX_AX_NODES = 60_000;
/** Refs a run may hold; past this a control is listed without one. */
export const MAX_REFS = 10_000;
/** Elements the walk keeps a handle of, to learn their backend ids. */
export const MAX_WALK_REFS = 400;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Roles that get a ref. A node whose AX `focusable` is true and that has a name does too. */
export const REF_ROLES = new Set(["button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "slider", "spinbutton", "listbox", "treeitem", "gridcell", "row"]);
/** What this Chromium calls a native date or time input (measured): its parts are not listed, the field is filled whole. */
export const DATE_ROLES = new Set(["Date", "DateTime", "InputTime", "Time"]);
/** Roles that are structure only: no line of their own, their children come up a level. */
const PLAIN_ROLES = new Set(["generic", "none", "presentation", "InlineTextBox", "LineBreak", "ListMarker", "paragraph", "Section", "Div", "RootWebArea", "WebArea"]);
/** AX properties shown as states, in this order. */
const STATES = ["checked", "pressed", "expanded", "selected", "disabled", "required", "readonly", "invalid", "multiline"] as const;

/** One page string as one short line of text: whitespace collapsed (a newline would start a forged line), hidden characters escaped, the runtime's marker made (browser), a `[e7]` made `(e7)` so that a name cannot show a ref of its own, and every Unicode quotation mark (the curly quotes that the runtime's sentences put around a name among them) made a plain apostrophe, a soft hyphen dropped before the marker is looked for, so that a name cannot close the quotation. */
export function oneLine(v: unknown, max = 200): string {
	if (typeof v !== "string") return "";
	const s = v.slice(0, max * 4).toWellFormed().replace(/\s+/g, " ").trim();
	return escapeControls(s.replace(/\u00ad/g, "")).slice(0, max).replace(/\[browser\]/gi, "(browser)").replace(/\[(e\d+)\]/gi, "($1)").replace(/"/g, '\\"').replace(/[\p{Pi}\p{Pf}\u201e\u2033\u02ee\uff02\u301d-\u301f\u275d\u275e]/gu, "'");
}

/** A name the AX tree gives twice ("Month Month", "Show date picker Show date picker") is shown once. */
const once = (s: string) => s.replace(/^(.+) \1$/, "$1");

export type AxNode = { id: string; children: string[]; ignored: boolean; role: string; name: string; value: string; props: Map<string, string>; backend?: number };

const text = (v: unknown): string => (isObj(v) && (typeof v.value === "string" || typeof v.value === "number" || typeof v.value === "boolean") ? String(v.value) : "");

/** The nodes of a `Accessibility.getFullAXTree` answer, checked and bounded; the guest's word is not taken for the shape. */
export function parseAx(raw: unknown): AxNode[] {
	if (!isObj(raw) || !Array.isArray(raw.nodes)) return [];
	const out: AxNode[] = [];
	for (const n of raw.nodes.slice(0, MAX_AX_NODES)) {
		if (!isObj(n) || typeof n.nodeId !== "string") continue;
		const role = text(n.role);
		const props = new Map<string, string>();
		if (Array.isArray(n.properties)) for (const p of n.properties.slice(0, 40)) if (isObj(p) && typeof p.name === "string") props.set(p.name, text(p.value).slice(0, 40));
		out.push({
			id: n.nodeId,
			children: Array.isArray(n.childIds) ? n.childIds.filter((c): c is string => typeof c === "string").slice(0, 5000) : [],
			ignored: n.ignored === true,
			role: /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(role) ? role : "unknown",
			name: text(n.name).slice(0, 2000),
			value: text(n.value).slice(0, 2000),
			props,
			...(typeof n.backendDOMNodeId === "number" && Number.isSafeInteger(n.backendDOMNodeId) ? { backend: n.backendDOMNodeId } : {}),
		});
	}
	return out;
}

export type RefInfo = { ref: string; tab: string; frameId: string; loaderId: string; backend: number; role: string; name: string };

/** The refs of one run: `e1`, `e2`, ... in the order they were first listed, never reused. A node keeps its ref across snapshots for as long as its frame's document lives (the key holds that frame's loader id). */
export class Refs {
	private byKey = new Map<string, RefInfo>();
	private byRef = new Map<string, RefInfo>();
	private n = 0;

	for(tab: string, frameId: string, loaderId: string, backend: number, role: string, name: string): string | undefined {
		const key = `${tab}|${frameId}|${loaderId}|${backend}`;
		const have = this.byKey.get(key);
		if (have) {
			have.role = role;
			have.name = name;
			return have.ref;
		}
		if (this.n >= MAX_REFS) return undefined;
		const info: RefInfo = { ref: `e${++this.n}`, tab, frameId, loaderId, backend, role, name };
		this.byKey.set(key, info);
		this.byRef.set(info.ref, info);
		return info.ref;
	}

	/** Whether the run has used all its refs: a control listed from now on has none. */
	get full(): boolean {
		return this.n >= MAX_REFS;
	}

	get(ref: string): RefInfo | undefined {
		return this.byRef.get(ref);
	}
}

/** The line of one node: indentation, role, quoted name, value, states, ref. */
export function line(depth: number, role: string, name: string, value: string, states: string[], ref: string | undefined): string {
	return `${"  ".repeat(Math.min(depth, 40))}${role}${name ? ` "${name}"` : ""}${value && value !== name ? ` = "${value}"` : ""}${states.length ? ` (${states.join(", ")})` : ""}${ref ? ` [${ref}]` : ""}`;
}

type FrameCtx = { tab: string; frameId: string; loaderId: string; refs: Refs };

/** The lines of one frame's tree, from its roots in order. Ignored and structure-only nodes give no line and their children come up a level; a node reached twice is listed once. */
export type Budget = { left: number; cut: boolean };

export function frameLines(nodes: AxNode[], ctx: FrameCtx, base: number, budget?: Budget): string[] {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const child = new Set(nodes.flatMap((n) => n.children));
	const out: string[] = [];
	const seen = new Set<string>();
	const stack: { n: AxNode; depth: number; parent?: AxNode }[] = nodes.filter((n) => !child.has(n.id)).reverse().map((n) => ({ n, depth: base }));
	let counted = 0;
	while (stack.length) {
		if (budget) {
			while (counted < out.length) budget.left -= out[counted++].length + 1;
			if (budget.left <= 0) {
				budget.cut = true;
				break;
			}
		}
		const { n, depth, parent } = stack.pop()!;
		if (seen.has(n.id)) continue;
		seen.add(n.id);
		let below = depth;
		let descend = true;
		const name = once(oneLine(n.name));
		const refable = REF_ROLES.has(n.role) || DATE_ROLES.has(n.role) || (n.props.get("focusable") === "true" && name !== "");
		if (n.ignored) {
			// no line
		} else if (n.role === "StaticText") {
			// the name of a link or button is its text: not listed twice
			if (name && !(parent && oneLine(parent.name).includes(name))) out.push(line(depth, "text", name, "", [], undefined));
		} else if (refable || !PLAIN_ROLES.has(n.role)) {
			const states: string[] = [];
			const level = n.props.get("level");
			if (level && /^\d{1,2}$/.test(level)) states.push(`level ${level}`);
			for (const s of STATES) {
				const v = n.props.get(s);
				if (v === "true") states.push(s);
				else if (v === "mixed") states.push(`${s} mixed`);
				else if (v === "false" && s === "expanded") states.push("collapsed");
			}
			const ref = refable && n.backend !== undefined ? ctx.refs.for(ctx.tab, ctx.frameId, ctx.loaderId, n.backend, n.role, name) : undefined;
			out.push(line(depth, n.role, name, oneLine(n.value), states, ref));
			below = depth + 1;
			if (DATE_ROLES.has(n.role)) descend = false;
		}
		if (descend)
			for (let i = n.children.length - 1; i >= 0; i--) {
				const c = byId.get(n.children[i]);
				if (c) stack.push({ n: c, depth: below, parent: n });
			}
	}
	return out;
}

/** A frame of the page's tree: its id, its document's loader id and its URL. */
export type FrameInfo = { id: string; loaderId: string; url: string; unreachable?: boolean };

/** The frames of a `Page.getFrameTree` answer, the main frame first, at most MAX_FRAMES. */
export function parseFrameTree(raw: unknown): FrameInfo[] {
	const out: FrameInfo[] = [];
	const queue: unknown[] = [isObj(raw) ? raw.frameTree : undefined];
	while (queue.length && out.length < MAX_FRAMES) {
		const t = queue.shift();
		if (!isObj(t) || !isObj(t.frame) || typeof t.frame.id !== "string") continue;
		out.push({ id: t.frame.id, loaderId: typeof t.frame.loaderId === "string" ? t.frame.loaderId : "", url: typeof t.frame.url === "string" ? t.frame.url : "", ...(typeof t.frame.unreachableUrl === "string" ? { unreachable: true } : {}) });
		if (Array.isArray(t.childFrames)) queue.push(...t.childFrames.slice(0, MAX_FRAMES));
	}
	return out;
}

/** The line that stands for a child frame, with what its tree gave, or why it is not listed. */
export const frameLine = (url: string, why?: string) => `iframe "${oneLine(url, 300)}"${why ? ` (not listed: ${why})` : ""}`;

/**
 * In-page helpers every script that runs in the page starts with. A page can name an element `title`, `body`, `getElementsByTagName` or
 * `children` (an `<img name=body>` on a document, an `<input name=action>` in a form) and so replace what `document.x` or
 * `form.x` reads, and a document or a form lists such an element as an own property ahead of the prototype's member. These start
 * at the prototype and run the member it finds on the object, which a name cannot reach. (Members that are own and unforgeable, such as `location`'s, are read directly.)
 */
export const HELP = `const gp = (o, n) => { for (let p = Object.getPrototypeOf(o); p; p = Object.getPrototypeOf(p)) { const d = Object.getOwnPropertyDescriptor(p, n); if (d) return d.get ? d.get.call(o) : d.value; } };
	const gm = (o, n, ...a) => { for (let p = Object.getPrototypeOf(o); p; p = Object.getPrototypeOf(p)) { const d = Object.getOwnPropertyDescriptor(p, n); if (d) return d.value.apply(o, a); } };`;

/**
 * A tree of this many estimated bytes more than its elements' own is too large to ask for. The estimate counts every string the
 * tree can carry as UTF-16 units times the weights in COUNT_FN, which are the copies measured in this Chromium (docs/browser.md;
 * docs/known-issues.md) times three, the most a unit takes in UTF-8. With the limit on elements the whole answer stays under the 32 MiB
 * a message may be: 12,000 elements of the dearest tag measured (a list item, 1.65 KB) are 20 MB, and this budget makes 8.4 MB.
 */
export const AX_EXTRA_BUDGET = 8 * 1024 * 1024;

/**
 * Run in a frame's isolated world: how many elements it has (those in open shadow roots too, and every non-blank text node after
 * the first of its parent, which has an accessibility node of its own: measured 590 bytes each), an estimate of the bytes its tree
 * holds beyond them, and its title. The estimate weighs, in UTF-16 units: text, and the labels an element carries as attributes
 * (`aria-label`, `title`, `alt`, `placeholder`) by 11 (measured 3 copies of an ASCII string, 3.5 of a three-byte one, times three
 * bytes); a field's `value` property by 13 (measured 4.3 copies); every other attribute by 3 (the rest of what a page can put in an attribute is
 * carried once or not at all: `aria-description` once, `aria-valuetext`, `aria-roledescription`, `aria-placeholder` and `href` not
 * in the answers measured, but a page chooses the attribute, so all are counted); and, once for every reference, what an
 * `aria-labelledby` or `aria-describedby` names (the target's text and its labels, by 13: measured 4 copies in the name of each
 * element that refers to it). Every attribute adds 60 bytes (a property of the node) and every id of a list of ids 25 (a related node). An element
 * whose tree is made of parts the page does not show counts as the elements its measured bytes are: a date or time input 10, a
 * date and time input 17, a video 15, an audio 13. Closed shadow roots cannot be read and are not counted (docs/known-issues.md).
 */
export const COUNT_FN = `function () {
	${HELP}
	const LIMIT = ${AX_ELEMENT_LIMIT};
	const all = gm(document, 'getElementsByTagName', '*');
	const title = String(gp(document, 'title') || '').slice(0, 300);
	let n = all.length;
	if (n >= LIMIT) return JSON.stringify({ n, title, extra: 0 });
	let extra = 0, steps = 0;
	const W_TEXT = 11, W_VALUE = 13, W_REF = 13, W_ATTR = 3, W_PER_ATTR = 60, W_PER_ID = 25;
	const LABELS = new Set(['aria-label', 'title', 'alt', 'placeholder']);
	// Elements whose tree is made of parts the page does not show, as many elements as their measured bytes are (a date input is 8.9 KB, a video 13.7 KB).
	const HEAVY = { video: 15, audio: 13, textarea: 3, meter: 2 };
	const HEAVY_INPUT = { date: 10, time: 10, 'datetime-local': 17, month: 7, week: 8, number: 2 };
	const ID_LISTS = new Set(['aria-owns', 'aria-controls', 'aria-flowto', 'aria-details', 'aria-errormessage', 'aria-activedescendant', 'aria-labelledby', 'aria-describedby']);
	const named = new Map();
	const texts = new WeakSet();
	const attrs = (x, label) => {
		const at = gp(x, 'attributes');
		let t = 0;
		for (let i = 0, len = gp(at, 'length'); i < len; i++) {
			const a = gm(at, 'item', i);
			const v = gp(a, 'value');
			const nm = gp(a, 'name');
			// Every attribute is a property of the node, of a fixed size, and a list of ids is a related node for each id.
			t += W_PER_ATTR;
			if (v) t += (label || LABELS.has(nm) ? W_TEXT : W_ATTR) * v.length;
			if (v && ID_LISTS.has(nm)) t += W_PER_ID * v.split(/\\s+/).length;
		}
		return t;
	};
	// What a reference to this element makes the tree carry: its text, and the labels of it and of what is in it.
	const weigh = (root) => {
		let t = 0;
		const w = gm(document, 'createTreeWalker', root, 5);
		for (let x = w.nextNode(); x; x = w.nextNode()) {
			if (++steps > 300000) return t;
			if (gp(x, 'nodeType') === 3) { t += W_REF * gp(x, 'length'); continue; }
			const at = gp(x, 'attributes');
			for (let i = 0, len = gp(at, 'length'); i < len; i++) { const a = gm(at, 'item', i); const nm = gp(a, 'name'); if (nm === 'value' || LABELS.has(nm)) t += W_REF * gp(a, 'value').length; }
		}
		const own = gm(root, 'getAttribute', 'aria-label');
		return t + (own ? W_REF * own.length : 0);
	};
	const roots = [document];
	for (let r = 0; r < roots.length; r++) {
		const w = gm(document, 'createTreeWalker', roots[r], 5);
		for (let x = w.nextNode(); x; x = w.nextNode()) {
			if (++steps > 300000 || n >= LIMIT) return JSON.stringify({ n: Math.max(n, LIMIT), title, extra });
			if (gp(x, 'nodeType') === 3) {
				const d = gp(x, 'data');
				extra += W_TEXT * d.length;
				// A text node after the first of its parent is a node of the tree of its own; blank ones collapse (measured: none).
				if (/\\S/.test(d)) { const par = gp(x, 'parentNode'); if (par) { if (texts.has(par)) n++; else texts.add(par); } }
				continue;
			}
			if (r > 0) n++;
			extra += attrs(x, false);
			const tag = gp(x, 'localName');
			if (tag === 'input' || tag === 'textarea') extra += W_VALUE * String(gp(x, 'value') || '').length;
			n += (tag === 'input' ? HEAVY_INPUT[String(gp(x, 'type') || '')] || 1 : HEAVY[tag] || 1) - 1;
			for (const a of ['aria-labelledby', 'aria-describedby']) {
				const v = gm(x, 'getAttribute', a);
				if (!v) continue;
				for (const id of v.split(/\\s+/).slice(0, 20)) {
					if (!id) continue;
					if (!named.has(id)) { const t = gm(document, 'getElementById', id); named.set(id, t ? weigh(t) : 0); }
					extra += named.get(id);
				}
			}
			const sr = gp(x, 'shadowRoot');
			if (sr && roots.length < 500) roots.push(sr);
		}
	}
	return JSON.stringify({ n, title, extra });
}`;

/**
 * Run in the main frame's isolated world on a page too large for its tree: an outline of headings, text and the controls, in
 * the same line format, at most 4,000 lines and 200 KB. The elements of the first MAX_WALK_REFS controls stay in this world's
 * `__botsEls`, so the host can learn their backend ids; nothing the page defined is called.
 */
export const WALK_FN = `function (maxRefs) {
	${HELP}
	const els = [], lines = [];
	let size = 0;
	const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'IFRAME']);
	const INPUT = { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', submit: 'button', button: 'button', reset: 'button', image: 'button', date: 'Date', 'datetime-local': 'DateTime', time: 'InputTime' };
	const ARIA = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'slider', 'spinbutton', 'listbox', 'treeitem', 'gridcell', 'row']);
	const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
	const ln = (e) => gp(e, 'localName');
	const A = (e, n) => gm(e, 'getAttribute', n);
	const roleOf = (e) => {
		const t = ln(e), r = (A(e, 'role') || '').toLowerCase();
		if (ARIA.has(r)) return r;
		if (t === 'a') return gm(e, 'hasAttribute', 'href') ? 'link' : '';
		if (t === 'button' || t === 'summary') return 'button';
		if (t === 'select') return 'combobox';
		if (t === 'textarea') return 'textbox';
		if (t === 'input') { const ty = gp(e, 'type'); return ty === 'hidden' ? '' : (INPUT[ty] || 'textbox'); }
		if (/^h[1-6]$/.test(t)) return 'heading';
		if (gm(e, 'hasAttribute', 'tabindex') && Number(A(e, 'tabindex')) >= 0 && clean(A(e, 'aria-label') || gp(e, 'textContent'))) return 'generic';
		return '';
	};
	const CONTAINER = new Set(['row', 'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell', 'tab', 'switch']);
	const stack = [{ e: gp(document, 'body'), d: 0 }];
	while (stack.length && lines.length < 4000 && size < 200000) {
		const { e, d } = stack.pop();
		if (!e || SKIP.has(String(gp(e, 'tagName')).toUpperCase()) || gp(e, 'hidden') || A(e, 'aria-hidden') === 'true') continue;
		let below = d;
		const role = roleOf(e);
		if (role) {
			const labs = gp(e, 'labels');
			const t = ln(e), ty = t === 'input' ? gp(e, 'type') : '';
			const name = clean(A(e, 'aria-label') || (labs && labs[0] && gp(labs[0], 'innerText')) || (role === 'textbox' || role === 'searchbox' ? gp(e, 'placeholder') : '') || (t === 'input' && /^(submit|button|reset)$/.test(ty) ? gp(e, 'value') : '') || gp(e, 'innerText') || gp(e, 'title') || gp(e, 'alt'));
			const states = [];
			if (gp(e, 'checked')) states.push('checked');
			if (gp(e, 'disabled')) states.push('disabled');
			if (/^h[1-6]$/.test(t)) states.push('level ' + t[1]);
			const val = role === 'textbox' || role === 'searchbox' || role === 'spinbutton' || role === 'Date' || role === 'InputTime' || role === 'DateTime' ? gp(e, 'value') : '';
			const value = val ? clean(val) : '';
			let el = -1;
			if (role !== 'heading' && els.length < maxRefs) { el = els.length; els.push(e); }
			const l = { d, role, name, value, states, el };
			size += name.length + value.length + 24;
			lines.push(l);
			below = d + 1;
			// What a control is called is its own text: only containers (a row, a list of options) are walked into.
			if (!CONTAINER.has(role)) continue;
		} else {
			let own = '';
			for (const c of gp(e, 'childNodes')) if (gp(c, 'nodeType') === 3) own += gp(c, 'nodeValue');
			own = clean(own);
			if (own) { lines.push({ d, role: 'text', name: own, value: '', states: [], el: -1 }); size += own.length + 8; }
		}
		const kids = gp(e, 'children');
		for (let i = kids.length - 1; i >= 0; i--) stack.push({ e: kids[i], d: below });
	}
	globalThis.__botsEls = els;
	return JSON.stringify({ lines, cut: stack.length > 0 });
}`;

/** The handles the walk kept, as an array object the host can list. */
export const WALK_ELS_FN = `function () { return globalThis.__botsEls || []; }`;

export type WalkLine = { depth: number; role: string; name: string; value: string; states: string[]; el: number };

/** The walk's answer, checked and bounded. */
export function parseWalk(raw: unknown): { lines: WalkLine[]; cut: boolean } {
	let p: unknown;
	try {
		p = typeof raw === "string" && raw.length <= 2_000_000 ? JSON.parse(raw) : undefined;
	} catch {}
	if (!isObj(p) || !Array.isArray(p.lines)) return { lines: [], cut: false };
	const lines: WalkLine[] = [];
	for (const l of p.lines.slice(0, 4000)) {
		if (!isObj(l) || typeof l.role !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(l.role)) continue;
		lines.push({
			depth: typeof l.d === "number" && l.d >= 0 ? Math.min(Math.trunc(l.d), 40) : 0,
			role: l.role,
			name: typeof l.name === "string" ? l.name : "",
			value: typeof l.value === "string" ? l.value : "",
			states: Array.isArray(l.states) ? l.states.filter((s): s is string => s === "checked" || s === "disabled" || /^level \d$/.test(String(s))) : [],
			el: typeof l.el === "number" && Number.isSafeInteger(l.el) ? l.el : -1,
		});
	}
	return { lines, cut: p.cut === true };
}

/** The walk's lines in the snapshot's format; `backends[i]` is the backend id of the walk's i-th kept element. */
export function walkLines(w: WalkLine[], backends: Map<number, number>, ctx: FrameCtx, budget?: Budget): string[] {
	const out: string[] = [];
	for (const l of w) {
		if (budget && budget.left <= 0) {
			budget.cut = true;
			break;
		}
		const name = once(oneLine(l.name));
		const b = l.el >= 0 ? backends.get(l.el) : undefined;
		const text = line(l.depth, l.role === "text" ? "text" : l.role, name, oneLine(l.value), l.states, b !== undefined ? ctx.refs.for(ctx.tab, ctx.frameId, ctx.loaderId, b, l.role, name) : undefined);
		if (budget) budget.left -= text.length + 1;
		out.push(text);
	}
	return out;
}

/** `body` from character `from`, at most `max` characters and ending at a line, with the cut marked and the way on. A start is never inside a surrogate pair. */
export function cutLines(body: string, from: number, max: number, command: string): string {
	let start = Math.min(Math.max(0, Math.trunc(from) || 0), body.length);
	if (start > 0 && start < body.length && /[\uDC00-\uDFFF]/.test(body[start]) && /[\uD800-\uDBFF]/.test(body[start - 1])) start--;
	let end = Math.min(body.length, start + max);
	if (end < body.length) {
		const nl = body.lastIndexOf("\n", end - 1);
		if (nl > start + max / 2) end = nl + 1;
		else if (/[\uD800-\uDBFF]/.test(body[end - 1])) end--;
	}
	const more = end < body.length ? `\n[browser] Cut at ${end} of ${body.length} characters. Call browser ${command} with from=${end} for the rest.` : "";
	return `${start ? `[browser] From character ${start}.\n` : ""}${body.slice(start, end).replace(/\n$/, "")}${more}`;
}

// ---- what a step would do ----

export const MAX_TABS = 3;
/** Stage 1 has no logins and no saved state. Every waiver below is written against it. */
export const SIGNED_IN = false;
export const MAX_TEXT = 2000;
/** A run's checks of the house's model, at most (src/browser-trust.ts); the refusal says the number. */
export const MAX_CHECKS = 20;
/**
 * Which element of a chain (the hit element first, then its parents) the DOM activates when it is clicked: the nearest with
 * native activation behaviour (`native`); failing that the nearest with only an ARIA role (`aria`), which has no behaviour
 * of its own; failing that the hit itself. `own` says a label's control is the ref's element. Plain JavaScript, run in the page and by the tests.
 */
export const ACTIVATOR_FN = `function (chain) {
	let i = chain.findIndex((c) => c.native);
	if (i < 0) i = chain.findIndex((c) => c.aria);
	if (i < 0) i = 0;
	return { i, own: chain.length > 0 && chain[i].label === true && chain[i].own === true };
}`;

const NATIVE = "a[href], area[href], button, input:not([type=hidden]), select, textarea, summary, label";
/** What a key activates at a focused element or above it: the same, and no label (Enter or Space on something inside a label does not press it). */
const NATIVE_KEYS = "a[href], area[href], button, input:not([type=hidden]), select, textarea, summary";
const ARIA_SEL = "[role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=tab], [role=gridcell]";
/** Run in a frame's isolated world on the ref's node (`this`): what a click or a key there would do, read from the page's own markup through the prototypes' getters. With `target` (the ref's node) `this` is the node the pointer hit, and with `hitMode` true the node is the ref's own and is pressed at its centre: either way the element classified is the one the DOM activates (ACTIVATOR_FN), which may be an ancestor, or the control of a label. With `hitMode` 'focus' the element is the page's focused one. */
export const INSPECT_FN = `function (target, hitMode, wantEl) { /*bots:inspect*/
	${HELP}
	const has = (el, n) => gm(el, 'hasAttribute', n);
	const attr = (el, n) => String(gm(el, 'getAttribute', n) || '').toLowerCase();
	const ln = (el) => gp(el, 'localName');
	const clean = (s, n) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, n);
	// A chain of parents goes on through a shadow root to its host: a click or a key in a shadow tree reaches the controls around the host.
	const parentOf = (n) => { const p = gp(n, 'parentElement'); if (p) return p; const r = gm(n, 'getRootNode'); return r && gp(r, 'nodeType') === 11 ? gp(r, 'host') || null : null; };
	const within = (a, b) => { for (let n = b, k = 0; n && k < 400; n = parentOf(n), k++) if (n === a) return true; return false; };
	const up = (n) => (n && gp(n, 'nodeType') !== 1 ? gp(n, 'parentElement') : n);
	const activator = ${ACTIVATOR_FN};
	let el;
	if (hitMode === 'focus') {
		let a = gp(document, 'activeElement') || gp(document, 'body') || gp(document, 'documentElement');
		for (let i = 0; a && i < 20; i++) { const r = gp(a, 'shadowRoot'); const inner = r && gp(r, 'activeElement'); if (!inner) break; a = inner; }
		el = up(a);
		// A key goes to the element that has focus, and what it activates may be a control around it (a button or a link that holds a focusable span).
		const chain = [];
		for (let n = el; n && chain.length < 80; n = parentOf(n)) chain.push(n);
		const k = chain.findIndex((n) => gm(n, 'matches', ${JSON.stringify(NATIVE_KEYS)}));
		if (k > 0) el = chain[k];
	} else el = up(this);
	let inside = true;
	let cover = null;
	if (target || hitMode === true) {
		const tgt = target || this;
		const hit = el;
		const nodes = [];
		for (let n = hit; n && nodes.length < 80; n = parentOf(n)) nodes.push(n);
		const pick = activator(nodes.map((n) => { const l = ln(n) === 'label'; return { native: gm(n, 'matches', ${JSON.stringify(NATIVE)}), aria: gm(n, 'matches', ${JSON.stringify(ARIA_SEL)}), label: l, own: l && gp(n, 'control') === tgt }; }));
		let act = nodes[pick.i];
		if (ln(act) === 'label') { const c = gp(act, 'control'); if (c) act = pick.own ? tgt : c; }
		el = act;
		// The hit must be the ref's (inside it, or inside one of its labels), and what the DOM activates there must be the ref, something in it or something it is in.
		const labels = target && ['input', 'select', 'textarea', 'button'].includes(ln(target)) ? Array.from(gp(target, 'labels') || []) : [];
		const by = target ? within(target, hit) || labels.some((l) => within(l, hit)) : true;
		inside = by && (act === tgt || within(tgt, act) || within(act, tgt));
		if (!inside) {
			const from = by ? act : hit;
			const dlg = gm(from, 'closest', 'dialog, [role=dialog], [role=alertdialog], [aria-modal=true]');
			const c = dlg || from;
			const h = gm(c, 'querySelector', 'h1, h2, h3, [role=heading]');
			cover = { kind: dlg ? 'dialog' : (attr(c, 'role') || ln(c)), name: clean(gm(c, 'getAttribute', 'aria-label') || (h ? gp(h, 'textContent') : '') || gp(c, 'textContent'), 60) };
		}
	}
	// Interactive content inside a button, a link, a field or a summary is invalid markup, and a press on it can activate the control around it too: the nearest such control above the chosen element (a label is not one: a field inside its label is how forms are written).
	let nested = '';
	for (let n = parentOf(el), k = 0; n && k < 80; n = parentOf(n), k++) if (gm(n, 'matches', ${JSON.stringify(NATIVE_KEYS)})) { nested = ln(n); break; }
	const tag = ln(el);
	const typed = ['input', 'button', 'select', 'textarea'].includes(tag);
	const type = typed ? String(gp(el, 'type') || '') : '';
	let formEl = null;
	if (typed) formEl = gp(el, 'form');
	else for (let n = el, k = 0; n && k < 80; n = parentOf(n), k++) if (ln(n) === 'form') { formEl = n; break; }
	// FORM_FN asks for the element itself: the one the DOM activates.
	if (wantEl) return el;
	let form = null;
	if (formEl) {
		const els = Array.from(gp(formEl, 'elements') || []);
		const submit = (x) => (ln(x) === 'button' && ['submit', ''].includes(String(gp(x, 'type') || ''))) || (ln(x) === 'input' && ['submit', 'image'].includes(String(gp(x, 'type'))));
		form = { method: String(gp(formEl, 'method') || 'get').toLowerCase(), to: String(gp(formEl, 'action') || ''), hasSubmit: els.some(submit), submitter: submit(el) };
	}
	return JSON.stringify({
		inside, cover, tag, type, role: attr(el, 'role'),
		href: tag === 'a' ? String(gp(el, 'href') || '') : '',
		fragmentOnly: tag === 'a' && has(el, 'href') && /^#/.test(String(gm(el, 'getAttribute', 'href'))),
		download: has(el, 'download'), target: attr(el, 'target'),
		disabled: gm(el, 'matches', ':disabled') || attr(el, 'aria-disabled') === 'true',
		readOnly: gp(el, 'readOnly') === true || attr(el, 'aria-readonly') === 'true',
		contenteditable: gp(el, 'isContentEditable') === true,
		autocomplete: attr(el, 'autocomplete'), inputmode: attr(el, 'inputmode'), fieldName: attr(el, 'name'),
		checked: tag === 'input' && (type === 'checkbox' || type === 'radio') ? gp(el, 'checked') === true : (attr(el, 'aria-checked') ? attr(el, 'aria-checked') === 'true' : null),
		invisible: (() => { const s = getComputedStyle(el); return s.opacity === '0' || s.visibility === 'hidden'; })(),
		form: form && { method: form.method, to: form.to, hasSubmit: form.hasSubmit, submitter: form.submitter },
		formMethod: form && form.submitter && has(el, 'formmethod') ? String(gp(el, 'formMethod') || '').toLowerCase() : null,
		formAction: form && form.submitter && has(el, 'formaction') ? String(gp(el, 'formAction') || '') : null,
		options: tag === 'select' ? Array.from(gp(el, 'options') || []).slice(0, 200).map((o) => clean(gp(o, 'label') || gp(o, 'textContent'), 80)) : [],
		optionValues: tag === 'select' ? Array.from(gp(el, 'options') || []).slice(0, 200).map((o) => clean(gp(o, 'value'), 2000)) : [],
		multiple: tag === 'select' && gp(el, 'multiple') === true,
		nested,
	});
}`;

/** What the focused element is, in the same facts (the active element of the page, or its body). */
export const INSPECT_FOCUS = `(${INSPECT_FN}).call(undefined, undefined, 'focus')`;

/**
 * Run in a frame's isolated world with the arguments of INSPECT_FN (the node a press lands on, the ref's node, hit mode): the form that
 * the element the DOM activates would submit, as the browser builds its entry list (HTML, "constructing the entry list"), read through
 * the prototypes' getters. Never `new FormData(form)`: that fires `formdata`, which the page can listen to and change. The controls are
 * those of `form.elements` in tree order (which holds those tied by `form=`), minus disabled ones, unnamed ones,
 * buttons but the submitter, and unchecked boxes. Newlines in names and values are CRLF, as the encoder has them. What this cannot
 * build as the browser does is flagged and the host refuses the form: a file input, a `dirname`, an image submitter, a form-associated
 * custom element, a `wrap=hard` textarea (the browser breaks its lines). Measured against the browser's own body (test fixture, docs/browser.md): a
 * submit button with no value sends the label "Submit", and a control inside a `datalist` is sent, which the specification says it is not.
 */
export const FORM_FN = `function (target, hitMode) { /*bots:form*/
	${HELP}
	const inspect = ${INSPECT_FN};
	const el = inspect.call(this, target, hitMode, true);
	const has = (x, n) => gm(x, 'hasAttribute', n);
	const attr = (x, n) => gm(x, 'getAttribute', n);
	const ln = (x) => gp(x, 'localName');
	const clean = (s, n) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, n);
	const crlf = (s) => String(s).toWellFormed().replace(/\\r\\n|\\r|\\n/g, '\\r\\n');
	const form = ['button', 'input'].includes(ln(el)) ? gp(el, 'form') : null;
	if (!form) return JSON.stringify({ none: true });
	const subType = String(gp(el, 'type') || '');
	const out = {
		url: String(location.href).slice(0, 2000),
		submitter: { tag: ln(el), type: subType, image: subType === 'image', overrides: ['formaction', 'formmethod', 'formenctype', 'formtarget'].some((n) => has(el, n)) },
		method: String(gp(form, 'method') || ''), to: String(gp(form, 'action') || ''), enctype: String(gp(form, 'enctype') || ''),
		target: '', entries: [], files: false, dirname: false, unread: false, tooBig: false, payment: '',
		charset: String(gp(document, 'characterSet') || '').slice(0, 40),
	};
	// A form with an accept-charset of its own is encoded in that, not in the document's: a name that is not UTF-8 is the charset to refuse on (the browser takes the first one it knows, and this takes none for granted).
	if (has(form, 'accept-charset')) { const list = String(attr(form, 'accept-charset')).split(/[\\s,]+/).filter(Boolean); if (list.length) out.charset = (list.find((x) => !/^utf-?8$/i.test(x)) || 'UTF-8').slice(0, 40); }
	// The form's target, or else the document's base: a form with no target of its own goes where <base target> says.
	if (has(form, 'target')) out.target = String(attr(form, 'target')).slice(0, 40);
	else { const b = gm(document, 'querySelector', 'base[target]'); if (b) out.target = String(attr(b, 'target')).slice(0, 40); }
	const PAY = /(^|[_-])(cc|card|cvv|cvc|csc|iban|pan|expir|exp_?(month|year))([_-]|$)/i;
	for (const x of Array.from(gp(form, 'elements') || [])) {
		const t = ln(x);
		if (t.includes('-')) { out.unread = true; continue; }
		if (!['input', 'select', 'textarea', 'button'].includes(t)) continue;
		if (gm(x, 'matches', ':disabled')) continue;
		const ty = t === 'input' || t === 'button' ? String(gp(x, 'type') || '') : '';
		if ((t === 'button' || (t === 'input' && ['submit', 'image', 'reset', 'button'].includes(ty))) && x !== el) continue;
		if (t === 'input' && (ty === 'checkbox' || ty === 'radio') && gp(x, 'checked') !== true) continue;
		const name = attr(x, 'name');
		if (!name) continue;
		if (t === 'input' && ty === 'file') { out.files = true; continue; }
		if (has(x, 'dirname') && attr(x, 'dirname')) out.dirname = true;
		if (t === 'textarea' && String(attr(x, 'wrap') || '').toLowerCase() === 'hard') { out.unread = true; continue; }
		if (out.entries.length >= 100) { out.tooBig = true; break; }
		const labels = Array.from(gp(x, 'labels') || []);
		const label = clean((labels[0] && gp(labels[0], 'textContent')) || attr(x, 'aria-label') || attr(x, 'placeholder') || name, 80);
		const ac = String(attr(x, 'autocomplete') || '').toLowerCase().split(/\\s+/);
		if (!out.payment && (ac.some((a) => a.startsWith('cc-') || a === 'one-time-code') || PAY.test(name) || PAY.test(String(attr(x, 'id') || '')))) out.payment = clean(name, 80);
		const add = (value, shown) => {
			const v = crlf(value);
			if (name.length > 200 || v.length > 2000) out.tooBig = true;
			out.entries.push({ name: crlf(name).slice(0, 200), value: v.slice(0, 2000), label, type: t === 'select' ? 'select' : t === 'textarea' ? 'textarea' : ty, hidden: ty === 'hidden', ...(shown !== undefined ? { shown } : {}) });
		};
		if (t === 'select') {
			for (const o of Array.from(gp(x, 'options') || [])) if (gp(o, 'selected') === true && !gm(o, 'matches', ':disabled')) { const v = String(gp(o, 'value')); const l = clean(gp(o, 'label') || gp(o, 'textContent'), 80); add(v, l !== clean(v, 80) ? l : undefined); }
		} else add(t === 'input' && ty === 'hidden' && name.toLowerCase() === '_charset_' ? 'UTF-8' : t === 'input' && ty === 'submit' && !has(x, 'value') ? 'Submit' : String(gp(x, 'value') ?? ''));
	}
	return JSON.stringify(out);
}`;

/** The focused element itself, after the same drill through open shadow roots as INSPECT_FOCUS (as an object, for the host to ask the browser whether it holds a closed root). */
export const FOCUSED_EL = `(() => { /*bots:focused*/
	${HELP}
	let a = gp(document, 'activeElement') || gp(document, 'body') || gp(document, 'documentElement');
	for (let i = 0; a && i < 20; i++) { const r = gp(a, 'shadowRoot'); const inner = r && gp(r, 'activeElement'); if (!inner) break; a = inner; }
	return a;
})()`;

/** Run on an input: its first label that is on the page, if any (the thing to press when the input itself has no size). */
export const LABEL_FN = `function () { /*bots:label*/
	${HELP}
	const l = Array.from(gp(this, 'labels') || []).find((x) => gm(x, 'getClientRects').length > 0);
	return l || null;
}`;

/** Run on a field (`this`) in an isolated world: select its text, put the caret at its end, set a date or time through the prototype's setter (with input and change), choose an option by index, or say whether the field still has focus (in its own root, and every host above it in theirs). Returns a boolean. */
export const ACT_FN = `function (op, arg) { /*bots:act*/
	${HELP}
	const fire = (el) => { gm(el, 'dispatchEvent', new Event('input', { bubbles: true })); gm(el, 'dispatchEvent', new Event('change', { bubbles: true })); };
	const tag = gp(this, 'localName');
	if (op === 'focused') {
		// The field has focus when the tree it is in says so, and so does the host of that tree in its own, up to the document. (A closed shadow root hides its active element from the document: the host stands for it there.)
		let n = this;
		for (let i = 0; n && i < 20; i++) {
			const r = gm(n, 'getRootNode');
			if (gp(r, 'activeElement') !== n) return false;
			if (gp(r, 'nodeType') !== 11) return true;
			n = gp(r, 'host');
		}
		return false;
	}
	if (op === 'selectAll' || op === 'caretEnd') {
		if (tag === 'input' || tag === 'textarea') {
			try { if (op === 'selectAll') gm(this, 'select'); else { const n = String(gp(this, 'value')).length; gm(this, 'setSelectionRange', n, n); } } catch (e) { /* types with no selection take the text at their end anyway */ }
		} else {
			const r = gm(document, 'createRange');
			r.selectNodeContents(this);
			if (op === 'caretEnd') r.collapse(false);
			const s = gm(document, 'getSelection');
			s.removeAllRanges();
			s.addRange(r);
		}
		return true;
	}
	if (op === 'date') {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, arg);
		fire(this);
		return gp(this, 'value') === arg;
	}
	if (op === 'option') {
		Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex').set.call(this, arg);
		fire(this);
		return gp(this, 'selectedIndex') === arg;
	}
	return false;
}`;

/** Run in the main frame's isolated world: whether the page's text holds `text`. */
export const hasText = (text: string) => `/*bots:has*/ (() => { ${HELP} const b = gp(document, 'body'); return String(b ? gp(b, 'innerText') : '').includes(${JSON.stringify(text)}); })()`;

/** Whether text holds a run of 13 to 19 digits, spaces and dashes allowed between them, that passes the Luhn check. */
export function looksLikeCard(s: string): boolean {
	for (const m of s.matchAll(/\d(?:[ -]?\d){12,18}/g)) {
		const d = m[0].replace(/\D/g, "");
		if (d.length < 13 || d.length > 19) continue;
		let sum = 0;
		for (let i = 0; i < d.length; i++) {
			let n = Number(d[d.length - 1 - i]);
			if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
			sum += n;
		}
		if (sum % 10 === 0) return true;
	}
	return false;
}

export type Facts = {
	inside: boolean;
	cover: { kind: string; name: string } | null;
	tag: string;
	type: string;
	role: string;
	href: string;
	fragmentOnly: boolean;
	download: boolean;
	target: string;
	disabled: boolean;
	readOnly: boolean;
	contenteditable: boolean;
	autocomplete: string;
	inputmode: string;
	/** The control's `name` attribute: what a form sends it under. */
	fieldName: string;
	checked: boolean | null;
	invisible: boolean;
	form: { method: string; to: string; hasSubmit: boolean; submitter: boolean } | null;
	formMethod: string | null;
	formAction: string | null;
	options: string[];
	/** The value each option would send, beside its label: what a card compares with what the form read. */
	optionValues: string[];
	multiple: boolean;
	/** The tag of the nearest native control (not a label) above the element a press lands on: it may be activated by the same press. */
	nested: string;
	/** Set by the host, not by the page's script: the focused element holds a closed shadow root, which a script of this browser cannot see into. */
	closedShadow: boolean;
};

const str = (v: unknown, max = 2000) => (typeof v === "string" ? v.slice(0, max) : "");
const bool = (v: unknown) => v === true;

/** The facts of an inspect, checked and bounded: nothing the guest says is believed in its shape. */
export function parseFacts(raw: unknown): Facts | undefined {
	let p: unknown;
	try {
		p = typeof raw === "string" && raw.length < 200_000 ? JSON.parse(raw) : undefined;
	} catch {}
	if (!isObj(p) || typeof p.tag !== "string") return undefined;
	const f = isObj(p.form) ? { method: str(p.form.method, 10), to: str(p.form.to), hasSubmit: bool(p.form.hasSubmit), submitter: bool(p.form.submitter) } : null;
	const cover = isObj(p.cover) ? { kind: str(p.cover.kind, 40), name: str(p.cover.name, 60) } : null;
	return {
		inside: p.inside !== false,
		cover,
		tag: str(p.tag, 40),
		type: str(p.type, 40),
		role: str(p.role, 40),
		href: str(p.href),
		fragmentOnly: bool(p.fragmentOnly),
		download: bool(p.download),
		target: str(p.target, 20),
		disabled: bool(p.disabled),
		readOnly: bool(p.readOnly),
		contenteditable: bool(p.contenteditable),
		autocomplete: str(p.autocomplete, 80),
		inputmode: str(p.inputmode, 40),
		fieldName: str(p.fieldName, 200),
		checked: typeof p.checked === "boolean" ? p.checked : null,
		invisible: bool(p.invisible),
		form: f,
		formMethod: typeof p.formMethod === "string" ? str(p.formMethod, 10) : null,
		formAction: typeof p.formAction === "string" ? str(p.formAction) : null,
		options: Array.isArray(p.options) ? p.options.slice(0, 200).map((o) => str(o, 80)) : [],
		optionValues: Array.isArray(p.optionValues) ? p.optionValues.slice(0, 200).map((o) => str(o, 2000)) : [],
		multiple: bool(p.multiple),
		nested: str(p.nested, 20),
		closedShadow: false,
	};
}

export type FormEntry = { name: string; value: string; label: string; type: string; hidden: boolean; shown?: string };
/** What FORM_FN read: the form a submit button would send, as the browser builds it. */
export type FormRead = {
	url: string;
	submitter: { tag: string; type: string; image: boolean; overrides: boolean };
	method: string;
	to: string;
	enctype: string;
	target: string;
	entries: FormEntry[];
	files: boolean;
	dirname: boolean;
	unread: boolean;
	tooBig: boolean;
	payment: string;
	/** The document's character set, which the browser encodes the form in (`document.characterSet`); empty when the read did not give one. */
	charset: string;
};

/** At most this many visible and this many hidden entries are read; a form with more is refused before the check. */
export const MAX_ENTRIES = 40;
const MAX_FORM_RAW = 256 * 1024;

/** The answer of FORM_FN, checked and bounded the way parseFacts does; undefined when it is not one (or when the element is not in a form any more). */
export function parseForm(raw: unknown): FormRead | undefined {
	let p: unknown;
	try {
		p = typeof raw === "string" && raw.length <= MAX_FORM_RAW ? JSON.parse(raw) : undefined;
	} catch {}
	if (!isObj(p) || p.none === true || !isObj(p.submitter) || !Array.isArray(p.entries) || p.entries.length > 100) return undefined;
	const entries: FormEntry[] = [];
	for (const e of p.entries) {
		if (!isObj(e) || typeof e.name !== "string" || typeof e.value !== "string" || typeof e.label !== "string" || typeof e.type !== "string" || typeof e.hidden !== "boolean") return undefined;
		if (e.name.length > 200 || e.value.length > 2000 || e.label.length > 80 || e.type.length > 20 || (e.shown !== undefined && (typeof e.shown !== "string" || e.shown.length > 80))) return undefined;
		entries.push({ name: e.name, value: e.value, label: e.label, type: e.type, hidden: e.hidden, ...(e.shown !== undefined ? { shown: e.shown as string } : {}) });
	}
	if (typeof p.url !== "string" || typeof p.method !== "string" || typeof p.to !== "string" || typeof p.enctype !== "string" || typeof p.target !== "string" || typeof p.payment !== "string") return undefined;
	const hidden = entries.filter((e) => e.hidden).length;
	return {
		url: p.url.slice(0, 2000),
		submitter: { tag: str(p.submitter.tag, 20), type: str(p.submitter.type, 20), image: bool(p.submitter.image), overrides: bool(p.submitter.overrides) },
		method: str(p.method, 10),
		to: str(p.to),
		enctype: str(p.enctype, 80),
		target: str(p.target, 40),
		entries,
		files: bool(p.files),
		dirname: bool(p.dirname),
		unread: bool(p.unread),
		tooBig: bool(p.tooBig) || hidden > MAX_ENTRIES || entries.length - hidden > MAX_ENTRIES,
		payment: str(p.payment, 80),
		charset: typeof p.charset === "string" ? str(p.charset, 40) : "",
	};
}

/** Tags with behaviour of their own when pressed or keyed: `role` and `contenteditable` are attributes the page sets, and on these they do not make the element a field. (An `input` is judged by its type alone.) */
const ACTIVATING_TAGS = new Set(["button", "a", "area", "select", "summary", "label", "iframe", "option", "optgroup", "details", "video", "audio", "object", "embed"]);
const TEXT_TYPES = new Set(["text", "search", "email", "tel", "url", "number", "password"]);
export const DATE_TYPES = new Set(["date", "time", "datetime-local"]);
/** A field a persona may type in: a text-like input, a textarea, contenteditable or an ARIA text box, and not disabled or read-only. Whether it is a secret is asked first. */
export const isEditable = (f: Facts): boolean => !f.disabled && !f.readOnly && (f.tag === "input" ? TEXT_TYPES.has(f.type) || DATE_TYPES.has(f.type) : f.tag === "textarea" || (!ACTIVATING_TAGS.has(f.tag) && (f.contenteditable || ["textbox", "searchbox", "spinbutton"].includes(f.role))));

/** `password` or `code` for a field that takes a password, a card number or a one-time code, else undefined. */
export function secretKind(f: Facts): "password" | "code" | undefined {
	const ac = f.autocomplete.split(/\s+/);
	if (f.type === "password" || ac.includes("current-password") || ac.includes("new-password")) return "password";
	if (ac.some((t) => t === "cc-number" || t === "cc-csc" || t.startsWith("cc-exp") || t === "one-time-code")) return "code";
	return undefined;
}

const CHOICE_ROLES = new Set(["checkbox", "radio", "switch", "option", "gridcell", "tab", "menuitemcheckbox", "menuitemradio"]);

export type Effect =
	| { kind: "link"; to: string }
	| { kind: "form"; method: string; to: string }
	| { kind: "choice"; inForm: boolean; formHasSubmit: boolean }
	| { kind: "dialog"; type: string; message: string }
	/** A key goes to a part of the page this browser cannot read: a frame, or a closed component. */
	| { kind: "hidden" }
	/** A press lands on a control inside another control. */
	| { kind: "nested"; tag: string }
	| { kind: "unknown" };

const SUBMIT_TYPES = new Set(["submit", "image"]);
const FRAME_OWNERS = new Set(["iframe", "frame", "object", "embed", "fencedframe"]);
/** What a press on the control would do, from its markup. A click or submit handler may do something else, so each line built from this says so. */
export function effectOf(f: Facts): Effect {
	if (f.tag === "a" && /^https:\/\//i.test(f.href) && !f.fragmentOnly && !f.download) return { kind: "link", to: f.href };
	const submit = f.form?.submitter && (f.tag === "button" || (f.tag === "input" && SUBMIT_TYPES.has(f.type)));
	if (submit && f.form) {
		const method = (f.formMethod ?? f.form.method) || "get";
		if (method === "dialog") return { kind: "unknown" };
		return { kind: "form", method: method === "post" ? "POST" : "GET", to: f.formAction ?? f.form.to };
	}
	if (f.tag === "select" || (f.tag === "input" && (f.type === "checkbox" || f.type === "radio" || f.type === "range")) || CHOICE_ROLES.has(f.role)) return { kind: "choice", inForm: f.form !== null, formHasSubmit: f.form?.hasSubmit === true };
	return { kind: "unknown" };
}

/** The effect in the words shared by the refusal, and in stage 1b the card and the checker's input. */
export function effectLine(e: Effect, label: string, to = ""): string {
	const scripts = ", unless the page's scripts handle it instead";
	if (e.kind === "link") return `it opens ${oneLine(e.to, 300)} (a link)${scripts}`;
	if (e.kind === "form") return `it sends a form with ${e.method} to ${oneLine(e.to, 300)}${scripts}`;
	if (e.kind === "choice") return `it changes “${oneLine(label, 80)}”${to ? ` to “${oneLine(to, 80)}”` : ""}, ${e.inForm ? "in a form with no submit button of its own" : "outside a form"}, so it may save at once`;
	if (e.kind === "dialog") return `it answers yes to the page's question “${oneLine(e.message, 200)}”`;
	if (e.kind === "hidden") return "it goes to a part of the page this browser cannot read (a frame or a closed component)";
	if (e.kind === "nested") return `it is inside a <${oneLine(e.tag, 20)}>, which the press may activate too${scripts}`;
	return "it is not a form: the page's own scripts decide what it does";
}

export type Step = { action: "click" | "check" | "uncheck" | "select" | "fill" | "type" | "press" | "accept_dialog"; key?: string; dialogType?: string; message?: string };
export type Route = { kind: "free" } | { kind: "prepare" } | { kind: "check"; effect: Effect };

/** Prepare steps run only with no signed-in state: a link, and a choice in a form that has a submit of its own. */
const prepared = (e: Effect, signedIn: boolean): Route => (!signedIn && (e.kind === "link" || (e.kind === "choice" && e.inForm && e.formHasSubmit)) ? { kind: "prepare" } : { kind: "check", effect: e });

/**
 * Which way a step goes: free, prepare (a step that only reads or prepares, run at once), or to the checker (stage 1a.3; until
 * it is built the step is refused). `facts` are those of the control the step acts on, or for a key the element that has focus; an accept of a dialog needs none.
 */
export function route(step: Step, facts: Facts | undefined, opts: { signedIn: boolean }): Route {
	const { signedIn } = opts;
	if (step.action === "accept_dialog") return step.dialogType === "alert" ? { kind: "free" } : { kind: "check", effect: { kind: "dialog", type: step.dialogType ?? "confirm", message: step.message ?? "" } };
	const f = facts as Facts;
	// A press on a control inside another control may activate the one around it too (its submission is stopped by the veto, but a script button has none).
	if (["click", "check", "uncheck"].includes(step.action) && f.nested) return { kind: "check", effect: { kind: "nested", tag: f.nested } };
	// A key at a frame's owner goes into a page that was never inspected, and one at a closed component's host into a tree nobody can read.
	if (step.action === "press" && !["Tab", "Escape"].includes(step.key ?? "") && (FRAME_OWNERS.has(f.tag) || f.closedShadow)) return { kind: "check", effect: { kind: "hidden" } };
	// A click on an editable field that holds no secret only puts the caret in it, when the markup says nothing else would happen there.
	if (step.action === "click" && !signedIn && isEditable(f) && secretKind(f) === undefined && effectOf(f).kind === "unknown") return { kind: "prepare" };
	if (step.action === "fill" || step.action === "type") return isEditable(f) && !signedIn ? { kind: "prepare" } : { kind: "check", effect: { kind: "unknown" } };
	if (step.action !== "press") return prepared(step.action === "select" ? { kind: "choice", inForm: f.form !== null, formHasSubmit: f.form?.hasSubmit === true } : effectOf(f), signedIn);
	const key = step.key ?? "";
	const e = effectOf(f);
	// Editing keys are free in a field only when the control is not also something the markup says it activates.
	const editable = isEditable(f) && secretKind(f) === undefined && e.kind === "unknown";
	const onBody = f.tag === "body" || f.tag === "html";
	if (["Tab", "Escape", "PageUp", "PageDown"].includes(key)) return { kind: "free" };
	if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return editable || onBody ? { kind: "free" } : e.kind === "choice" ? prepared(e, signedIn) : { kind: "check", effect: { kind: "unknown" } };
	if (key === "Backspace" || key === "Delete") return editable ? { kind: "free" } : { kind: "check", effect: { kind: "unknown" } };
	if (key === "Space") return editable || onBody ? { kind: "free" } : prepared(e, signedIn);
	// Enter: a form-associated control in a form (an input of any type, even a checkbox or a radio button, or a select) submits the form implicitly, a submit button is its own press, a link is a link; elsewhere nobody knows.
	const implicit = f.form !== null && (f.tag === "select" || (f.tag === "input" && !SUBMIT_TYPES.has(f.type) && f.type !== "button" && f.type !== "reset"));
	if (implicit && f.form) return { kind: "check", effect: f.form.method === "dialog" ? { kind: "unknown" } : { kind: "form", method: f.form.method === "post" ? "POST" : "GET", to: f.form.to } };
	return prepared(e, signedIn);
}

/** Keys as DevTools takes them. */
export const KEYS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
	Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	Tab: { key: "Tab", code: "Tab", vk: 9 },
	Escape: { key: "Escape", code: "Escape", vk: 27 },
	Space: { key: " ", code: "Space", vk: 32, text: " " },
	Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
	Delete: { key: "Delete", code: "Delete", vk: 46 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	Home: { key: "Home", code: "Home", vk: 36 },
	End: { key: "End", code: "End", vk: 35 },
	PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
	PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
};

/** The centre of a quad, or undefined for one with no area. */
export function centre(q: unknown): { x: number; y: number } | undefined {
	if (!Array.isArray(q) || q.length < 8 || !q.slice(0, 8).every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
	const [x1, y1, x2, y2, x3, y3, x4, y4] = q as number[];
	const area = Math.abs(x1 * y2 - x2 * y1 + (x2 * y3 - x3 * y2) + (x3 * y4 - x4 * y3) + (x4 * y1 - x1 * y4)) / 2;
	return area > 0.5 ? { x: (x1 + x2 + x3 + x4) / 4, y: (y1 + y2 + y3 + y4) / 4 } : undefined;
}

/** The sentences a step answers with, other than the ones built from a name; the owner is who they send the persona to. */
export function sentences(owner: Owner) {
	const n = owner.name;
	const N = cap(n);
	const W = reach(owner);
	return {
		unreadable: "The page could not be read.",
		noRef: (ref: string) => `Not done: there is no ${ref} in your latest snapshot. Take a snapshot and use one of its refs.`,
		gone: (ref: string) => `Not done: ${ref} is from a page that has gone. Take a snapshot of this page and use a ref from it.`,
		removed: (ref: string) => `Not done: ${ref} is not on the page now; the page changed since your snapshot. Take a snapshot.`,
		otherTab: (ref: string, tab: string) => `Not done: ${ref} is from tab ${tab}. Use tab_switch to go back to it, or take a snapshot of this tab.`,
		covered: (verb: string, ref: string, what: string, cover: { kind: string; name: string } | null) => `Not ${verb}: at ${ref} (${what}) the page shows ${cover ? `${cover.kind === "dialog" ? "dialog" : oneLine(cover.kind, 40) || "another element"}${cover.name ? ` “${oneLine(cover.name, 60)}”` : ""}` : "something else"} on top. Deal with that first, or scroll.`,
		shifted: (verb: string, ref: string, what: string) => `Not ${verb}: the page moved something under the pointer at ${ref} (${what}) just before it was pressed. Nothing was pressed. Take a snapshot.`,
		noSize: (verb: string, ref: string) => `Not ${verb}: ${ref} has no size on the page; it is hidden. Take a snapshot; the control you want may be another one.`,
		notField: (verb: string, ref: string, what: string) => `Not ${verb}: ${ref} is ${/^[aeiou]/i.test(what) ? "an" : "a"} ${what}, not a field you can type in.`,
		password: (verb: string, ref: string) => `Not ${verb}: ${ref} is a password field, and this browser types no passwords. If the task needs a sign-in, tell ${n} ${W}.`,
		code: (verb: string, ref: string) => `Not ${verb}: ${ref} asks for a card number or a one-time code, which this browser does not type. Tell ${n} ${W} what the task needs.`,
		card: "Not typed: the text holds what looks like a card number, which this browser does not type.",
		lineBreak: "Not typed: the text has a line break.",
		tooLong: `Not typed: the text is longer than ${MAX_TEXT.toLocaleString("en-US")} characters.`,
		locked: (verb: string, ref: string, disabled: boolean) => `Not ${verb}: ${ref} is ${disabled ? "disabled" : "read-only"}, so nothing can be typed in it.`,
		focusLost: (verb: string, ref: string) => `Not ${verb}: the page moved the focus away from ${ref} before any text went in. Nothing was typed.`,
		noOption: (ref: string, text: string, options: string[]) => `Not selected: ${ref} has no option labelled “${oneLine(text, 80)}”. Its options: ${options.slice(0, 20).map((o) => oneLine(o, 80)).join(", ")}${options.length > 20 ? ", …" : ""}.`,
		dialogOpen: (type: string, message: string) => `Not done: the page has a dialog open (${oneLine(type, 20)}: “${oneLine(message, 300)}”). Use accept_dialog or dismiss_dialog first.`,
		/** A checked form went and a dialog is held: what went comes first, then where the dialog is. `went` is "The browser let the form go as it was checked (<METHOD> to <where>)". */
		formWentDialog: (went: string, tab?: string) => `${went}; do not send it again. The page then opened a dialog${tab ? ` in tab ${oneLine(tab, 20)}: use tab_switch to go to it, then accept_dialog or dismiss_dialog` : ": use accept_dialog or dismiss_dialog"}.`,
		dialogElsewhere: (tab: string) => `Not done: tab ${oneLine(tab, 20)} has a dialog open. Use tab_switch to go to it, then accept_dialog or dismiss_dialog.`,
		noDialog: "Not done: the page has no dialog open.",
		backForm: (url: string) => `Not done: going back would send a form again (${oneLine(url, 300)}). Open the page with open instead.`,
		forwardForm: (url: string) => `Not done: going forward would send a form again (${oneLine(url, 300)}). Open the page with open instead.`,
		noBack: "Not done: there is no earlier page in this tab.",
		noForward: "Not done: there is no later page in this tab.",
		reloadForm: "Not reloaded: this page came from a submitted form, and reloading would send it again.",
		slow: "Not done: the page did not answer within 5 s. Take a snapshot to see where it is.",
		noTab: (tab: string) => `Not switched: there is no tab ${oneLine(tab, 20)}. tab_list shows the open ones.`,
		noTabs: "Not done: no tab is open in this browser. Use open to load a page.",
		notCovered: (effect: string, why: string) => `Not done: ${N}'s words do not cover this step (${effect}): ${why}. Nothing was pressed. Tell ${n} ${W} what you would press, on which site and what it would send, and ask ${n} to say in one message what to do and on which site; a bare yes is not enough.`,
		siteNotNamed: (domain: string, standing = false, short = false) => (standing ? `Not done: the words in your persona.md do not name this site (${domain}) on their line. Nothing was pressed. Only ${n} can change that; tell ${n} ${W} what you would do and on which site.` : `Not done: ${N}'s words do not name this site (${domain}). Nothing was pressed. Ask ${n} to say in one message what to do and to ${short ? "" : "name the site or "}write ${domain}; a bare yes is not enough.`),
		standingCap: (domain: string, count: number) => `Not done: this run has already taken ${count} steps on ${domain} on the words in your persona.md. Nothing was pressed. Tell ${n} ${W} what is left to do.`,
		notBuilt: "the check is not built yet",
		formPassword: (label: string) => `Not done: this form sends a password field (“${oneLine(label, 80)}”), and this browser signs in nowhere. Nothing was pressed. If the task needs a sign-in, tell ${n} ${W}.`,
		formPayment: (label: string) => `Not done: this form sends what looks like payment details (“${oneLine(label, 80)}”), and this browser makes no payments. Nothing was pressed. Tell ${n} ${W} what the task needs.`,
		formSite: (to: string, page: string) => `Not done: this form sends to ${oneLine(to, 100)}, another site than ${oneLine(page, 100)}, and this browser sends no form to another site. Nothing was pressed. Tell ${n} ${W} what you would press and where it would go.`,
		formEncoding: (how: string) => `Not done: this form sends its fields in a way this browser cannot check (${how}). Nothing was pressed. Tell ${n} ${W} what you would press, on which site and what it would send.`,
		formTarget: (target: string) => `Not done: this form sends into another window (“${oneLine(target, 40)}”), which this browser cannot check. Nothing was pressed. Tell ${n} ${W} what you would press.`,
		formBig: `Not done: this form sends more fields, or longer ones, than the check reads. Nothing was pressed. Tell ${n} ${W} what you would press, on which site and what it would send.`,
		formButton: `Not done: this button sends the form to an address, with a method or an encoding, or into a window of its own (formaction, formmethod, formenctype or formtarget), which this browser cannot check. Nothing was pressed. Tell ${n} ${W} what you would press, on which site and what it would send.`,
		formFrame: `Not done: this form is in a frame of the page, which this browser cannot check. Nothing was pressed. Tell ${n} ${W} what you would press, on which site and what it would send.`,
		keyForm: `Not done: this key would send a form, which this browser does only for a click on the form's submit button, where the check can read what it sends. Nothing was pressed. Click the button instead, or tell ${n} ${W} what you would press, on which site and what it would send.`,
		keyHidden: `Not done: the key would go to a part of the page this browser cannot read (a frame or a closed component), so it cannot be checked. Nothing was pressed. Tell ${n} ${W} what you would press.`,
		checksUsed: `Not done: this run has used its ${MAX_CHECKS} checks. Nothing was pressed. Tell ${n} ${W} what you would press, on which site and what it would send.`,
		refusedEarlier: (site: string) => `Not done: a step like this on ${site} was already refused in this run, and ${n} has written nothing since. Nothing was pressed. Ask ${n} to say in one message what to do and on which site; a bare yes is not enough.`,
		fillUnchecked: `Not done: this browser does not check typing into this field yet. Nothing was pressed. Tell ${n} ${W} what you would type, and on which site.`,
		checkSilent: `Not done: the check did not answer. Nothing was pressed. Try once more; if it fails again, tell ${n}.`,
		stepBig: `Not done: this step is longer than the check reads. Nothing was pressed. Tell ${n} ${W} what you would press, and on which site.`,
		formCharset: "Not done: this page sends its form in an old character encoding the browser cannot check. Nothing was pressed.",
		formDialog: "Not done: this form closes a dialog and sends nothing, so there is nothing to check. Nothing was pressed.",
		siteClosed: (site: string) => `Not done: two steps on ${site} were refused in this run, and ${n} has written nothing since. Nothing was pressed. Ask ${n} to say in one message what to do and on which site; a bare yes is not enough.`,
		tookEarlier: `Not done: this same form was already sent in this run, whatever ${n} has written since. Nothing was pressed. Do not try it again.`,
		recordFailed: `Not done: the record of this step could not be kept, so it was not taken. Nothing was pressed. Tell ${n} ${W} what you would press, on which site and what it would send.`,
		/** The persona's result line when a card he sent lets the step go. */
		cardAllowed: (id: string) => `[browser] ${N} allowed exactly this step once, on card ${id}.`,
		/** The persona's result line when a card he sent while the step waited lets it go. */
		cardLive: (id: string) => `[browser] ${N} allowed it on card ${id}.`,
		/** A refusal that put the step on a card, when nothing waits for him: he is not there, or the run has too little time left. */
		cardFiled: (effect: string, why: string, id: string, because: "away" | "time" = "away") => `Not done: ${N}'s words do not cover this step (${effect}): ${why}. ${because === "time" ? "This run has too little time left to wait for an answer" : `${N} is not waiting on this run`}, so card ${id} asks ${n} for later. Nothing was pressed. If ${n} allows it, you get a message and do the steps again. Go on with the rest of the task, and say in your answer that this step waits for ${n}.`,
		/** He refused the card while the step waited. */
		cardDeclined: (id: string, reason?: string) => `Not done: ${N} declined this step on card ${id}${reason ? `: “${oneLine(reason, 300)}”` : ""}. Nothing was pressed. Do not try it again in this run.`,
		/** He did not answer in time. */
		cardTimeout: (effect: string, why: string, id: string, by: string) => `Not done: ${N}'s words do not cover this step (${effect}): ${why}. Card ${id} asked ${n}, and there was no answer by ${by}, so it did not wait longer. Nothing was pressed. ${N} can still allow it once on that card; then you get a message and do the steps again. Go on with the rest of the task, and say in your answer that this step waits for ${n}.`,
		/** The owner wrote to the persona while the step waited. */
		cardSteered: (id: string) => `Not done: ${N} wrote to you while this step waited on card ${id}, so it stopped waiting. Nothing was pressed. Read ${n}'s message, which comes next; if ${n}'s words now cover the step, take it again and it is checked again. ${N} can still allow it once on the card.`,
		/** The browser closed while the step waited. */
		cardClosed: (id: string) => `The browser of this run stopped while the step waited on card ${id}, and does not open again in this run. Nothing was pressed. ${N} can still allow it once on the card; then you get a message and do the steps again.`,
		/** A refusal that no card can follow: a cap, or a form too long to show. */
		cardNone: (effect: string, why: string, cap: string) => `Not done: ${N}'s words do not cover this step (${effect}): ${why}. Nothing was pressed, and no card asks ${n}: ${cap}. Tell ${n} ${W} what you would press, on which site and what it would send.`,
		/** A step like one already refused, with a card pending for it. */
		cardPending: (site: string, id: string) => `Not done: a step like this on ${site} was already refused in this run, and card ${id} asks ${n} about it. Nothing was pressed. If ${n} allows it, you get a message; otherwise ask ${n} to say in one message what to do and on which site; a bare yes is not enough.`,
		/** The run his Allow woke found the form not as he saw it on the card. */
		cardChanged: (id: string) => `Not done: the form is not as ${n} saw it on card ${id} (the page changed a value). Nothing was pressed. The card was closed; tell ${n} ${W} what changed if you can see it.`,
		/** A step like one he already allowed on a card: the form waits for the run his Allow wakes. */
		cardWaitsWake: (id: string) => `Not done: ${N} already allowed this step on card ${id}, and it waits for the run the Allow wakes. Nothing was pressed. Do not try it again; go on with the rest of the task.`,
		/** A step like one he allowed while a run waited, which is being sent now. */
		cardSendingNow: (id: string) => `Not done: ${N} allowed this step on card ${id}, and it is being sent now. Nothing was pressed by this step. Do not try it again.`,
		/** He took the card back between his Send and the press. */
		cardTakenBack: `Not done: ${N} took the card back. Nothing was pressed.`,
		/** The card he sent is closed or used by the time of the press. */
		cardNotOpen: "Not done: the card is no longer open. Nothing was pressed. Take a snapshot and try the step again if it is still wanted.",
		stale: (what: string) => `Not done: the page changed while the step was checked (${what}). Nothing was pressed. Take a snapshot; if the step is still needed it is checked again.`,
	};
}
