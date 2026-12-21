// A display block (docs/blocks.md): what bots_show turns a persona's OpenUI Lang into, the tree a message to the owner carries in its
// `block` header, and the plain text its body holds for every reader that does not draw it. The catalog is small and display-only: no
// links, images, buttons or state. Our own parser reads the subset of OpenUI Lang the catalog needs (positional arguments, strings,
// numbers, lists and names), so nothing from the model is ever run, and every tree, written or read back, goes through one checker.
import type { DisplayFormat } from "./plugin-api.ts";
import { HIDDEN } from "./text.ts";

export type Tone = "neutral" | "good" | "warn" | "bad";
export type StepState = "done" | "now" | "todo";
export type Stat = { c: "Stat"; label: string; value: string; change?: string; tone?: Tone };
export type Tag = { c: "Tag"; text: string; tone?: Tone };
export type Callout = { c: "Callout"; tone: Tone; title: string; text?: string };
export type Step = { c: "Step"; title: string; detail?: string; state?: StepState };
export type Steps = { c: "Steps"; items: Step[] };
export type Item = { c: "Item"; title: string; meta?: string; href?: string; persona?: string };
export type EntityList = { c: "EntityList"; items: Item[] };
export type Table = { c: "Table"; columns: string[]; rows: string[][] };
export type Bar = { c: "Bar"; label: string; value: number };
export type BarChart = { c: "BarChart"; title: string; bars: Bar[]; unit?: string };
export type Row = { c: "Row"; children: (Stat | Tag)[] };
/** A link to a place in the page (a plugin view only): "#/..." and nothing else. */
export type Link = { c: "Link"; label: string; href: string };
/** A button that runs one of the plugin's registered actions (a plugin view only), with plain arguments. */
export type Button = { c: "Button"; label: string; action: string; args?: Record<string, string | number | boolean>; tone?: Tone };
export type CardChild = Stat | Tag | Callout | Steps | EntityList | Table | BarChart | Row | Link | Button;
export type Card = { c: "Card"; title?: string; children: CardChild[] };
export type Node = Card | CardChild | Step | Item | Bar;
/** What a plugin's view answers (docs/plugins.md, Declarative pages): a Card drawn with the house's components, or null for nothing to show. */
export type PluginView = Card | null;

/** What a message's `block` header holds. `words` is the persona's text above the block, as the page shows it. */
export type Block = { v: 1; words?: string; root: Card };

type Arg = "str" | "str?" | "value" | "num" | "tone" | "tone?" | "state?" | "strs" | "rows" | "href" | "href?" | "id?" | "name" | "args?" | `list:${string}`;
type Catalog = Record<string, [string, Arg][]>;
/** Each component's arguments, in order; optional ones last, since arguments are positional. */
export const CATALOG: Catalog = {
	Card: [["title", "str"], ["children", "list:Stat|Tag|Callout|Steps|EntityList|Table|BarChart|Row"]],
	Row: [["children", "list:Stat|Tag"]],
	Stat: [["label", "str"], ["value", "value"], ["change", "str?"], ["tone", "tone?"]],
	Callout: [["tone", "tone"], ["title", "str"], ["text", "str?"]],
	Steps: [["items", "list:Step"]],
	Step: [["title", "str"], ["detail", "str?"], ["state", "state?"]],
	EntityList: [["items", "list:Item"]],
	Item: [["title", "str"], ["meta", "str?"]],
	Table: [["columns", "strs"], ["rows", "rows"]],
	BarChart: [["title", "str"], ["bars", "list:Bar"], ["unit", "str?"]],
	Bar: [["label", "str"], ["value", "num"]],
	Tag: [["text", "str"], ["tone", "tone?"]],
};
type SourceCatalog = Record<string, [string, string][]>;

/**
 * What a plugin's view may use (API 9): the same components, a Card whose title may be left out (a section is headed by its page's label), an Item
 * that links to a place in the page and shows a persona's picture, a Link, and a Button that runs one of the plugin's registered actions. Every
 * string is still text: a link goes only to an address inside the page ("#/..."), never to a web address.
 */
export const PLUGIN_CATALOG: Catalog = {
	...CATALOG,
	Card: [["title", "str?"], ["children", "list:Stat|Tag|Callout|Steps|EntityList|Table|BarChart|Row|Link|Button"]],
	Item: [["title", "str"], ["meta", "str?"], ["href", "href?"], ["persona", "id?"]],
	Link: [["label", "str"], ["href", "href"]],
	Button: [["label", "str"], ["action", "name"], ["args", "args?"], ["tone", "tone?"]],
};
const HREF = /^#\/[A-Za-z0-9._~%\/-]{0,200}$/;
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ACTION = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_ARGS = 8;

const TONES = ["neutral", "good", "warn", "bad"];
const STATES = ["done", "now", "todo"];
/** How many of a list a component may hold. */
const LIST_MAX: Record<string, number> = { Card: 12, Row: 6, Steps: 20, EntityList: 40, BarChart: 24 };
const PLUGIN_LIST_MAX: Record<string, number> = { ...LIST_MAX, Card: 24 };

export const MAX_SOURCE = 8000;
export const MAX_STRING = 200;
/** A Callout's text says why: a little more room than a label. */
export const MAX_CALLOUT = 300;
export const MAX_WORDS = 2000;
const MAX_COLUMNS = 8;
const MAX_ROWS = 40;
const MAX_ITEMS = 120;

export type Bad = { path: string; message: string };
const bad = (path: string, message: string): Bad => ({ path, message });
export const isBad = (x: unknown): x is Bad => !!x && typeof x === "object" && "path" in x && "message" in x && !("c" in x);

/** The signatures as the tool's description lists them: `Stat(label, value, change?, tone?)`. */
export function signatures(catalog: SourceCatalog = CATALOG): string {
	return Object.entries(catalog)
		.map(([name, args]) => `${name}(${args.map(([a, t]) => a + (t.endsWith("?") ? "?" : "")).join(", ")})`)
		.join("\n");
}

// ---- reading OpenUI Lang ----

type Tok = { k: "id" | "str" | "num" | "p"; v: string; at: number };

function tokens(src: string): Tok[] | Bad {
	const out: Tok[] = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i];
		if (/\s/.test(ch)) { i++; continue; }
		if (ch === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
		if (ch === '"' || ch === "'") {
			const start = i;
			let s = "";
			i++;
			while (i < src.length && src[i] !== ch) {
				if (src[i] === "\\" && i + 1 < src.length) {
					const e = src[i + 1];
					s += e === "n" ? " " : e === "t" ? " " : e;
					i += 2;
					continue;
				}
				if (src[i] === "\n") return bad("/block", `a string that starts at character ${start} runs past the end of its line; close it with ${ch}`);
				s += src[i++];
			}
			if (i >= src.length) return bad("/block", `a string that starts at character ${start} is never closed`);
			i++;
			out.push({ k: "str", v: s, at: start });
			continue;
		}
		const num = /^-?\d+(?:\.\d+)?/.exec(src.slice(i));
		if (num) { out.push({ k: "num", v: num[0], at: i }); i += num[0].length; continue; }
		const id = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
		if (id) { out.push({ k: "id", v: id[0], at: i }); i += id[0].length; continue; }
		if ("=(),[]".includes(ch)) { out.push({ k: "p", v: ch, at: i }); i++; continue; }
		return bad("/block", `unexpected ${JSON.stringify(ch)} at character ${i}; a block is lines of name = Component(arguments)`);
	}
	return out;
}

type Expr = { k: "call"; name: string; args: Expr[] } | { k: "str"; v: string } | { k: "num"; v: number } | { k: "list"; items: Expr[] } | { k: "ref"; name: string } | { k: "null" };

function parseSource(src: string, catalog: SourceCatalog): Map<string, Expr> | Bad {
	const toks = tokens(src);
	if (isBad(toks)) return toks;
	let i = 0;
	const peek = () => toks[i];
	const expect = (v: string): Bad | null => {
		const t = toks[i];
		if (!t || t.k !== "p" || t.v !== v) return bad("/block", `expected ${JSON.stringify(v)} ${t ? `before ${JSON.stringify(t.v)} at character ${t.at}` : "at the end"}`);
		i++;
		return null;
	};
	const expr = (): Expr | Bad => {
		const t = toks[i];
		if (!t) return bad("/block", "the block ends in the middle of a statement");
		if (t.k === "str") { i++; return { k: "str", v: t.v }; }
		if (t.k === "num") { i++; return { k: "num", v: Number(t.v) }; }
		if (t.k === "p" && t.v === "[") {
			i++;
			const items: Expr[] = [];
			while (peek() && !(peek().k === "p" && peek().v === "]")) {
				const e = expr();
				if (isBad(e)) return e;
				items.push(e);
				if (peek() && peek().k === "p" && peek().v === ",") i++;
				else break;
			}
			const e = expect("]");
			return e ?? { k: "list", items };
		}
		if (t.k === "id") {
			i++;
			if (t.v === "null" || t.v === "undefined") return { k: "null" };
			if (peek() && peek().k === "p" && peek().v === "(") {
				i++;
				const args: Expr[] = [];
				while (peek() && !(peek().k === "p" && peek().v === ")")) {
					// An argument given by name (state="done"), as models often write one: put in its place by the catalog.
					const named = peek().k === "id" && toks[i + 1]?.k === "p" && toks[i + 1].v === "=" ? toks[i].v : null;
					if (named) i += 2;
					const e = expr();
					if (isBad(e)) return e;
					if (named) {
						const params = Object.hasOwn(catalog, t.v) ? catalog[t.v].map(([a]) => a) : [];
						const at = params.indexOf(named);
						if (at < 0) return bad("/block", `${t.v} has no argument called ${named}; its arguments are ${params.join(", ")}`);
						if (at < args.length && args[at].k !== "null") return bad("/block", `${t.v}'s ${named} is given twice`);
						while (args.length < at) args.push({ k: "null" });
						args[at] = e;
					} else args.push(e);
					if (peek() && peek().k === "p" && peek().v === ",") i++;
					else break;
				}
				const e = expect(")");
				return e ?? { k: "call", name: t.v, args };
			}
			return { k: "ref", name: t.v };
		}
		return bad("/block", `unexpected ${JSON.stringify(t.v)} at character ${t.at}`);
	};
	const names = new Map<string, Expr>();
	while (i < toks.length) {
		const t = toks[i];
		if (t.k !== "id") return bad("/block", `each line starts with a name, as in root = Card(...); found ${JSON.stringify(t.v)} at character ${t.at}`);
		i++;
		const e1 = expect("=");
		if (e1) return e1;
		const e = expr();
		if (isBad(e)) return e;
		if (names.has(t.v)) return bad(`/block/${t.v}`, `${t.v} is defined twice`);
		names.set(t.v, e);
	}
	if (!names.has("root")) return bad("/block", "no root: the first line is root = Card(title, [children])");
	return names;
}

/** An expression with its names put in, as a plain value: a component becomes `{c, ...args}` by its catalog's argument names. */
function resolve(e: Expr, names: Map<string, Expr>, path: string, seen: Set<string>, catalog: SourceCatalog): unknown {
	switch (e.k) {
		case "str":
			return e.v;
		case "num":
			return e.v;
		case "null":
			return undefined;
		case "list": {
			const out: unknown[] = [];
			for (let j = 0; j < e.items.length; j++) {
				const v = resolve(e.items[j], names, `${path}/${j}`, seen, catalog);
				if (isBad(v)) return v;
				out.push(v);
			}
			return out;
		}
		case "ref": {
			if (seen.has(e.name)) return bad(path, `${e.name} refers to itself`);
			const target = names.get(e.name);
			if (!target) {
				if (catalog !== CATALOG && (e.name === "true" || e.name === "false")) return e.name === "true";
				if (TONES.includes(e.name) || STATES.includes(e.name)) return e.name;
				return bad(path, `${e.name} is used but never defined`);
			}
			return resolve(target, names, `/block/${e.name}`, new Set([...seen, e.name]), catalog);
		}
		case "call": {
			const spec = Object.hasOwn(catalog, e.name) ? catalog[e.name] : undefined;
			if (!spec) return bad(path, `${e.name} is not a component here; use one of ${Object.keys(catalog).join(", ")}`);
			if (e.args.length > spec.length) return bad(path, `${e.name} takes at most ${spec.length} arguments, ${spec.map(([a]) => a).join(", ")}, and was given ${e.args.length}`);
			const out: Record<string, unknown> = { c: e.name };
			for (let j = 0; j < e.args.length; j++) {
				const v = resolve(e.args[j], names, `${path}/${spec[j][0]}`, seen, catalog);
				if (isBad(v)) return v;
				if (v !== undefined) out[spec[j][0]] = v;
			}
			return out;
		}
	}
}

// ---- the checker, for a tree from the parser or one read back from a message ----

const URL_LIKE = /\b(?:https?:\/\/|www\.)|[a-z0-9-]+\.(?:com|net|org|io|dev|app|ai)\/\S/i;

/**
 * A string as a block shows it. A plugin's view (`lenient`) is the plugin's own code, often quoting what a persona wrote (a task's title): its
 * text is cleaned rather than refused, hidden characters dropped and the end cut with an ellipsis, and a web address in it stays plain text.
 */
function text(v: unknown, path: string, optional: boolean, max = MAX_STRING, lenient = false): string | undefined | Bad {
	if (v === undefined) return optional ? undefined : bad(path, "is missing");
	if (typeof v === "number" && Number.isFinite(v)) v = String(v);
	if (typeof v !== "string") return bad(path, "must be a string in double quotes");
	if (lenient) {
		const s = v.replace(new RegExp(HIDDEN.source, "gu"), "").replace(/\s+/g, " ").trim();
		if (!s) return optional ? undefined : bad(path, "is empty");
		const chars = [...s];
		return chars.length > max ? chars.slice(0, max - 1).join("").trimEnd() + "…" : s;
	}
	const s = v.replace(/\s+/g, " ").trim();
	if (!s && !optional) return bad(path, "is empty");
	if ([...s].length > max) return bad(path, `is over ${max} characters`);
	if (HIDDEN.test(s)) return bad(path, "has control or invisible characters");
	if (URL_LIKE.test(s)) return bad(path, "holds a web address; a block never links anywhere, so leave it out or say it in words");
	return s || undefined;
}

function oneOf(v: unknown, path: string, allowed: string[], optional: boolean): string | undefined | Bad {
	if (v === undefined) return optional ? undefined : bad(path, `is missing; one of ${allowed.join(", ")}`);
	if (typeof v !== "string" || !allowed.includes(v)) return bad(path, `must be one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`);
	return v;
}

function node(raw: unknown, allowed: string[], path: string, count: { n: number }, cat: Catalog = CATALOG): Node | Bad {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad(path, `must be one of ${allowed.join(", ")}`);
	const r = raw as Record<string, unknown>;
	const c = String(r.c);
	if (!allowed.includes(c)) return bad(path, `${cat[c] ? c : JSON.stringify(c)} cannot go here; use one of ${allowed.join(", ")}`);
	const spec = cat[c];
	const max = cat === CATALOG ? LIST_MAX : PLUGIN_LIST_MAX;
	const lenient = cat !== CATALOG;
	for (const k of Object.keys(r)) if (k !== "c" && !spec.some(([a]) => a === k)) return bad(`${path}/${k}`, `is not an argument of ${c}`);
	const out: Record<string, unknown> = { c };
	for (const [name, t] of spec) {
		const p = `${path}/${name}`;
		const v = r[name];
		let x: unknown;
		if (t === "str" || t === "str?") x = text(v, p, t === "str?", c === "Callout" && name === "text" ? MAX_CALLOUT : MAX_STRING, lenient);
		else if (t === "value") x = text(v, p, false, 40, lenient);
		else if (t === "num") x = typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v) : bad(p, "must be a number");
		else if (t === "tone" || t === "tone?") x = oneOf(v, p, TONES, t === "tone?");
		else if (t === "state?") x = oneOf(v, p, STATES, true);
		else if (t === "href" || t === "href?") x = v === undefined && t === "href?" ? undefined : typeof v === "string" && HREF.test(v) ? v : bad(p, "must be an address in the page, starting with #/");
		else if (t === "id?") x = v === undefined ? undefined : typeof v === "string" && ID.test(v) ? v : bad(p, "must be a persona's id");
		else if (t === "name") x = typeof v === "string" && ACTION.test(v) ? v : bad(p, "must be the name of one of the plugin's actions: a-z, 0-9, - and _");
		else if (t === "args?") x = args(v, p);
		else if (t === "strs") {
			if (!Array.isArray(v) || v.length < 1) x = bad(p, "must be a list of column names, like [\"Name\", \"Size\"]");
			else if (v.length > MAX_COLUMNS) x = bad(p, `has over ${MAX_COLUMNS} columns`);
			else {
				const cols: string[] = [];
				for (let j = 0; j < v.length; j++) { const s = text(v[j], `${p}/${j}`, false, 60, lenient); if (isBad(s)) return s; cols.push(s!); }
				x = cols;
			}
		} else if (t === "rows") {
			const cols = (out.columns as string[] | undefined)?.length ?? 0;
			if (!Array.isArray(v) || v.length < 1) x = bad(p, "must be a list of rows, each a list of strings, like [[\"a\", \"1\"], [\"b\", \"2\"]]");
			else if (v.length > MAX_ROWS) x = bad(p, `has over ${MAX_ROWS} rows`);
			else {
				const rows: string[][] = [];
				for (let j = 0; j < v.length; j++) {
					const row = v[j];
					if (!Array.isArray(row)) return bad(`${p}/${j}`, "must be a list of strings, one per column");
					if (row.length > cols) return bad(`${p}/${j}`, `has ${row.length} cells for ${cols} columns`);
					const cells: string[] = [];
					for (let k = 0; k < cols; k++) { const s = row[k] === undefined || row[k] === null ? "" : text(row[k], `${p}/${j}/${k}`, true, MAX_STRING, lenient); if (isBad(s)) return s; cells.push(s ?? ""); }
					rows.push(cells);
					count.n++;
				}
				x = rows;
			}
		} else {
			const kinds = t.slice(5).split("|");
			if (!Array.isArray(v) || v.length < 1) x = bad(p, `must be a list of ${kinds.join(" or ")}, in square brackets`);
			else if (v.length > (max[c] ?? 20)) x = bad(p, `has over ${max[c] ?? 20} entries`);
			else {
				const kids: Node[] = [];
				for (let j = 0; j < v.length; j++) { const k = node(v[j], kinds, `${p}/${j}`, count, cat); if (isBad(k)) return k; kids.push(k); }
				x = kids;
			}
		}
		if (isBad(x)) return x;
		if (x !== undefined) out[name] = x;
	}
	if (["Stat", "Callout", "Tag", "Step", "Item", "Bar"].includes(c)) count.n++;
	if (count.n > MAX_ITEMS) return bad(path, `the block has over ${MAX_ITEMS} items; show the ones that matter`);
	return out as Node;
}

/** A Button's arguments: at most 8, each a short string, a number or true/false, under names a-z. */
function args(v: unknown, path: string): Record<string, string | number | boolean> | undefined | Bad {
	if (v === undefined) return undefined;
	if (!v || typeof v !== "object" || Array.isArray(v)) return bad(path, "must be an object of plain values");
	const out: Record<string, string | number | boolean> = {};
	const keys = Object.keys(v);
	if (keys.length > MAX_ARGS) return bad(path, `has over ${MAX_ARGS} arguments`);
	for (const k of keys) {
		const x = (v as Record<string, unknown>)[k];
		if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(k)) return bad(`${path}/${k}`, "is not a plain name");
		if (typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x))) out[k] = x;
		else if (typeof x === "string" && [...x].length <= MAX_STRING && !HIDDEN.test(x)) out[k] = x;
		else return bad(`${path}/${k}`, "must be a short string, a number or true/false");
	}
	return out;
}

/** How many things a block shows: a Stat, Callout, Tag, Step, Item or Bar each, and each row of a Table. */
export function countItems(n: Node): number {
	const count = { n: 0 };
	node(n, [n.c], "", count);
	return count.n;
}

/** A tree read back from a message (or about to be written): the Block, or why not. */
export function checkBlock(raw: unknown): Block | Bad {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("/", "not a block");
	const r = raw as Record<string, unknown>;
	if (r.v !== 1) return bad("/v", "an unknown version");
	const words = r.words === undefined ? undefined : typeof r.words === "string" && [...r.words].length <= MAX_WORDS && !HIDDEN.test(r.words) ? r.words : bad("/words", "not text");
	if (isBad(words)) return words;
	const root = node(r.root, ["Card"], "/root", { n: 0 });
	if (isBad(root)) return root;
	return { v: 1, ...(words ? { words } : {}), root: root as Card };
}

/** A Button's arguments as the page sends them back with a press: checked as the view's were. */
export const checkActionArgs = (v: unknown): Record<string, string | number | boolean> | Bad => args(v, "/args") ?? {};

/** A plugin's view as its service answered it (API 9): null for nothing to show, else a Card checked against the plugin catalog. Pure. */
export function checkPluginView(raw: unknown): PluginView | Bad {
	if (raw === null || raw === undefined) return null;
	return node(raw, ["Card"], "/view", { n: 0 }, PLUGIN_CATALOG) as Card | Bad;
}

export const parseBlock = (raw: unknown): Block | undefined => {
	const b = checkBlock(raw);
	return isBad(b) ? undefined : b;
};

type Input = { kind: "choice" | "form"; args: Record<string, unknown> };

/** A format can extend the source language only. Validate the remaining tree against the original catalog. */
export function readDisplay(source: unknown, words: unknown, format?: DisplayFormat): { block: Block; action?: undefined } | { block?: Block; action: Input } | Bad {
	if (typeof source !== "string" || !source.trim()) return bad("/block", "is empty; write the block in OpenUI Lang, starting with root = Card(...)");
	let src = source.trim();
	// A model that wraps the block in a fenced code block, as the prompt of a chat would ask: the fence is not part of it.
	src = src.replace(/^```[\w-]*\n?/, "").replace(/\n?```$/, "");
	if (src.length > MAX_SOURCE) return bad("/block", `is over ${MAX_SOURCE} characters; show less`);
	if (HIDDEN.test(src)) return bad("/block", "has control or invisible characters");
	const catalog = format ? { ...format.components, ...CATALOG } : CATALOG;
	const names = parseSource(src, catalog);
	if (isBad(names)) return names;
	const tree = resolve(names.get("root")!, names, "/block/root", new Set(["root"]), catalog);
	if (isBad(tree)) return tree;
	const w = words === undefined || words === null || words === "" ? undefined : typeof words === "string" ? words.trim() : null;
	if (w === null) return bad("/text", "must be text");
	if (w !== undefined && [...w].length > MAX_WORDS) return bad("/text", `is over ${MAX_WORDS} characters; the block shows the detail`);
	if (w !== undefined && HIDDEN.test(w)) return bad("/text", "has control or invisible characters");
	const parts = format ? format.split(tree) : { root: tree };
	if (isBad(parts)) return parts;
	const { root, input: action } = parts;
	if (action && root === undefined) return w ? bad("/text", "put the text in the question or in a Card above it") : { action };
	const block = checkBlock({ v: 1, ...(w ? { words: w } : {}), root });
	if (isBad(block)) return block.path.startsWith("/root") ? bad("/block" + block.path, block.message) : block;
	if (!action && countItems(block.root) < 2) return bad("/block", "a block needs at least two items (Stats, Steps, Items, Bars, Table rows, Callouts). One number or one fact is a sentence: say it in words instead");
	return action ? { block, action } : { block };
}

/** Display-only readers must never silently discard a control. */
export function readBlock(source: unknown, words: unknown): Block | Bad {
	const result = readDisplay(source, words);
	if (isBad(result)) return result;
	return result.action ? bad("/block", "a display block cannot contain a question or form") : result.block;
}

// ---- the plain text every other reader gets ----

const toneMark = (t?: Tone) => (t === "bad" ? " (!)" : t === "warn" ? " (warn)" : "");
const cell = (s: string) => s.replace(/\|/g, "/");

function plain(n: Node, out: string[]): void {
	switch (n.c) {
		case "Card":
			out.push(`**${n.title}**`, "");
			for (const k of n.children) { plain(k, out); out.push(""); }
			return;
		case "Row":
			for (const k of n.children) plain(k, out);
			return;
		case "Stat":
			out.push(`- ${n.label}: ${n.value}${n.change ? ` (${n.change})` : ""}${toneMark(n.tone)}`);
			return;
		case "Tag":
			out.push(`- [${n.text}]${toneMark(n.tone)}`);
			return;
		case "Callout":
			out.push(`> **${n.title}**${n.text ? ` ${n.text}` : ""}`);
			return;
		case "Steps":
			n.items.forEach((s, i) => out.push(`${i + 1}. ${s.title}${s.detail ? `: ${s.detail}` : ""}${s.state ? ` (${s.state})` : ""}`));
			return;
		case "EntityList":
			for (const it of n.items) out.push(`- ${it.title}${it.meta ? ` · ${it.meta}` : ""}`);
			return;
		case "Table":
			out.push(`| ${n.columns.map(cell).join(" | ")} |`, `|${n.columns.map(() => "---").join("|")}|`);
			for (const r of n.rows) out.push(`| ${r.map(cell).join(" | ")} |`);
			return;
		case "BarChart":
			out.push(`${n.title}:`);
			for (const b of n.bars) out.push(`- ${b.label}: ${b.value}${n.unit ? ` ${n.unit}` : ""}`);
			return;
		default:
			return;
	}
}

/** The block as Markdown, after the persona's words: the message's body, for Activity, recall, voice and a build that does not draw blocks. */
export function blockText(b: Block): string {
	const out: string[] = [];
	plain(b.root, out);
	const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return b.words ? `${b.words}\n\n${text}` : text;
}

/** Display-only example from docs/blocks.md. */
export const EXAMPLE = `root = Card("Backups this week", [stats, warn])
stats = Row([Stat("Succeeded", "19"), Stat("Failed", "2", "+2", "bad")])
warn = Callout("warn", "The laptop missed Tuesday", "Its disk was full; it ran again on Wednesday.")`;
