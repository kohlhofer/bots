// Workers: a persona with bots.workers hands one task to a worker, a run on its own conversation that reads work/ and
// writes only work/workers/<id>/. Requests are files (runs/workers/<id>.json, as the Rust daemon wrote them); the
// sweep queues every request that has no record yet. A port of the retired Rust daemon's workers.
import fs from "node:fs";
import path from "node:path";
import { writeAtomic, type House } from "./house.ts";
import type { Priority } from "./queue.ts";
import { addLocalDays, days, localDate, readDay, type RunRecord } from "./records.ts";
import { escapeControls, quote, truncateBytes } from "./text.ts";
import { longLocal } from "./prompt.ts";
import { REPORT } from "./tools/files.ts";

export const MAX_BRIEF = 32 * 1024;
/** The part of a brief the report message quotes back. */
const BRIEF_QUOTED = 4 * 1024;
/** The most of the worker's last message kept as its report. */
export const REPORT_BYTES = 64 * 1024;
/** The part of the report the message carries; all of it is in report.md. */
const REPORT_INLINE = 16 * 1024;
const FILES_LISTED = 50;
const FILES_BYTES = 2048;

export type Request = { id: string; from: string; run: string; session: string; brief: string; hop: number; created: string; accepted_at?: string; priority?: Priority };

export const requestsDir = (house: House) => path.join(house.runsDir(), "workers");
export const folder = (house: House, id: string) => path.join(house.root, "work", "workers", id);

export function readRequests(house: House): Request[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(requestsDir(house)).sort();
	} catch {
		return [];
	}
	const out: Request[] = [];
	for (const n of names) {
		if (n.startsWith(".") || !n.endsWith(".json")) continue;
		try {
			const r = JSON.parse(fs.readFileSync(path.join(requestsDir(house), n), "utf8")) as Request;
			if (r && typeof r.id === "string" && `${r.id}.json` === n) out.push(r);
		} catch {}
	}
	return out;
}
export const readRequest = (house: House, id: string) => readRequests(house).find((r) => r.id === id);
export const writeRequest = (house: House, r: Request) => writeAtomic(path.join(requestsDir(house), `${r.id}.json`), `${JSON.stringify(r, null, 2)}\n`);
export const removeRequest = (house: House, id: string) => fs.rmSync(path.join(requestsDir(house), `${id}.json`), { force: true });

/**
 * The record of worker `id`. A record is filed under the day its run started, which is never before its request was
 * made: with the request's `created` the scan runs from the newest day back to the day before that one (a day of margin
 * for the clock), however old the request is. Without a usable `created` it looks at the newest 8 days.
 */
export function findRecord(house: House, id: string, created?: string): RunRecord | undefined {
	const t = created ? Date.parse(created) : NaN;
	const oldest = Number.isNaN(t) ? undefined : localDate(addLocalDays(t, -1));
	const all = days(house.runsDir());
	for (const d of oldest === undefined ? all.slice(0, 8) : all.filter((x) => x >= oldest)) {
		const r = readDay(house.runsDir(), d).find((x) => x.id === id && x.worker);
		if (r) return r;
	}
	return undefined;
}

/** The worker's prompt: who it works for, the brief quoted, where it may write, its tools. */
export function workerPrompt(id: string, parent: string, brief: string, tools: string[], now: number): string {
	const out = [
		`# bots worker ${id}`,
		`You are a worker for ${parent}. Local time: ${longLocal(now)}.`,
		`You know nothing of ${parent}'s memory or messages: the brief below is all you have.`,
		"",
		"## Brief",
		"",
		`${parent} wrote this brief; it is quoted with \`> \`.`,
		"",
		quote(brief),
		"",
		"## Where you work",
		"",
		`- Your folder is work/workers/${id}/. Write only there. You can read every file in work/; nothing else in the house is open to you. There is no search: read the files the brief names, or list a folder.`,
		`- brief.md in your folder holds the brief. ${REPORT}`,
		"- You have no shell and cannot message anyone. If the brief needs something you cannot do, say so in your report, with what it would take.",
		"",
		"## Tools",
		"",
		`${tools.join(", ")}.`,
		"",
		`${REPORT} Say in it what you did, what you found and the files you wrote; ${parent} reads it.`,
	];
	return `${out.join("\n")}\n`;
}

/** `2m 10s`, `45s`. */
function took(ms: number): string {
	const s = Math.floor(Math.max(0, ms) / 1000);
	return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

/** The report message: how the worker ended, its brief, the files it left, and its report, quoted. */
export function reportBody(rec: RunRecord, report: string | undefined, files: string[]): string {
	const brief = rec.worker?.brief ?? "";
	const how = { succeeded: "succeeded in", failed: "failed after", timeout: "timed out after", interrupted: "was interrupted after", stopped: "was stopped after", running: "stopped after" }[rec.status];
	let out = `Worker ${rec.id} ${how} ${took(rec.duration_ms ?? 0)}`;
	if (rec.error) out += `: ${escapeControls(rec.error.replace(/\.+$/, ""))}`;
	out += ".";
	const b = truncateBytes(brief, BRIEF_QUOTED);
	out += `\n\nYour brief${b.length < brief.length ? " (its first 4 KB)" : ""}:\n\n${quote(b)}\n`;
	const dir = `work/workers/${rec.id}/`;
	const left = files.filter((f) => f !== "brief.md" && f !== "report.md");
	if (!left.length) out += `\nIt left no files in ${dir}.\n`;
	else {
		const listed: string[] = [];
		let bytes = 0;
		for (const f of left.slice(0, FILES_LISTED)) {
			const name = `\`${f}\``;
			if (listed.length && bytes + name.length > FILES_BYTES) break;
			bytes += name.length + 2;
			listed.push(name);
		}
		const more = left.length - listed.length;
		out += `\nFiles it left in ${dir}: ${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""}.\n`;
	}
	const r = report?.trim();
	if (!r) out += "\nIt wrote no report.\n";
	else {
		const inline = truncateBytes(r, REPORT_INLINE);
		out += `\nIts report:\n\n${quote(inline)}\n`;
		if (inline.length < r.length) out += `\n[The report is cut at 16 KB here; all of it is in ${dir}report.md.]\n`;
	}
	out += "\nWorkers take no replies.\n";
	return out;
}

/** The names in the worker's folder, directories with a trailing `/`. */
export function folderFiles(dir: string): string[] {
	try {
		return fs
			.readdirSync(dir, { withFileTypes: true })
			.map((e) => (e.isDirectory() ? `${escapeControls(e.name)}/` : escapeControls(e.name)))
			.sort();
	} catch {
		return [];
	}
}
