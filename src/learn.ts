// What a persona's own records say keeps happening, with no model call: pure functions over run records the caller
// has already filtered (the persona's own, finished, not infra, failed or timed out). Report only: the result goes on the
// weekly scorecard line and into the review's input as numbers and quoted text, and nothing acts on it.
import { createHash } from "node:crypto";
import { localShort } from "./own-schedule.ts";
import type { RunRecord } from "./records.ts";
import { MAX_REPEAT_BYTES, REPEAT_DAYS, REPEAT_RUNS, REPEAT_WEEKS } from "./thresholds.ts";
import { escapeControls, quote, truncateBytes } from "./text.ts";
import { type Owner } from "./owner.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

export type Repeat = {
	/** err:<first 8 hex digits of sha256 of the signature> */
	key: string;
	count: number;
	/** Distinct 7-day buckets, counted back from the review, the runs fall in. */
	weeks: number;
	signature: string;
	/** The newest runs of the cluster, at most 3, newest last. */
	runs: { id: string; at: string }[];
};

/**
 * An error with what varies stripped, so the same failure on another day groups with itself: lowercase, then URLs,
 * quoted strings, ULIDs, paths and numbers removed, spaces collapsed, the first 100 characters.
 */
export function errorSignature(error: string): string {
	return error
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/"[^"\n]*"|`[^`\n]*`|(^|[^\p{L}\p{N}])'[^'\n]*'/gu, "$1 ")
		.replace(/\b[0-9a-hjkmnp-tv-z]{26}\b/g, " ")
		.replace(/(^|[\s(=:,;])(?:~|\.{1,2})?\/[^\s)"'`,;]*/g, "$1 ")
		.replace(/\d+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 100)
		.trim();
}

/**
 * The failures that repeat: `bad` runs of the last REPEAT_DAYS grouped by signature; a group of at least REPEAT_RUNS
 * runs that fall in at least REPEAT_WEEKS different weeks is a repeat. A run without an error text is not grouped.
 * Largest group first.
 */
export function repeatClusters(bad: RunRecord[], now: number): Repeat[] {
	const groups = new Map<string, RunRecord[]>();
	for (const r of bad) {
		const t = Date.parse(r.started);
		if (Number.isNaN(t) || t > now || t < now - REPEAT_DAYS * DAY || !r.error) continue;
		const sig = errorSignature(r.error);
		if (!sig) continue;
		groups.set(sig, [...(groups.get(sig) ?? []), r]);
	}
	const out: Repeat[] = [];
	for (const [signature, runs] of groups) {
		const weeks = new Set(runs.map((r) => Math.floor((now - Date.parse(r.started)) / WEEK))).size;
		if (runs.length < REPEAT_RUNS || weeks < REPEAT_WEEKS) continue;
		const newest = runs.sort((a, b) => Date.parse(a.started) - Date.parse(b.started)).slice(-3);
		out.push({ key: `err:${createHash("sha256").update(signature).digest("hex").slice(0, 8)}`, count: runs.length, weeks, signature, runs: newest.map((r) => ({ id: r.id, at: r.started })) });
	}
	return out.sort((a, b) => b.count - a.count || b.weeks - a.weeks || (a.key < b.key ? -1 : 1)).slice(0, 3);
}

/** What the section tells the persona to do about it. */
const closing = (owner: Owner) => `If a skill or a memory line would prevent this, fix it there. If it needs a change to your instructions, say so in your closing paragraph and ${owner.name} will see it.`;

/**
 * The review input's "## This keeps happening" section for the largest repeat, at most `max` bytes: the count, the
 * signature (derived from error text, so quoted and escaped), up to 3 runs, and what to do. Empty when there is none.
 */
export function repeatSection(repeats: Repeat[] | undefined, owner: Owner, max = MAX_REPEAT_BYTES): string {
	const top = repeats?.[0];
	if (!top) return "";
	const build = (sig: string, runs: Repeat["runs"]) =>
		[
			"## This keeps happening",
			"",
			`${top.count} of your runs in the last ${REPEAT_DAYS} days, over ${top.weeks} weeks, ended with the same error (text from those runs, numbers and paths removed):`,
			quote(sig),
			"",
			...runs.map((r) => `- ${localShort(Date.parse(r.at))}, run ${r.id}`),
			...(runs.length ? [""] : []),
			closing(owner),
		].join("\n");
	let sig = truncateBytes(escapeControls(top.signature), 110);
	let runs = top.runs.slice(-3);
	while (Buffer.byteLength(build(sig, runs)) > max && runs.length) runs = runs.slice(1);
	while (Buffer.byteLength(build(sig, runs)) > max && sig.length > 1) sig = truncateBytes(sig, Math.max(1, Buffer.byteLength(sig) - 10));
	return build(sig, runs);
}
