// Changing `bots.tools` (and `bots.mcp`, the same kind of flow list, and `bots.runs_on`, one plain word) in persona.md in place: the one value is replaced and every other byte stays, so the owner's comments, quoting and
// order survive. The splice is a plain string splice over the YAML parser's node ranges, then checked four ways before anything is written:
// the bytes outside the span are identical, the span held only a tool list, the loader reads the result, and the parsed frontmatter is the
// original with only `bots.tools` swapped. Anything that does not hold is refused, and nothing is written.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { split, type House } from "./house.ts";
import type { Persona, RunsOn } from "./persona.ts";
import { markPersonaWrite } from "./persona-edits.ts";
import { sha256, yamlNodes } from "./proposal.ts";
import { comments, readPersonaFile, writeDurable } from "./script-card.ts";

/** Why a change was refused, in words for the owner; `reason` is a short tag for logs and tests. */
export class EditRefused extends Error {
	readonly reason: string;
	/** For "load": what the loader said, without the sentence around it. */
	readonly detail?: string;
	constructor(reason: string, sentence: string, detail?: string) {
		super(sentence);
		this.name = "EditRefused";
		this.reason = reason;
		this.detail = detail;
	}
}

const FORM = "Its setup is written in a way this page cannot change without touching other lines. Ask Admin to make the change.";
const TOOL = /^[a-z][a-z0-9_]*$/;
/** A block list of plain items as its span runs: from right after `key:` to the end of its last item's line, with no comment anywhere. */
const blockOf = (item: string) => `[ \\t]*\\r?\\n(?:[ \\t]+-[ \\t]+${item}[ \\t]*\\r?\\n)+`;
/** What the span being replaced may hold: a flow list of plain tool names on any number of lines, or nothing, or a bare null. */
const OLD_SPAN = /^(?:\[\s*(?:[A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*\s*,?\s*)?\]|~|null|Null|NULL)?$/;
/** A `bots.mcp` entry this page writes back as a plain scalar: a server name, then optionally `/` and a tool or a glob. */
const MCP_ENTRY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.*-]+)?$/;
const MCP_ITEM = "[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_.*-]+)?";
/** What the span of `bots.mcp` may hold: a flow list of plain entries, a block list of them, or nothing, or a bare null. */
const OLD_MCP_SPAN = new RegExp(`^(?:\\[\\s*(?:${MCP_ITEM}(?:\\s*,\\s*${MCP_ITEM})*\\s*,?\\s*)?\\]|${blockOf(MCP_ITEM)}|~|null|Null|NULL)?$`);

/** One splice: the characters `start` to `end` of the whole file are replaced by `insert`. Offsets are UTF-16 indices, as a JS string has them. */
export type Splice = { start: number; end: number; insert: string };

type Node = YAML.Node & { range?: [number, number, number] | null; flow?: boolean };
const isNullScalar = (n: unknown): boolean => YAML.isScalar(n) && n.value === null;

/** `[a, b]`, in the order given. */
const flow = (tools: readonly string[]) => `[${tools.join(", ")}]`;

/** Where and what to write so that `bots.tools` is `tools`, from the parsed document. Throws EditRefused for a shape it will not touch. */
export function planSplice(raw: string, tools: readonly string[]): Splice {
	for (const t of tools) if (!TOOL.test(t)) throw new EditRefused("tool-name", FORM);
	return planListSplice(raw, "tools", tools);
}

/** Where and what to write so that `bots.mcp` is `entries` (server names, `server/tool` and globs, each a plain scalar). */
export function planMcpSplice(raw: string, entries: readonly string[]): Splice {
	for (const e of entries) if (!MCP_ENTRY.test(e)) throw new EditRefused("mcp-entry", FORM);
	return planListSplice(raw, "mcp", entries);
}

/** The splice that makes `bots.<key>` the flow list `tools`: the one value replaced, or a line added under `bots:`, or `bots:` added. */
function planListSplice(raw: string, key: "tools" | "mcp", tools: readonly string[]): Splice {
	const refuse = (reason: string, sentence = FORM) => new EditRefused(reason, sentence);
	const { yaml } = split(raw);
	const prefix = raw.startsWith("---\r\n") ? 5 : 4;
	const eol = raw.startsWith("---\r\n") ? "\r\n" : "\n";
	const doc = YAML.parseDocument(yaml);
	if (doc.errors.length) throw refuse("parse", "Its setup could not be read cleanly, so this page does not change it. Ask Admin to make the change.");
	if (doc.contents !== null && !YAML.isMap(doc.contents)) throw refuse("not-a-map");
	const top = doc.contents as YAML.YAMLMap | null;
	const botsPair = top?.items.find((p) => YAML.isScalar(p.key) && p.key.value === "bots");
	if (!botsPair) {
		// No bots: at the end of the frontmatter, after whatever comments it ends with.
		if (yaml !== "" && !yaml.endsWith("\n")) throw refuse("no-final-newline");
		return { start: prefix + yaml.length, end: prefix + yaml.length, insert: `bots:${eol}  ${key}: ${flow(tools)}${eol}` };
	}
	const bots = botsPair.value as Node | null;
	const keyAt = (botsPair.key as Node).range![0];
	const lineStart = raw.lastIndexOf("\n", prefix + keyAt - 1) + 1;
	// The column of a key is its indent; the whole file's offsets are the YAML's plus the `---` line.
	const column = (n: Node) => prefix + n.range![0] - (raw.lastIndexOf("\n", prefix + n.range![0] - 1) + 1);
	const afterBotsLine = () => {
		const nl = raw.indexOf("\n", prefix + (botsPair.key as Node).range![1]);
		if (nl < 0) throw refuse("no-final-newline");
		return nl + 1;
	};
	if (bots === null || (isNullScalar(bots) && (bots as Node).range![0] === (bots as Node).range![1])) {
		// A bare `bots:`: the new line goes under it, indented two past the key.
		const indent = " ".repeat(prefix + keyAt - lineStart + 2);
		const at = afterBotsLine();
		return { start: at, end: at, insert: `${indent}${key}: ${flow(tools)}${eol}` };
	}
	if (!YAML.isMap(bots) || bots.flow) throw refuse("bots-form");
	const toolsPair = bots.items.find((p) => YAML.isScalar(p.key) && p.key.value === key);
	if (!toolsPair) {
		// Right under `bots:`, never above the first key, whose own comment may sit over it.
		const indent = " ".repeat(column(bots.items[0].key as Node));
		const at = afterBotsLine();
		return { start: at, end: at, insert: `${indent}${key}: ${flow(tools)}${eol}` };
	}
	const value = toolsPair.value as Node | null;
	if (value === null) throw refuse(`${key}-form`);
	const [a, b] = value.range!;
	if (YAML.isSeq(value)) {
		if (value.flow) return { start: prefix + a, end: prefix + b, insert: flow(tools) };
		if (key !== "mcp") throw refuse(`${key}-block`);
		// A block list of bots.mcp (as Admin writes it) becomes a flow list on the key's own line: from right after the colon to the end of its last item's line. The
		// verification refuses any span but plain items (a comment among them would be lost) and checks every other byte.
		const colon = raw.indexOf(":", prefix + (toolsPair.key as Node).range![1]);
		if (colon < 0 || colon >= prefix + a || !raw.slice(prefix + a, prefix + b).endsWith("\n")) throw refuse(`${key}-block`);
		return { start: colon + 1, end: prefix + b, insert: ` ${flow(tools)}${eol}` };
	}
	if (!isNullScalar(value)) throw refuse(`${key}-form`);
	if (a !== b) return { start: prefix + a, end: prefix + b, insert: flow(tools) };
	// `tools:` with nothing after it has a zero-width value, which can sit past a comment: the list goes right after the colon, with its space.
	const colon = raw.indexOf(":", prefix + (toolsPair.key as Node).range![1]);
	if (colon < 0 || colon >= prefix + a) throw refuse(`${key}-form`);
	return { start: colon + 1, end: colon + 1, insert: ` ${flow(tools)}` };
}

const bytesOf = (s: string) => Buffer.from(s, "utf8");
/** The byte offset of a UTF-16 index. */
const byteAt = (s: string, i: number) => Buffer.byteLength(s.slice(0, i), "utf8");

/** What a splice makes of `raw`, by the characters. */
const apply = (raw: string, s: Splice) => raw.slice(0, s.start) + s.insert + raw.slice(s.end);

/**
 * persona.md with `bots.tools` set to `tools`, and the loaded persona of it. `load` is the loader's `loadPersona` with the house's checks.
 * Throws EditRefused when the file's shape, the splice or what it parses to is not exactly the one change; `splice` is for tests that feed
 * the verification a wrong splice.
 */
export function withTools(
	raw: string,
	tools: readonly string[],
	load: (text: string) => Persona,
	opts: { splice?: (raw: string, tools: readonly string[]) => { splice: Splice; text: string } } = {},
): { text: string; persona: Persona; splice: Splice } {
	const refuse = (reason: string, sentence = FORM, detail?: string) => new EditRefused(reason, sentence, detail);
	let yaml: string;
	try {
		yaml = split(raw).yaml;
	} catch {
		throw refuse("split");
	}
	const anchors = yamlNodes(yaml);
	if (anchors) throw refuse("anchors", "Its setup uses a YAML anchor, alias, tag or merge key, which this page does not change. Ask Admin to make the change.");
	const planned = opts.splice ? opts.splice(raw, tools) : (() => {
		const s = planSplice(raw, tools);
		return { splice: s, text: apply(raw, s) };
	})();
	// Only a tool list, or nothing, may be taken out; everything else is a form this page does not know.
	return verified(raw, planned, load, { oldSpan: OLD_SPAN, differs: "tools-differ", holds: (p) => isDeepStrictEqual([...p.tools], [...tools]), set: (bots) => void (bots.tools = [...tools]) });
}

/**
 * persona.md with `bots.mcp` set to `entries`, and the loaded persona of it: the Apps page giving an MCP app to a persona or taking it away.
 * The same checks as withTools: one value changed, every other byte, comment and key the same, and the loader reads it.
 */
export function withMcp(raw: string, entries: readonly string[], load: (text: string) => Persona): { text: string; persona: Persona; splice: Splice } {
	const refuse = (reason: string, sentence = FORM, detail?: string) => new EditRefused(reason, sentence, detail);
	let yaml: string;
	try {
		yaml = split(raw).yaml;
	} catch {
		throw refuse("split");
	}
	if (yamlNodes(yaml)) throw refuse("anchors", "Its setup uses a YAML anchor, alias, tag or merge key, which this page does not change. Ask Admin to make the change.");
	const s = planMcpSplice(raw, entries);
	return verified(raw, { splice: s, text: apply(raw, s) }, load, { oldSpan: OLD_MCP_SPAN, differs: "mcp-differs", holds: (p) => isDeepStrictEqual([...p.mcp], [...new Set(entries)]), set: (bots) => void (bots.mcp = [...entries]) });
}

/** What a verified change is: the span it may take out, how the loaded persona shows it, and the one key of `bots` it swaps. */
type Change = { oldSpan: RegExp; differs: string; holds(p: Persona): boolean; set(bots: Record<string, unknown>): void };

/**
 * The checks every change of persona.md passes before it is written: the bytes outside the span are identical, the span held only what
 * `oldSpan` allows, the loader reads the result and shows the change, and the parsed frontmatter is the original with only the one key of
 * `bots` swapped, the body the same and the comments the same.
 */
function verified(raw: string, planned: { splice: Splice; text: string }, load: (text: string) => Persona, change: Change): { text: string; persona: Persona; splice: Splice } {
	const refuse = (reason: string, sentence = FORM, detail?: string) => new EditRefused(reason, sentence, detail);
	const { splice, text } = planned;
	const yaml = split(raw).yaml;
	// The bytes outside the span, compared as bytes with the offsets converted: UTF-16 indices are not byte offsets once a character is wide.
	const before = bytesOf(raw);
	const after = bytesOf(text);
	if (splice.start < 0 || splice.end < splice.start || splice.end > raw.length) throw refuse("offsets");
	const bStart = byteAt(raw, splice.start);
	const bEnd = byteAt(raw, splice.end);
	const insertBytes = bytesOf(splice.insert);
	if (!after.subarray(0, bStart).equals(before.subarray(0, bStart))) throw refuse("head-changed");
	if (!after.subarray(bStart + insertBytes.length).equals(before.subarray(bEnd))) throw refuse("tail-changed");
	if (!after.subarray(bStart, bStart + insertBytes.length).equals(insertBytes)) throw refuse("insert-changed");
	if (!change.oldSpan.test(raw.slice(splice.start, splice.end))) throw refuse("span-grammar");
	let persona: Persona;
	try {
		persona = load(text);
	} catch (err) {
		throw refuse("load", `Its setup would not load with this change: ${(err as Error).message}. Ask Admin.`, (err as Error).message);
	}
	if (!change.holds(persona)) throw refuse(change.differs);
	// The whole parsed frontmatter is the old one with only the one key swapped.
	let was: unknown;
	let now: unknown;
	try {
		was = YAML.parse(yaml);
		now = YAML.parse(split(text).yaml);
	} catch {
		throw refuse("parse-back");
	}
	const expected = structuredClone(was ?? {}) as Record<string, unknown>;
	const bots = expected.bots === null || expected.bots === undefined ? {} : (expected.bots as Record<string, unknown>);
	change.set(bots);
	expected.bots = bots;
	if (!isDeepStrictEqual(now, expected)) throw refuse("frontmatter-differs");
	if (split(text).body !== split(raw).body) throw refuse("body-differs");
	// The parser may list one comment under two nodes, so the comments are compared as a set of lines.
	const lines = (d: string) => [...new Set(comments(YAML.parseDocument(split(d).yaml)))].sort();
	if (!isDeepStrictEqual(lines(raw), lines(text))) throw refuse("comments-differ");
	return { text, persona, splice };
}

/** What the span of `bots.runs_on` may hold before it is replaced: a value, or nothing, or a bare null. */
const OLD_RUNS_ON = /^(?:container|workspace|mac|~|null|Null|NULL)?$/;

/**
 * Where and what to write so that `bots.<key>` is the plain word `value`, from the parsed document: the value replaced where the key is,
 * or the line added right under `bots:` (never above the first key, whose own comment may sit over it), or `bots:` added at the end.
 * Generalised from planSplice for one scalar; the same shapes are refused.
 */
export function planScalarSplice(raw: string, key: string, value: string): Splice {
	const refuse = (reason: string, sentence = FORM) => new EditRefused(reason, sentence);
	if (!/^[a-z][a-z0-9_]*$/.test(key) || !/^[a-z][a-z0-9_-]*$/.test(value)) throw refuse("scalar-name");
	return planValueSplice(raw, key, value, false);
}

/**
 * planScalarSplice for any one-line YAML value the caller has made and checked (`valueText`): a plain word or number, a double-quoted
 * string, or a flow list. The old value may be a plain or quoted scalar or a flow list; a block scalar or block list is refused.
 */
export function planValueSplice(raw: string, key: string, valueText: string, list = true): Splice {
	const refuse = (reason: string, sentence = FORM) => new EditRefused(reason, sentence);
	if (!/^[a-z][a-z0-9_]*$/.test(key) || !valueText || /[\r\n#]/.test(valueText)) throw refuse("scalar-name");
	const value = valueText;
	const { yaml } = split(raw);
	const prefix = raw.startsWith("---\r\n") ? 5 : 4;
	const eol = raw.startsWith("---\r\n") ? "\r\n" : "\n";
	const doc = YAML.parseDocument(yaml);
	if (doc.errors.length) throw refuse("parse", "Its setup could not be read cleanly, so this page does not change it. Ask Admin to make the change.");
	if (doc.contents !== null && !YAML.isMap(doc.contents)) throw refuse("not-a-map");
	const top = doc.contents as YAML.YAMLMap | null;
	const botsPair = top?.items.find((p) => YAML.isScalar(p.key) && p.key.value === "bots");
	if (!botsPair) {
		if (yaml !== "" && !yaml.endsWith("\n")) throw refuse("no-final-newline");
		return { start: prefix + yaml.length, end: prefix + yaml.length, insert: `bots:${eol}  ${key}: ${value}${eol}` };
	}
	const bots = botsPair.value as Node | null;
	const keyAt = (botsPair.key as Node).range![0];
	const lineStart = raw.lastIndexOf("\n", prefix + keyAt - 1) + 1;
	const column = (n: Node) => prefix + n.range![0] - (raw.lastIndexOf("\n", prefix + n.range![0] - 1) + 1);
	const afterBotsLine = () => {
		const nl = raw.indexOf("\n", prefix + (botsPair.key as Node).range![1]);
		if (nl < 0) throw refuse("no-final-newline");
		return nl + 1;
	};
	if (bots === null || (isNullScalar(bots) && (bots as Node).range![0] === (bots as Node).range![1])) {
		const at = afterBotsLine();
		return { start: at, end: at, insert: `${" ".repeat(prefix + keyAt - lineStart + 2)}${key}: ${value}${eol}` };
	}
	if (!YAML.isMap(bots) || bots.flow) throw refuse("bots-form");
	const pair = bots.items.find((p) => YAML.isScalar(p.key) && p.key.value === key);
	if (!pair) {
		const at = afterBotsLine();
		return { start: at, end: at, insert: `${" ".repeat(column(bots.items[0].key as Node))}${key}: ${value}${eol}` };
	}
	const old = pair.value as Node | null;
	if (old === null) throw refuse("scalar-form");
	if (YAML.isScalar(old) ? old.type === "BLOCK_LITERAL" || old.type === "BLOCK_FOLDED" : !(list && YAML.isSeq(old) && (old as Node).flow)) throw refuse("scalar-form");
	const [a, b] = old.range!;
	if (a !== b) return { start: prefix + a, end: prefix + b, insert: value };
	// `key:` with nothing after it has a zero-width value, which can sit past a comment: the word goes right after the colon, with its space.
	const colon = raw.indexOf(":", prefix + (pair.key as Node).range![1]);
	if (colon < 0 || colon >= prefix + a) throw refuse("scalar-form");
	return { start: colon + 1, end: colon + 1, insert: ` ${value}` };
}

/** persona.md with `bots.runs_on` set to `value`, and the loaded persona of it; the same checks as withTools. Throws EditRefused. */
export function withRunsOn(raw: string, value: RunsOn, load: (text: string) => Persona): { text: string; persona: Persona; splice: Splice } {
	const refuse = (reason: string, sentence = FORM) => new EditRefused(reason, sentence);
	try {
		split(raw);
	} catch {
		throw refuse("split");
	}
	if (yamlNodes(split(raw).yaml)) throw refuse("anchors", "Its setup uses a YAML anchor, alias, tag or merge key, which this page does not change. Ask Admin to make the change.");
	const splice = planScalarSplice(raw, "runs_on", value);
	return verified(raw, { splice, text: apply(raw, splice) }, load, { oldSpan: OLD_RUNS_ON, differs: "runs-on-differs", holds: (p) => p.runsOn === value, set: (bots) => void (bots.runs_on = value) });
}

/** `verified` for callers outside this file: one key of `bots` swapped, checked four ways. */
export function verifiedChange(raw: string, splice: Splice, load: (text: string) => Persona, change: Change): { text: string; persona: Persona; splice: Splice } {
	return verified(raw, { splice, text: apply(raw, splice) }, load, change);
}
export type { Change };

/** What reading persona.md for a change found. A symlink is the loader's to follow and this page's to leave alone. */
export type PersonaRead = { kind: "ok"; text: string; sha: string } | { kind: "missing" } | { kind: "symlink" } | { kind: "unreadable" } | { kind: "utf8" };

/** persona.md's text and sha256, read once, never through a symlink (the folder is looked at too: O_NOFOLLOW guards only the last name). */
export function readPersonaForEdit(house: House, persona: string): PersonaRead {
	const dir = house.personaDir(persona);
	const file = path.join(dir, "persona.md");
	try {
		const d = fs.lstatSync(dir);
		if (d.isSymbolicLink()) return { kind: "symlink" };
		if (!d.isDirectory()) return { kind: "missing" };
		const f = fs.lstatSync(file);
		if (f.isSymbolicLink()) return { kind: "symlink" };
		if (!f.isFile()) return { kind: "unreadable" };
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
	}
	const read = readPersonaFile(house, persona);
	if (!read) return { kind: "unreadable" };
	// A decode that replaced bytes would write U+FFFD over them: the text must encode back to the bytes read.
	if (sha256(read.text) !== read.sha) return { kind: "utf8" };
	return { kind: "ok", ...read };
}

/** The sentence for a read that is not "ok". */
export function readRefusal(read: Exclude<PersonaRead, { kind: "ok" }>, who: string): string {
	switch (read.kind) {
		case "missing":
			return `There is no persona ${who}.`;
		case "symlink":
			return `${who}'s setup is a linked file, which this page does not change. Ask Admin.`;
		case "utf8":
			return `${who}'s setup holds text that is not valid UTF-8, so this page cannot change it without altering it. Ask Admin.`;
		default:
			return `${who}'s setup cannot be read now. Try again, or ask Admin.`;
	}
}

/** The file changed under a write: the sha256 it was read with is no longer the one on disk. */
export class FileChanged extends Error {}

/**
 * Writes `text` over persona.md if it still has the sha256 it was read with, checked again right before the rename. Synchronous: nothing else
 * in this process runs between the read and the rename. Throws FileChanged, or the write's own error with the file as it was.
 */
export function writePersona(house: House, persona: string, text: string, sha: string): void {
	const file = path.join(house.personaDir(persona), "persona.md");
	markPersonaWrite(house, persona, text);
	writeDurable(file, text, () => {
		const now = readPersonaForEdit(house, persona);
		if (now.kind !== "ok" || now.sha !== sha) throw new FileChanged("persona.md changed while it was being written");
	});
}
