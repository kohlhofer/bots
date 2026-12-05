// The owner's edit of a persona's memory.md from the Setup page (docs/learning.md, The owner's memory edits). The page loads the file with its
// sha256 and posts the whole new text with that hash; a persona that saved a note meanwhile changed the hash, and the save is refused
// with the fresh text. The write is synchronous from the read to the rename, so no tool of this process writes between them. Each
// edit is a line in runs/memory-changes.jsonl (action `edited`, by the owner's id) with a snapshot of the old file, as a rewrite is.
import fs from "node:fs";
import path from "node:path";
import { writeAtomic, PERSONA, ulid, type House } from "./house.ts";
import { logMemoryChange, memoryChange, writeSnapshot, type MemoryChange } from "./memory-log.ts";
import { sha256 } from "./proposal.ts";
import { chars, hasHidden } from "./text.ts";
import type { Answer } from "./tool-toggles.ts";

/** Memory longer than this is refused: the page sends it whole, under the route's 64 KB. */
export const MAX_MEMORY_EDIT = 48 * 1024;

export type MemoryEditView = {
	/** sha256 of memory.md as read ("" for no file); null when it cannot be edited here. */
	hash: string | null;
	/** memory.md as it is, unescaped: what the text box starts with. */
	text: string;
	/** memory_chars: how much of it the prompt shows. */
	max_chars: number;
	blocked?: string;
};

type Read = { kind: "ok"; text: string; hash: string } | { kind: "missing" } | { kind: "refused"; why: string };

const file = (house: House, id: string) => path.join(house.personaDir(id), "memory.md");

/** memory.md and its hash, read once; a linked file or one that is not UTF-8 is refused, as persona.md is. */
function readMemory(house: House, id: string, name: string): Read {
	const dir = house.personaDir(id);
	try {
		const d = fs.lstatSync(dir);
		if (d.isSymbolicLink() || !d.isDirectory()) return { kind: "missing" };
	} catch {
		return { kind: "missing" };
	}
	let bytes: Buffer;
	try {
		const f = fs.lstatSync(file(house, id));
		if (f.isSymbolicLink() || !f.isFile()) return { kind: "refused", why: `${name}'s memory.md is a linked or special file, which this page does not change.` };
		bytes = fs.readFileSync(file(house, id));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "ok", text: "", hash: sha256("") };
		return { kind: "refused", why: `${name}'s memory cannot be read now. Try again.` };
	}
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes)) return { kind: "refused", why: `${name}'s memory holds text that is not valid UTF-8, so this page cannot change it without altering it.` };
	return { kind: "ok", text, hash: sha256(text) };
}

/** What the Setup page's memory form starts from. */
export function memoryEditView(house: House, id: string, maxChars: number, name: string): MemoryEditView {
	const read = readMemory(house, id, name);
	if (read.kind === "missing") return { hash: null, text: "", max_chars: maxChars, blocked: `There is no persona ${name}.` };
	if (read.kind === "refused") return { hash: null, text: "", max_chars: maxChars, blocked: read.why };
	return { hash: read.hash, text: read.text, max_chars: maxChars };
}

export type MemoryEditEnv = {
	house: House;
	now(): number;
	maxChars: number;
	name(id: string): string;
	exists(id: string): boolean;
	/** The persona has a run going: its tools may write memory.md, and a rewrite would replace the edit. */
	running(id: string): boolean;
	openWork(id: string): boolean;
	log(line: string): void;
	/** After the write: the event, then archiving what is due (memory-archive.ts); returns the lines that moved. */
	changed(c: MemoryChange): number;
};

/**
 * The owner's new memory.md for a persona, Admin's included. `body` is `{hash, text}`: the hash the page loaded and the whole new text.
 * Refused: helpers (403), an unknown persona (404), a run going (409, `running`), a stale hash (409, with the text it holds now), text
 * over 48 KB or with a hidden character (400).
 */
export function setMemory(env: MemoryEditEnv, id: string, body: Record<string, unknown> | undefined): Answer {
	const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): Answer => ({ status, body: { error, ...extra } });
	if (id === "worker" || id.startsWith("worker:")) return refuse(403, "A helper has no memory.");
	if (!PERSONA.test(id)) return refuse(400, "bad persona id");
	if (!env.exists(id)) return refuse(404, `There is no persona ${id}.`);
	if (typeof body?.hash !== "string" || typeof body.text !== "string" || Object.keys(body).some((k) => k !== "hash" && k !== "text"))
		return refuse(400, 'The body must be {"hash", "text"}.');
	let next = body.text.replace(/\r\n/g, "\n");
	if (Buffer.byteLength(next, "utf8") > MAX_MEMORY_EDIT) return refuse(400, `The memory is over ${MAX_MEMORY_EDIT / 1024} KB. Its prompt shows ${env.maxChars} characters of it; keep it shorter.`);
	if (hasHidden(next)) return refuse(400, "The memory holds a hidden or control character. Take it out and save again.");
	next = next.replace(/\s+$/, "");
	if (next) next += "\n";
	const name = env.name(id);
	if (env.running(id)) return refuse(409, `${name} is running; save when it finishes. Your text is kept.`, { running: true });
	const read = readMemory(env.house, id, name);
	if (read.kind === "missing") return refuse(404, `There is no persona ${name}.`);
	if (read.kind === "refused") return refuse(409, read.why);
	if (read.hash !== body.hash)
		return refuse(409, `${name} saved to its memory while this page was open. Your text is kept, and what its memory holds now is under it: take in what you want to keep and save again.`, { hash: read.hash, text: read.text });
	const old = read.text;
	if (next === old) return { status: 200, body: { ok: true, persona: id, already: true, hash: read.hash } };
	const now = env.now();
	const at = new Date(now).toISOString();
	const change: MemoryChange = {
		...memoryChange(env.house, { id: `mem_${ulid(now)}`, at, persona: id, review: false, old, next, now, taskOpen: env.openWork }),
		action: "edited",
		by: env.house.owner.id,
	};
	try {
		if (old) {
			writeSnapshot(env.house, id, change.id, old, now);
			writeAtomic(path.join(env.house.personaDir(id), "memory.prev.md"), old);
		}
		writeAtomic(file(env.house, id), next);
	} catch (err) {
		env.log(`WARN memory-edit ${id} not written: ${(err as Error).message}`);
		return refuse(500, `${name}'s memory could not be written. Nothing was changed.`);
	}
	logMemoryChange(env.house, change);
	env.log(`EVENT memory-edited ${id} ${change.before_chars} ${change.after_chars} (by ${env.house.owner.id})`);
	let moved = 0;
	try {
		moved = env.changed(change);
	} catch (err) {
		env.log(`WARN memory-edit ${id}: written, but what follows failed: ${(err as Error).message}`);
	}
	const after = readMemory(env.house, id, name);
	const text = after.kind === "ok" ? after.text : next;
	// `moved`: dated notes archiving took out at once; `over`: its undated lines alone are over memory_chars, so the prompt shows the tail.
	return { status: 200, body: { ok: true, persona: id, changed: true, hash: after.kind === "ok" ? after.hash : null, chars: chars(text), moved, over: chars(text) > env.maxChars } };
}
