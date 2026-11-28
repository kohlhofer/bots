// Edits to bots.yaml as string splices that keep every byte they do not change, comments and blank lines included. Never a re-serialising of the
// file: that reflows quoting and moves comments. An edit replaces one scalar, adds or removes one line, adds or removes one item of `plugins:` or `plugins_off:`, or
// appends a block, and each step is checked by reading the result back (YAML.parse) and comparing it with what the edit meant. A shape this cannot
// change without touching other lines (an anchor, a flow map, a multi-line flow list, a duplicate key, a block scalar) is refused: change it by hand.
// Nothing here reads or writes a file: src/settings-write.ts stages the text it returns, and src/config-apply.ts writes it.
import { isMap, isScalar, isSeq, parseDocument, parse, visit, type Document, type Pair, type YAMLMap, type YAMLSeq } from "yaml";
import { isDeepStrictEqual } from "node:util";

/** The sentence for a shape this page cannot change. */
export class EditRefused extends Error {
	constructor(key: string, why = "") {
		super(`bots.yaml writes ${key} in a way this page cannot change without touching other lines${why ? ` (${why})` : ""}. Change it by hand.`);
	}
}

export type Op =
	| { kind: "set"; path: string[]; value: string | number | boolean }
	| { kind: "remove"; path: string[] }
	/** `list` is the key the folder goes in: `plugins` (installed), or `plugins_off` (installed and off). Absent: `plugins`. */
	| { kind: "plugin-add"; spec: string; list?: FolderList }
	/** `abs` is the folder as the config resolves it; an item matches when it resolves to the same one. */
	| { kind: "plugin-remove"; abs: string; resolve(spec: string): string; list?: FolderList };

export type FolderList = "plugins" | "plugins_off";

export type Edited = {
	text: string;
	/** Comments on lines the edit removed: the owner confirms those. */
	lost: string[];
	/** The ops that changed the text: an op to the value a key already has changes nothing and is not one of these. */
	changed: Op[];
};

type Splice = { from: number; to: number; insert: string };

const eolOf = (t: string) => (t.includes("\r\n") ? "\r\n" : "\n");
const lineStart = (t: string, pos: number) => t.lastIndexOf("\n", pos - 1) + 1;
function lineEnd(t: string, pos: number): number {
	const i = t.indexOf("\n", pos);
	let end = i < 0 ? t.length : i;
	if (end > 0 && t[end - 1] === "\r") end -= 1;
	return end;
}
/** Where the line after the one holding `pos` begins, or the end of the text. */
const nextLine = (t: string, pos: number) => {
	const i = t.indexOf("\n", pos);
	return i < 0 ? t.length : i + 1;
};

/** The `#` comments in a piece of text, ignoring a # inside quotes. */
export function commentsIn(span: string): string[] {
	return span
		.split(/\r?\n/)
		.flatMap((l) => {
			const bare = l.replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, (q) => " ".repeat(q.length));
			const m = /(^|\s)#/.exec(bare);
			return m ? [l.slice(m.index + m[1].length).trimEnd()] : [];
		});
}

const render = (v: string | number | boolean): string => (typeof v === "string" ? JSON.stringify(v) : String(v));
const apply = (t: string, splices: Splice[]): string => [...splices].sort((a, b) => b.from - a.from).reduce((acc, s) => acc.slice(0, s.from) + s.insert + acc.slice(s.to), t);
const label = (path: string[]) => path.join(".");

/** The document, or a refusal: the file must parse with no error, be a mapping (or empty), and use no anchor, alias or tag. */
function load(raw: string, key: string): Document.Parsed {
	const doc = parseDocument(raw, { prettyErrors: false });
	if (doc.errors.length) throw new EditRefused(key, doc.errors[0].message.split("\n")[0]);
	if (doc.contents !== null && !isMap(doc.contents)) throw new EditRefused(key, "the file is not a mapping");
	if (isMap(doc.contents) && doc.contents.flow) throw new EditRefused(key, "the whole file is a flow map");
	let bad = "";
	visit(doc, {
		Alias() {
			bad = "an alias";
			return visit.BREAK;
		},
		Node(_, n) {
			if ((n as { anchor?: string }).anchor) bad = "an anchor";
			else if ((n as { tag?: string }).tag) bad = "a tag";
			return bad ? visit.BREAK : undefined;
		},
	});
	if (bad) throw new EditRefused(key, bad);
	return doc;
}

type Found = { map: YAMLMap; pair?: Pair };

/** The map at `path` minus its last key, and the pair for that key if it is there; refuses a flow map on the way. A missing parent is `undefined`. */
function find(doc: Document.Parsed, path: string[]): Found | undefined {
	if (doc.contents === null) return undefined;
	let node: unknown = doc.contents;
	for (let i = 0; i < path.length - 1; i++) {
		// A list's item by its index: `models.0.id`. A flow list, or an index past its end, is not one this edits.
		if (isSeq(node) && /^(0|[1-9]\d{0,3})$/.test(path[i])) {
			if (node.flow) throw new EditRefused(label(path), "a flow list");
			node = node.items[Number(path[i])];
			if (node === undefined) return undefined;
			continue;
		}
		if (!isMap(node)) throw new EditRefused(label(path));
		const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === path[i]);
		if (!pair) return undefined;
		node = pair.value;
		if (node === null || (isScalar(node) && node.value === null)) return undefined;
	}
	if (!isMap(node)) throw new EditRefused(label(path));
	if (node.flow) throw new EditRefused(label(path), "a flow map");
	return { map: node, pair: node.items.find((p) => isScalar(p.key) && String(p.key.value) === path[path.length - 1]) };
}

const keyRange = (p: Pair): [number, number] => {
	const r = (p.key as { range?: [number, number, number] }).range;
	if (!r) throw new EditRefused(String((p.key as { value?: unknown }).value));
	return [r[0], r[1]];
};
/** Where a node's last character is: the last scalar in it, since a map's own range can run on to the newline after it. */
function endOf(n: unknown): number | undefined {
	if (isMap(n) || isSeq(n)) {
		const last = n.items[n.items.length - 1];
		return last === undefined ? undefined : isMap(n) ? endOf((last as Pair).value) ?? keyRange(last as Pair)[1] : endOf(last);
	}
	return (n as { range?: [number, number, number] } | null)?.range?.[1];
}
const valueRange = (p: Pair): [number, number] | undefined => {
	const r = (p.value as { range?: [number, number, number] } | null)?.range;
	return r ? [r[0], r[1]] : undefined;
};

/** A key's indentation: the whitespace before it on its line, which must be all that is there. With `item`, the first key of a list item (`  - name: x`) counts too, as the spaces under its dash. */
function indentOf(t: string, p: Pair, key: string, item = false): string {
	const [k0] = keyRange(p);
	const ls = lineStart(t, k0);
	const before = t.slice(ls, k0);
	if (item && /^[ ]*- +$/.test(before)) return " ".repeat(before.length);
	if (!/^[ ]*$/.test(before)) throw new EditRefused(key, "the key does not start its line");
	return before;
}

function planSet(raw: string, doc: Document.Parsed, path: string[], value: string | number | boolean): Splice[] {
	const key = label(path);
	const rendered = render(value);
	const eol = eolOf(raw);
	const f = find(doc, path);
	const last = path[path.length - 1];
	// A list item is changed in place, never made: an entry of `models:` is added by hand.
	if (!f && path.some((k) => /^\d+$/.test(k))) throw new EditRefused(key, "there is no such list item");
	if (f?.pair) {
		const v = f.pair.value;
		const r = valueRange(f.pair);
		const isNull = v === null || (isScalar(v) && v.value === null && (!r || r[0] === r[1]));
		if (isNull) {
			// `key:` with nothing after it: the value goes after the colon.
			const [, k1] = keyRange(f.pair);
			const colon = raw.indexOf(":", k1);
			if (colon < 0 || colon > lineEnd(raw, k1)) throw new EditRefused(key);
			return [{ from: colon + 1, to: colon + 1, insert: ` ${rendered}` }];
		}
		if (!isScalar(v) || !r || (v.type !== "PLAIN" && v.type !== "QUOTE_DOUBLE" && v.type !== "QUOTE_SINGLE")) throw new EditRefused(key, "it is not a one-line value");
		if (raw.slice(r[0], r[1]).includes("\n")) throw new EditRefused(key, "the value runs over several lines");
		return [{ from: r[0], to: r[1], insert: rendered }];
	}
	if (f && path.length > 1) {
		// Missing key under an existing block map: a new line after its last pair, at the same indent.
		const lastPair = f.map.items[f.map.items.length - 1];
		if (!lastPair) throw new EditRefused(key);
		const indent = indentOf(raw, f.map.items[0], key, true);
		const end = endOf(lastPair.value) ?? keyRange(lastPair)[1];
		const at = lineEnd(raw, end);
		return [{ from: at, to: at, insert: `${eol}${indent}${last}: ${rendered}` }];
	}
	// The parent is missing, or is `key:` with nothing under it.
	const top = path[0];
	const root = doc.contents;
	const topPair = isMap(root) ? root.items.find((p) => isScalar(p.key) && String(p.key.value) === top) : undefined;
	const child = path.slice(1).reduceRight<string | null>((acc, k, i) => `${"  ".repeat(i + 1)}${k}:${acc === null ? ` ${rendered}` : `${eol}${acc}`}`, null);
	if (topPair) {
		if (path.length < 2) throw new EditRefused(key);
		// `owner:` with a null value: its child line goes under it.
		const [, k1] = keyRange(topPair);
		const at = lineEnd(raw, endOf(topPair.value) ?? k1);
		return [{ from: at, to: at, insert: `${eol}${child}` }];
	}
	const lead = raw.length === 0 || raw.endsWith("\n") ? "" : eol;
	const block = path.length === 1 ? `${top}: ${rendered}` : `${top}:${eol}${child}`;
	return [{ from: raw.length, to: raw.length, insert: `${lead}${block}${eol}` }];
}

function planRemove(raw: string, doc: Document.Parsed, path: string[]): { splices: Splice[]; lost: string[] } {
	const key = label(path);
	const f = find(doc, path);
	if (!f?.pair) return { splices: [], lost: [] };
	const indent = indentOf(raw, f.pair, key);
	const v = f.pair.value;
	if (v !== null && !(isScalar(v) && v.type !== "BLOCK_FOLDED" && v.type !== "BLOCK_LITERAL")) throw new EditRefused(key, "it is not a one-line value");
	const [k0, k1] = keyRange(f.pair);
	const r = valueRange(f.pair);
	if (r && raw.slice(r[0], r[1]).includes("\n")) throw new EditRefused(key, "the value runs over several lines");
	let from = lineStart(raw, k0);
	const to = nextLine(raw, endOf(f.pair.value) ?? k1);
	// Only the pair's own line goes, so the text after the value on that line is its comment.
	if (raw.slice(lineStart(raw, k0), k0) !== indent) throw new EditRefused(key);
	// The only child of `owner:` going leaves `owner:` with nothing under it: that line goes too, unless it says something of its own.
	if (path.length === 2 && f.map.items.length === 1) {
		const parent = find(doc, path.slice(0, 1))?.pair;
		if (parent) {
			const [p0, p1] = keyRange(parent);
			const pLine = raw.slice(lineStart(raw, p0), lineEnd(raw, p1));
			if (/^[^\s#][^#]*:$/.test(pLine.trimEnd()) && lineEnd(raw, p1) + (eolOf(raw).length) === from) from = lineStart(raw, p0);
		}
	}
	return { splices: [{ from, to, insert: "" }], lost: commentsIn(raw.slice(from, to)) };
}

const seqOf = (doc: Document.Parsed, key: FolderList): { pair?: Pair; seq?: YAMLSeq } => {
	const root = doc.contents;
	const pair = isMap(root) ? root.items.find((p) => isScalar(p.key) && String(p.key.value) === key) : undefined;
	return { pair, seq: pair && isSeq(pair.value) ? pair.value : undefined };
};

function itemText(it: unknown): string | undefined {
	return isScalar(it) && typeof it.value === "string" ? it.value : undefined;
}

function planPluginAdd(raw: string, doc: Document.Parsed, spec: string, key: FolderList): Splice[] {
	const eol = eolOf(raw);
	const { pair, seq } = seqOf(doc, key);
	if (!pair) {
		const lead = raw.length === 0 || raw.endsWith("\n") ? "" : eol;
		return [{ from: raw.length, to: raw.length, insert: `${lead}${key}:${eol}  - ${JSON.stringify(spec)}${eol}` }];
	}
	if (!seq) {
		if (pair.value !== null && !(isScalar(pair.value) && pair.value.value === null)) throw new EditRefused(key, "it is not a list");
		const [, k1] = keyRange(pair);
		const at = lineEnd(raw, k1);
		return [{ from: at, to: at, insert: `${eol}  - ${JSON.stringify(spec)}` }];
	}
	const r = (seq as unknown as { range: [number, number, number] }).range;
	if (seq.flow) {
		const items = seq.items.map(itemText);
		if (items.some((i) => i === undefined) || raw.slice(r[0], r[1]).includes("\n") || commentsIn(raw.slice(r[0], r[1])).length) throw new EditRefused(key, "a list that runs over several lines or holds a comment");
		return [{ from: r[0], to: r[1], insert: `[${[...(items as string[]), spec].map((s) => JSON.stringify(s)).join(", ")}]` }];
	}
	const lastItem = seq.items[seq.items.length - 1] as unknown as { range: [number, number, number] };
	const ls = lineStart(raw, lastItem.range[0]);
	const prefix = raw.slice(ls, lastItem.range[0]);
	if (!/^[ ]*- +$/.test(prefix)) throw new EditRefused(key, "an item does not start its line");
	const at = lineEnd(raw, lastItem.range[1]);
	return [{ from: at, to: at, insert: `${eol}${prefix}${JSON.stringify(spec)}` }];
}

function planPluginRemove(raw: string, doc: Document.Parsed, op: Extract<Op, { kind: "plugin-remove" }>): { splices: Splice[]; lost: string[] } {
	const key = op.list ?? "plugins";
	const { pair, seq } = seqOf(doc, key);
	if (!pair || !seq) return { splices: [], lost: [] };
	const hit = seq.items.findIndex((it) => {
		const t = itemText(it);
		return t !== undefined && op.resolve(t.trim()) === op.abs;
	});
	if (hit < 0) return { splices: [], lost: [] };
	const eol = eolOf(raw);
	const r = (seq as unknown as { range: [number, number, number] }).range;
	if (seq.flow) {
		const items = seq.items.map(itemText);
		if (items.some((i) => i === undefined) || raw.slice(r[0], r[1]).includes("\n") || commentsIn(raw.slice(r[0], r[1])).length) throw new EditRefused(key, "a list that runs over several lines or holds a comment");
		const left = (items as string[]).filter((_, i) => i !== hit);
		return { splices: [{ from: r[0], to: r[1], insert: `[${left.map((s) => JSON.stringify(s)).join(", ")}]` }], lost: [] };
	}
	const rangeOf = (i: number) => (seq.items[i] as unknown as { range: [number, number, number] }).range;
	const prefixOk = (i: number) => /^[ ]*- +$/.test(raw.slice(lineStart(raw, rangeOf(i)[0]), rangeOf(i)[0]));
	if (!seq.items.every((_, i) => prefixOk(i))) throw new EditRefused(key, "an item does not start its line");
	if (seq.items.length === 1) {
		const [k0, k1] = keyRange(pair);
		const from = lineStart(raw, k0);
		const to = nextLine(raw, rangeOf(0)[1]);
		// The last one off: the key goes, so turning a plugin back on leaves bots.yaml as it was before it was turned off.
		if (key === "plugins_off") return { splices: [{ from, to, insert: "" }], lost: commentsIn(raw.slice(from, to)) };
		// The last one listed: `plugins: []`, never a null key, which a start refuses while a persona names a plugin's tool.
		return { splices: [{ from, to, insert: `${raw.slice(from, k0)}${raw.slice(k0, k1)}: []${eol}` }], lost: commentsIn(raw.slice(from, to)) };
	}
	const from = lineStart(raw, rangeOf(hit)[0]);
	const to = nextLine(raw, rangeOf(hit)[1]);
	return { splices: [{ from, to, insert: "" }], lost: commentsIn(raw.slice(from, to)) };
}

/** The value the file should read as after `op`, for the check that the splice meant what it said. */
function expected(before: unknown, op: Op): unknown {
	const root: Record<string, unknown> = before && typeof before === "object" && !Array.isArray(before) ? structuredClone(before as Record<string, unknown>) : {};
	if (op.kind === "set") {
		let node = root;
		for (const k of op.path.slice(0, -1)) {
			if (node[k] === null || node[k] === undefined) node[k] = {};
			node = node[k] as Record<string, unknown>;
		}
		node[op.path[op.path.length - 1]] = op.value;
	} else if (op.kind === "remove") {
		let node: Record<string, unknown> | undefined = root;
		for (const k of op.path.slice(0, -1)) node = node?.[k] as Record<string, unknown> | undefined;
		if (node && typeof node === "object") {
			const k = op.path[op.path.length - 1];
			// A key with nothing after it reads as null: removing the last child of `owner:` leaves it null, which is how the file reads.
			delete node[k];
		}
	} else if (op.kind === "plugin-add") {
		const key = op.list ?? "plugins";
		const list = root[key];
		root[key] = [...(Array.isArray(list) ? list : []), op.spec];
	} else {
		const key = op.list ?? "plugins";
		const list = Array.isArray(root[key]) ? (root[key] as unknown[]) : [];
		const left = list.filter((s) => !(typeof s === "string" && op.resolve(s.trim()) === op.abs));
		if (key === "plugins_off" && !left.length) delete root[key];
		else root[key] = left;
	}
	return root;
}

/** Two values mean the same to the config: a key with nothing, or a mapping with nothing in it, reads as no key, as `owner:` with nothing under it does. */
const sameMeaning = (a: unknown, b: unknown): boolean => {
	const norm = (v: unknown): unknown => {
		if (v && typeof v === "object" && !Array.isArray(v)) {
			const entries = Object.entries(v).map(([k, x]) => [k, norm(x)] as const).filter(([, x]) => x !== null && x !== undefined);
			return entries.length ? Object.fromEntries(entries) : null;
		}
		return v;
	};
	return isDeepStrictEqual(norm(a), norm(b));
};

/**
 * Applies one op to the text. Throws EditRefused for a shape it cannot change in place, or when the result does not read back as the edit meant.
 * An op that changes nothing (a key already that value, a plugin not listed) gives the text unchanged.
 */
export function editOnce(raw: string, op: Op): Edited {
	const key = op.kind === "set" || op.kind === "remove" ? label(op.path) : (op.list ?? "plugins");
	const doc = load(raw, key);
	let splices: Splice[];
	let lost: string[] = [];
	if (op.kind === "set") splices = planSet(raw, doc, op.path, op.value);
	else if (op.kind === "remove") ({ splices, lost } = planRemove(raw, doc, op.path));
	else if (op.kind === "plugin-add") splices = planPluginAdd(raw, doc, op.spec, op.list ?? "plugins");
	else ({ splices, lost } = planPluginRemove(raw, doc, op));
	const text = apply(raw, splices);
	if (text === raw) return { text, lost: [], changed: [] };
	let after: unknown;
	try {
		after = parse(text);
	} catch (err) {
		throw new EditRefused(key, `the result would not read: ${(err as Error).message.split("\n")[0]}`);
	}
	if (!sameMeaning(after, expected(parse(raw), op))) throw new EditRefused(key, "the result would not read as intended");
	return { text, lost, changed: [op] };
}

/** Several ops in order, each checked against the text the one before left. */
export function edit(raw: string, ops: readonly Op[]): Edited {
	let text = raw;
	const lost: string[] = [];
	const changed: Op[] = [];
	for (const op of ops) {
		const r = editOnce(text, op);
		text = r.text;
		lost.push(...r.lost);
		changed.push(...r.changed);
	}
	return { text, lost, changed };
}

