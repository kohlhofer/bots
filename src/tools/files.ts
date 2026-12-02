// File tools over work/, the shared folder, through confine(): personas read all of work/ and write all of it except
// work/workers/ (a worker's folder is its own); a worker reads all of work/ and writes only work/workers/<id>/. The
// admin conversation gets read_file and list_files only.
import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { confine, listConfined, openConfined, readConfined, writeConfined } from "../house.ts";
import { escapeControls, HIDDEN } from "../text.ts";
import { caller, text, type ToolEnv } from "./common.ts";

export const MAX_FILE = 256 * 1024;
/** What a worker is told about its report, here and in its prompts. */
export const REPORT = "Your last message is your report; bots saves it to report.md.";
const MAX_LIST = 500;


/** The path inside work/ for `rel`, and whether this caller may write it. */
async function resolve(env: ToolEnv, api: ToolExecutionApi, context: Context, rel: string, write: boolean): Promise<{ rel: string; shown: string }> {
	const abs = confine(env.house, rel);
	const work = fs.realpathSync(path.join(env.house.root, "work"));
	const inside = path.relative(work, abs);
	const lower = inside.toLowerCase();
	if (write) {
		const c = await caller(api, context);
		if (c.conv.kind === "worker") {
			const own = `workers/${c.conv.worker}`.toLowerCase();
			if (!(lower === own || lower.startsWith(`${own}/`))) throw new Error(`a worker writes only its own folder, work/workers/${c.conv.worker}/`);
			if (lower === `${own}/report.md`) throw new Error(REPORT);
		} else if (/[^\x00-\x7f]/.test(inside.split(path.sep)[0])) {
			// APFS folds more than toLowerCase does (ſ is s): a non-ASCII first folder could alias workers/.
			throw new Error("the first name in the path must be plain ASCII");
		} else if (lower === "workers" || lower.startsWith("workers/")) {
			throw new Error("work/workers/ is the workers' own; read it, do not write it");
		}
	}
	return { rel: inside, shown: `work/${inside}` };
}

/** Opened from its pinned folder (src/house.ts openConfined): no symlink on the way, non-blocking, a regular file only. */
function readText(env: ToolEnv, shown: string): string {
	return readConfined(env.house, shown, MAX_FILE).toString("utf8");
}

/**
 * At most MAX_FILE bytes of a file from byte `from`, with a line naming where to read on when more follows. A start inside a
 * UTF-8 character moves on to the next one; an end inside one stops before it, so the cursor is always a character boundary.
 */
export function readFrom(env: ToolEnv, shown: string, from: number): string {
	const { fd, st } = openConfined(env.house, shown);
	try {
		if (from >= st.size) return `(${shown} has ${st.size} bytes; nothing from byte ${from}.)`;
		const buf = Buffer.alloc(Math.min(MAX_FILE, st.size - from) + 4);
		const n = fs.readSync(fd, buf, 0, buf.length, from);
		let start = 0;
		while (start < n && (buf[start] & 0xc0) === 0x80) start++;
		let end = Math.min(n, MAX_FILE);
		if (from + end < st.size) while (end > start && (buf[end] & 0xc0) === 0x80) end--;
		const next = from + end;
		const body = buf.subarray(start, end).toString("utf8");
		return next < st.size ? `${body}\n[cut at byte ${next} of ${st.size}; to read on, call read_file with the same path and from: ${next}]` : body;
	} finally {
		fs.closeSync(fd);
	}
}

function openSize(env: ToolEnv, shown: string): number {
	const { fd, st } = openConfined(env.house, shown);
	fs.closeSync(fd);
	return st.size;
}

function checkContent(content: string): void {
	if (Buffer.byteLength(content) > MAX_FILE) throw new Error(`the content is over ${MAX_FILE} bytes`);
	const hidden = content.replace(/\r\n/g, "\n").match(HIDDEN);
	if (hidden) throw new Error(`the content has a control, bidi or zero-width character, ${escapeControls(hidden[0])}`);
}

export function fileTools(env: ToolEnv) {
	const readFile = defineTool({
		name: "read_file",
		description: "Read a text file in work/, the shared folder. Paths are relative to work/. A file over 256 KB, or a read with from, comes in parts: the cut line says where to read on.",
		parameters: obj({
			path: str({ description: "Path inside work/, e.g. ops/status.md" }),
			from: opt(int({ minimum: 0, description: "The byte a cut says to read on from." })),
		}),
		replay: "safe",
		execute: async ({ path: rel, from }, api, context) => {
			const { shown } = await resolve(env, api, context, rel, false);
			if (from === undefined && openSize(env, shown) <= MAX_FILE) return text(readText(env, shown));
			return text(readFrom(env, shown, from ?? 0));
		},
	});

	// Replay-safe: it replaces the whole file, so running it twice leaves the same bytes.
	const writeFile = defineTool({
		name: "write_file",
		description: "Write (replace) a text file in work/, the shared folder. Paths are relative to work/.",
		parameters: obj({ path: str({ description: "Path inside work/, e.g. ops/status.md" }), content: str() }),
		replay: "safe",
		execute: async ({ path: rel, content }, api, context) => {
			checkContent(content);
			const { shown } = await resolve(env, api, context, rel, true);
			writeConfined(env.house, shown, content);
			return text(`Wrote ${shown} (${Buffer.byteLength(content)} bytes).`);
		},
	});

	// Exactly once: the file before and after are memoized before the write. A rerun applies the edit only when the file
	// still holds the old content, treats the new content as done, and reports anything else as a conflict.
	const editFile = defineTool({
		name: "edit_file",
		description: "Replace one exact piece of text in a file in work/. old must occur exactly once in the file.",
		parameters: obj({
			path: str({ description: "Path inside work/." }),
			old: str({ description: "The exact text to replace; it must occur once." }),
			new: str({ description: "What to put in its place." }),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			checkContent(args.new);
			const { shown } = await resolve(env, api, context, args.path, true);
			const plan = await api.memo<{ before: string; after: string } | { error: string }>(
				"edit",
				(() => {
					let before: string;
					try {
						before = readText(env, shown);
					} catch (err) {
						return { error: (err as Error).message };
					}
					if (!args.old) return { error: "old is empty" };
					const n = before.split(args.old).length - 1;
					if (n !== 1) return { error: `old occurs ${n} times in ${shown}; it must occur exactly once` };
					return { before, after: before.replace(args.old, () => args.new) };
				})(),
				context,
			);
			if ("error" in plan) return { ...text(`Not edited: ${plan.error}.`), isError: true };
			let now = "";
			try {
				now = readText(env, shown);
			} catch {}
			if (now === plan.after) return text(`Edited ${shown}.`);
			if (now !== plan.before) return { ...text(`Not edited: ${shown} changed while this edit was being made; read it again.`), isError: true };
			if (Buffer.byteLength(plan.after) > MAX_FILE) return { ...text(`Not edited: the result is over ${MAX_FILE} bytes.`), isError: true };
			writeConfined(env.house, shown, plan.after);
			return text(`Edited ${shown}.`);
		},
	});

	const listFiles = defineTool({
		name: "list_files",
		description: "List a folder in work/: names, with / after folders. Without a path, work/ itself.",
		parameters: obj({ path: opt(str({ description: "A folder inside work/; empty for work/." })) }),
		replay: "safe",
		execute: async ({ path: rel }, api, context) => {
			const work = fs.realpathSync(path.join(env.house.root, "work"));
			const { rel: inside, shown } = rel && rel.replace(/^work\/?/i, "").trim() ? await resolve(env, api, context, rel, false) : { rel: "", shown: "work/" };
			const entries = inside ? listConfined(env.house, shown) : fs.readdirSync(work, { withFileTypes: true });
			const names = entries
				.filter((d) => !d.name.startsWith("."))
				.map((d) => (d.isDirectory() ? `${d.name}/` : d.isSymbolicLink() ? `${d.name} (link, not followed)` : d.name))
				.sort();
			const shownNames = names.slice(0, MAX_LIST);
			const more = names.length > MAX_LIST ? `\n(${names.length - MAX_LIST} more)` : "";
			return text(names.length ? `${shown}:\n${shownNames.join("\n")}${more}` : `${shown} is empty.`);
		},
	});

	return { readFile, writeFile, editFile, listFiles };
}
