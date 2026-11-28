// How a change to bots.yaml gets from the Settings page into the file, and how a start that cannot read it gets the old one back. The page never
// writes bots.yaml when you save: it stages a candidate, `runs/settings-candidate.yaml`, with the sha256 of the bots.yaml it was made from. Only
// "Apply and restart" writes bots.yaml, after the whole candidate passed the checks a start makes, keeping the file it replaces as
// `bots.yaml.previous` and leaving a marker, `runs/settings-marker.json`. A start that finds the marker matching the file counts itself, and a
// start that fails on the file's config or its plugins, or the third start in a row that failed (it exited without reaching up and without being stopped on purpose), puts the previous file back,
// keeps the failed one as `bots.yaml.rejected` and starts on the previous one. Nothing here is a route: web.ts and cli.ts call it.
// Everything lives in the house root or its runs/ folder, where no persona's tool or shell writes (docs/threat-model.md).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ABSENT = "absent";
/** The start has to stay up this long before the marker is cleared and the written file counts as a good one. */
export const SETTLE_MS = 60_000;
/** A written file that was started this many times without settling is put back before it is read the next time. */
export const MAX_STARTS = 2;

const yamlPath = (house: string) => path.join(house, "bots.yaml");
export const previousPath = (house: string) => path.join(house, "bots.yaml.previous");
export const rejectedPath = (house: string) => path.join(house, "bots.yaml.rejected");
const runs = (house: string) => path.join(house, "runs");
const candidateYaml = (house: string) => path.join(runs(house), "settings-candidate.yaml");
const candidateMeta = (house: string) => path.join(runs(house), "settings-candidate.json");
const markerPath = (house: string) => path.join(runs(house), "settings-marker.json");
const revertedPath = (house: string) => path.join(runs(house), "settings-reverted.json");

export const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** One file written whole or not at all: a temporary file in the same folder, synced, renamed over the target, and the folder synced. */
export function atomicWrite(file: string, data: string | Buffer, mode = 0o644): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
	const fd = fs.openSync(tmp, "w", mode);
	try {
		fs.writeSync(fd, typeof data === "string" ? Buffer.from(data) : data);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.chmodSync(tmp, mode);
	fs.renameSync(tmp, file);
	const dfd = fs.openSync(dir, "r");
	try {
		fs.fsyncSync(dfd);
	} finally {
		fs.closeSync(dfd);
	}
}

/** bots.yaml as bytes with its mode, "absent" when there is none; a link, or anything that is not a file, is refused. */
export function readYaml(house: string): { sha: string; text: string; mode: number } | { sha: typeof ABSENT; text: ""; mode: number } {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(yamlPath(house));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { sha: ABSENT, text: "", mode: 0o644 };
		throw err;
	}
	if (!st.isFile()) throw new Error("bots.yaml is a link or not a plain file, and the Settings page does not write through those: change it by hand");
	const buf = fs.readFileSync(yamlPath(house));
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		throw new Error("bots.yaml is not UTF-8 text, and the Settings page does not rewrite it: change it by hand");
	}
	return { sha: sha(buf), text, mode: st.mode & 0o777 };
}

/** The sha256 of bots.yaml as it is now, or "absent"; unreadable (a link, not UTF-8) reads as "unreadable", which no candidate was made from. */
export function currentSha(house: string): string {
	try {
		return readYaml(house).sha;
	} catch {
		return "unreadable";
	}
}

const readJson = <T>(file: string): T | undefined => {
	try {
		const v = JSON.parse(fs.readFileSync(file, "utf8"));
		return v && typeof v === "object" ? (v as T) : undefined;
	} catch {
		return undefined;
	}
};

// ---- the staged candidate ----

export type CandidateMeta = { base_sha: string; candidate_sha: string; at: string; changes: string[] };
export type Candidate = { text: string } & CandidateMeta;

/** The staged candidate, or undefined: both files must be there and agree, so a write cut in half reads as nothing staged. */
export function readCandidate(house: string): Candidate | undefined {
	const meta = readJson<CandidateMeta>(candidateMeta(house));
	let buf: Buffer;
	try {
		buf = fs.readFileSync(candidateYaml(house));
	} catch {
		return undefined;
	}
	if (!meta || typeof meta.base_sha !== "string" || meta.candidate_sha !== sha(buf)) return undefined;
	return { ...meta, changes: Array.isArray(meta.changes) ? meta.changes.map(String) : [], text: buf.toString("utf8") };
}

/** Stages `text` as made from the bots.yaml whose sha256 is `baseSha`. bots.yaml is not touched. */
export function writeCandidate(house: string, text: string, baseSha: string, changes: string[], at: string): void {
	atomicWrite(candidateYaml(house), text, 0o600);
	atomicWrite(candidateMeta(house), JSON.stringify({ base_sha: baseSha, candidate_sha: sha(text), at, changes }), 0o600);
}

export function dropCandidate(house: string): void {
	fs.rmSync(candidateMeta(house), { force: true });
	fs.rmSync(candidateYaml(house), { force: true });
}

// ---- the marker ----

export type Marker = { written_sha: string; previous_sha: string; at: string; starts: number };

export function readMarker(house: string): Marker | undefined {
	const m = readJson<Marker>(markerPath(house));
	return m && typeof m.written_sha === "string" && typeof m.previous_sha === "string" && Number.isInteger(m.starts) ? m : undefined;
}
const writeMarker = (house: string, m: Marker) => atomicWrite(markerPath(house), JSON.stringify(m), 0o600);
const clearMarker = (house: string) => fs.rmSync(markerPath(house), { force: true });

export type Reverted = { at: string; why: string; written_sha: string; rejected: string | null };
export const readReverted = (house: string): Reverted | undefined => readJson<Reverted>(revertedPath(house));
export const clearReverted = (house: string): void => fs.rmSync(revertedPath(house), { force: true });

// ---- applying ----

export type ApplyHooks = {
	/** What the candidate changes that the page does not write, as a sentence, or undefined. Runs first, on the text that will be written. */
	scope?(text: string, current: string): string | undefined;
	/** Why the candidate would not start, by the checks a start makes, or undefined. Runs before anything is written. */
	validate(text: string): string | undefined;
	/** After the file is written: why the plugins it lists would not start, from a run of `plugins --json` on that file, or undefined. */
	check(): Promise<string | undefined>;
	/** After the check, the last look before the answer: a sentence when the file must not stay written after all (work began meanwhile). The file, the marker and the staged candidate are then as before. Answered 409. */
	recheck?(): string | undefined;
	now(): Date;
};
export type Applied = { ok: true; written_sha: string; previous_sha: string } | { ok: false; status: 409 | 422 | 500; error: string; stale?: true; changed?: true };

/**
 * Writes the staged candidate over bots.yaml, only when the file still is the one it was made from. The previous file is kept first and the marker
 * written before the rename, so a crash between them leaves a marker that matches nothing and so reverts nothing. The plugins the new file lists
 * are then checked as a start would load them; when that fails the previous file is put back, the candidate stays staged and the answer is 422.
 */
export async function applyCandidate(house: string, hooks: ApplyHooks, expected?: { candidate: string; version: string }): Promise<Applied> {
	// One read of the candidate, and it is the one the caller checked: a candidate swapped since is not the one the page showed.
	const cand = readCandidate(house);
	if (!cand) return { ok: false, status: 409, error: "Nothing is staged. Change something on this page first." };
	if (expected && (cand.candidate_sha !== expected.candidate || cand.base_sha !== expected.version)) return { ok: false, status: 409, error: "The staged edits are not the ones this page showed. Nothing was written.", changed: true };
	let cur: ReturnType<typeof readYaml>;
	try {
		cur = readYaml(house);
	} catch (err) {
		return { ok: false, status: 409, error: (err as Error).message };
	}
	if (cur.sha !== cand.base_sha || (expected && cur.sha !== expected.version)) return { ok: false, status: 409, stale: true, error: "bots.yaml was changed by hand after these edits were made. Nothing was written." };
	const outside = hooks.scope?.(cand.text, cur.text);
	if (outside) return { ok: false, status: 422, error: `${outside} Nothing was written.` };
	const why = hooks.validate(cand.text);
	if (why) return { ok: false, status: 422, error: `bots.yaml would not start: ${why}. Nothing was written.` };
	if (sha(cand.text) !== cand.candidate_sha) return { ok: false, status: 409, error: "The staged edits changed under this page. Nothing was written." };
	const wrote = sha(cand.text);
	// A file written before and not yet started and settled is not the file bots last started with: its previous file stays the previous one.
	const earlier = readMarker(house);
	let keep: string | undefined;
	if (earlier && earlier.written_sha === cur.sha) {
		try {
			if (earlier.previous_sha === ABSENT ? !fs.existsSync(previousPath(house)) : sha(fs.readFileSync(previousPath(house))) === earlier.previous_sha) keep = earlier.previous_sha;
		} catch {}
	}
	const undo = () => {
		putBack(house, cur);
		if (earlier && earlier.written_sha === cur.sha) writeMarker(house, earlier);
		else clearMarker(house);
	};
	try {
		if (keep === undefined) {
			if (cur.sha === ABSENT) fs.rmSync(previousPath(house), { force: true });
			else atomicWrite(previousPath(house), cur.text, cur.mode);
		}
		writeMarker(house, { written_sha: wrote, previous_sha: keep ?? cur.sha, at: hooks.now().toISOString(), starts: 0 });
		atomicWrite(yamlPath(house), cand.text, cur.mode);
	} catch (err) {
		undo();
		return { ok: false, status: 500, error: `bots.yaml could not be written: ${(err as Error).message}` };
	}
	let bad: string | undefined;
	try {
		bad = await hooks.check();
	} catch (err) {
		bad = (err as Error).message;
	}
	if (bad) {
		undo();
		return { ok: false, status: 422, error: `The plugins would not start with this file: ${bad}. bots.yaml is as it was. Nothing was restarted.` };
	}
	const late = hooks.recheck?.();
	if (late) {
		undo();
		return { ok: false, status: 409, error: late };
	}
	dropCandidate(house);
	clearReverted(house);
	return { ok: true, written_sha: wrote, previous_sha: keep ?? cur.sha };
}

/** bots.yaml back to the bytes it had, or removed when it had none. */
function putBack(house: string, was: { sha: string; text: string; mode: number }): void {
	if (was.sha === ABSENT) fs.rmSync(yamlPath(house), { force: true });
	else atomicWrite(yamlPath(house), was.text, was.mode);
}

// ---- the start ----

/**
 * First thing a start does, before it reads the file. No marker, or a marker for a file that is no longer the one on disk (someone edited it by hand
 * since): nothing, and a marker that matches nothing goes. A marker that matches the file with two starts already counted: a revert, which the
 * caller does, with the lock held. It counts nothing: a start that then fails on the lock or the port is not a start of this file (countStart).
 */
export function beginStart(house: string): { action: "none" } | { action: "revert"; why: string } {
	const m = readMarker(house);
	if (!m) return { action: "none" };
	if (currentSha(house) !== m.written_sha) {
		clearMarker(house);
		return { action: "none" };
	}
	if (m.starts >= MAX_STARTS) return { action: "revert", why: `it was started ${m.starts} times and each time exited without reaching up or being stopped` };
	return { action: "none" };
}

/** Counts a start of the written file, once the lock and the port are held: from here this process is the file's start. Returns the count, or 0 when there is no marker for this file. */
export function countStart(house: string): number {
	const m = readMarker(house);
	if (!m || currentSha(house) !== m.written_sha) return 0;
	writeMarker(house, { ...m, starts: m.starts + 1 });
	return m.starts + 1;
}

/**
 * A process that was stopped on purpose (SIGTERM or SIGINT: a kickstart, a logout, a deploy, a restart from the page) after it reached "up" did not
 * fail to start, so its count is taken back. Synchronous, and the first thing a stop does: a stop that is cut short by SIGKILL must still have done it.
 * Only a process that exits without reaching up, or without being stopped (a crash, SIGKILL, power), stays counted.
 */
export function uncountStart(house: string): void {
	const m = readMarker(house);
	if (!m || m.starts < 1 || currentSha(house) !== m.written_sha) return;
	writeMarker(house, { ...m, starts: m.starts - 1 });
}

/**
 * Puts the file bots last started with back, when the marker matches bots.yaml as it is and the previous file is the one the marker names. The
 * failed file is kept as bots.yaml.rejected. false when it does not apply (a hand edit, a missing previous file): the caller then fails as before.
 */
export function revertToPrevious(house: string, why: string, now: Date): boolean {
	const m = readMarker(house);
	if (!m) return false;
	let cur: ReturnType<typeof readYaml>;
	try {
		cur = readYaml(house);
	} catch {
		return false;
	}
	if (cur.sha !== m.written_sha) return false;
	let prev: Buffer | undefined;
	if (m.previous_sha !== ABSENT) {
		try {
			prev = fs.readFileSync(previousPath(house));
		} catch {
			return false;
		}
		if (sha(prev) !== m.previous_sha) return false;
	}
	atomicWrite(rejectedPath(house), cur.text, 0o600);
	if (prev) atomicWrite(yamlPath(house), prev, cur.mode);
	else fs.rmSync(yamlPath(house), { force: true });
	const first = why.split("\n")[0].replace(/^parsing \S*bots\.yaml: /, "").slice(0, 300);
	atomicWrite(revertedPath(house), JSON.stringify({ at: now.toISOString(), why: first, written_sha: m.written_sha, rejected: "bots.yaml.rejected" } satisfies Reverted), 0o600);
	clearMarker(house);
	return true;
}

/** After the minute of uptime: the written file is a good one, so the marker goes. A marker for another file is left alone. */
export function settle(house: string): boolean {
	const m = readMarker(house);
	if (!m || currentSha(house) !== m.written_sha) return false;
	clearMarker(house);
	return true;
}
