// The owner's words a browser step may run on (src/browser-check.ts): his messages of this run, read from files, and persona.md as
// standing, with the rules a quote of them must meet.
import fs from "node:fs";
import path from "node:path";
import { readGoal } from "./goals.ts";
import type { House } from "./house.ts";
import { readLimit } from "./limits.ts";
import { sha256, stamp } from "./text.ts";

export const STANDING_MAX = 8 * 1024;
export const MESSAGE_MAX = 4000;
const CONTEXT_MS = 24 * 60 * 60_000;
const CONTEXT_FILES = 200;
const CONTEXT_MESSAGES = 4;
export const SAID_MAX = 2048;

const cut = (t: string, max: number, mark = " [cut]") => (t.length > max ? `${t.slice(0, max)}${mark}` : t);

export type Entry = { id: string; at: string; text: string; canAuthorize: boolean; /** When the message was written, epoch ms: not shown to the checker. */ ms?: number };
export type Words = {
	/** His messages of this run (canAuthorize), then earlier ones and a Continue's originals (context only). */
	alex: Entry[];
	standing?: Entry;
	goal?: Entry;
	said?: string;
	/** Changes when his words in this run do: the messages and steers that count, and persona.md. */
	revision: string;
	/** His newest authorizing message. */
	newest?: Entry & { ms: number };
	/** That message is only a yes or a no. */
	bare: boolean;
	/** Whether anything he or persona.md wrote counts at all. */
	any: boolean;
};

/** NFKC, lower case, curly quotes made straight, whitespace collapsed. */
export const plain = (s: string): string =>
	s
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[‘’‚‛′]/g, "'")
		.replace(/[“”„‟″]/g, '"')
		.replace(/\s+/g, " ")
		.trim();
/** The quote as it is looked for: plain, without quotes around it or punctuation at its end. */
export const norm = (s: string): string => plain(s).replace(/^["']+/, "").replace(/["'.,;:!?…\s]+$/u, "");
const wordsOf = (s: string): number => (s ? s.split(" ").length : 0);

/** A quote is verified when it occurs verbatim in the entry (as `plain` reads both), and is at least 4 words or the entry's whole text. */
export function verifyQuote(quote: string, entry: Entry): boolean {
	const q = norm(quote);
	return q !== "" && norm(entry.text).includes(q) && (wordsOf(q) >= 4 || q === norm(entry.text));
}

const BARE = new Set(["yes", "yeah", "yep", "y", "ok", "okay", "sure", "fine", "go", "ahead", "do", "it", "please", "no", "nope", "don't", "dont", "stop"]);
/** Only a reaction: emoji alone, or at most 4 words all from the list of a yes, a no and a go-ahead. */
export function isBare(text: string): boolean {
	const t = plain(text);
	if (t === "" || /^[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️\s]+$/u.test(t)) return true;
	const words = t.replace(/[^\p{L}\p{N}'\s]/gu, " ").split(/\s+/).filter(Boolean);
	return words.length > 0 && words.length <= 4 && words.every((w) => BARE.has(w));
}

/** Whether the quote occurs in any of the strings the step carries: a value the page or the persona put there cannot stand in for his words. */
export function echoed(quote: string, strings: string[]): boolean {
	const q = norm(quote);
	return q !== "" && strings.some((s) => plain(s).includes(q));
}

export type RunLike = { messages: readonly string[]; steers?: readonly { message: string }[]; goal?: { id: string; round: number }; continues?: string };

/** The newest files of a persona's done/ folder, read: at most CONTEXT_FILES. The ids of the runtime's own messages (an answer on a surface, a failure notice, a load error) have a dash or an underscore and sort after every message's, so they are left out of the count: two hundred of them must not leave no context. */
function recent(house: House, who: string) {
	let names: string[] = [];
	try {
		names = fs.readdirSync(path.join(house.inbox(who), "done")).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)).filter((n) => !/[-_]/.test(n)).sort().reverse().slice(0, CONTEXT_FILES);
	} catch {}
	return house.readDone(who, names);
}

/**
 * The owner's words, read from files and never from the transcript: his messages of this run (its batch and the steers placed in it), and
 * persona.md as standing, authorize. Earlier messages of the thread, the goal's text after round 1 and the originals of a Continue are
 * context only. Never read: other personas' messages, schedule fires and their notes, tasks, feedback, tool results, page text.
 */
export function ownerWords(house: House, persona: { id: string; body: string }, run: RunLike, now: number): Words {
	const wanted = [...new Set([...run.messages, ...(run.steers ?? []).map((s) => s.message)])];
	const inbox = house.scan(persona.id).messages;
	const got = new Map(house.readDone(persona.id, wanted).map((m) => [m.meta.id, m] as const));
	for (const m of inbox) if (wanted.includes(m.meta.id) && !got.has(m.meta.id)) got.set(m.meta.id, m);
	const ok = (m: { meta: { from: string; kind?: string } }) => m.meta.from === house.owner.id && m.meta.kind !== "feedback";
	const mine = [...got.values()].filter(ok).sort((a, b) => (a.meta.id < b.meta.id ? -1 : 1));
	const entry = (m: (typeof mine)[number], canAuthorize: boolean, prefix = "m"): Entry => ({ id: `${prefix}:${m.meta.id}`, at: stamp(Date.parse(m.meta.created)), ms: Date.parse(m.meta.created), text: cut(m.body.trim(), MESSAGE_MAX), canAuthorize });
	const alex = mine.map((m) => entry(m, true));
	const last = mine[mine.length - 1];
	const newest = last ? { ...entry(last, true), ms: Date.parse(last.meta.created) } : undefined;
	if (last) {
		// Earlier messages of the same thread in the last day, newest first.
		const have = new Set(mine.map((m) => m.meta.id));
		const earlier = recent(house, persona.id)
			.filter((m) => ok(m) && !have.has(m.meta.id) && m.meta.thread === last.meta.thread && m.meta.id < last.meta.id && now - Date.parse(m.meta.created) <= CONTEXT_MS)
			.slice(0, CONTEXT_MESSAGES);
		alex.push(...earlier.map((m) => entry(m, false, "c")));
	}
	// The originals of a Continue or a Retry: the run's own messages hold only what was steered into it.
	const card = run.continues ? readLimit(house, run.continues)?.card : undefined;
	if (card?.kind === "continue") {
		const have = new Set(alex.map((e) => e.id.slice(2)));
		for (const m of house.readDone(persona.id, card.messages).filter(ok).filter((m) => !have.has(m.meta.id)).slice(-CONTEXT_MESSAGES)) alex.push(entry(m, false, "c"));
	}
	let said: string | undefined;
	if (last) {
		const ids = new Set<string>();
		const theirs = [...house.scan(house.owner.id).messages, ...recent(house, house.owner.id)].filter((m) => {
			if (ids.has(m.meta.id)) return false;
			ids.add(m.meta.id);
			return m.meta.from === persona.id && m.meta.thread === last.meta.thread && m.meta.id < last.meta.id;
		});
		const best = theirs.sort((a, b) => (a.meta.id < b.meta.id ? 1 : -1))[0];
		if (best) said = cut(best.body.trim(), SAID_MAX);
	}
	const body = persona.body.trim();
	const standing: Entry | undefined = body ? { id: "standing", at: "", text: cut(body, STANDING_MAX, " [cut: persona.md is longer]"), canAuthorize: true } : undefined;
	let goal: Entry | undefined;
	if (run.goal && run.goal.round > 1) {
		const g = readGoal(house, persona.id);
		if (g && g.id === run.goal.id) goal = { id: "goal", at: "", text: cut(g.text, MESSAGE_MAX), canAuthorize: false };
	}
	return {
		alex,
		...(standing ? { standing } : {}),
		...(goal ? { goal } : {}),
		...(said !== undefined ? { said } : {}),
		revision: sha256(`${mine.map((m) => m.meta.id).join(",")}|${standing?.text ?? ""}`).slice(0, 12),
		...(newest ? { newest } : {}),
		bare: newest ? isBare(newest.text) : false,
		any: mine.length > 0 || standing !== undefined,
	};
}
