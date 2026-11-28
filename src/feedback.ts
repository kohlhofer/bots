// The owner's feedback on a persona's replies, runs/feedback.jsonl: one line per Good or Not right. Not right also sends
// the persona a message (kind feedback) in the reply's thread; the weekly reflection reads the week's lines.
import fs from "node:fs";
import path from "node:path";
import type { House } from "./house.ts";
import { appendLine } from "./memory-log.ts";
import { localShort } from "./own-schedule.ts";
import { truncateBytes } from "./text.ts";
import { cap, type Owner } from "./owner.ts";

export type Verdict = "good" | "wrong";
export type FeedbackLine = {
	at: string;
	persona: string;
	/** The reply the feedback is on, and its thread. */
	message: string;
	thread: string;
	verdict: Verdict;
	/** The start of the reply. */
	excerpt: string;
	/** Not right: what the owner said it should have done, and the feedback message sent to the persona. */
	note?: string;
	feedback?: string;
	/** The run of the persona that wrote the reply, and the reply's time, resolved when the line was written; older lines have neither. */
	run?: string;
	reply_at?: string;
};

/** How much of the reply a feedback message quotes and a log line keeps. */
export const EXCERPT_BYTES = 600;
export const MAX_NOTE = 4096;

export const feedbackFile = (house: House) => path.join(house.runsDir(), "feedback.jsonl");

/** The start of a reply, on a line boundary when one is near. */
export function excerpt(body: string, max = EXCERPT_BYTES): string {
	const t = body.trim();
	if (Buffer.byteLength(t) <= max) return t;
	const cut = truncateBytes(t, max);
	const nl = cut.lastIndexOf("\n");
	return `${(nl > max / 2 ? cut.slice(0, nl) : cut).trimEnd()} …`;
}

/** Every line, oldest first, optionally one persona's and since a time (epoch ms). */
export function readFeedback(house: House, persona?: string, since?: number): FeedbackLine[] {
	let text = "";
	try {
		text = fs.readFileSync(feedbackFile(house), "utf8");
	} catch {
		return [];
	}
	const out: FeedbackLine[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const f = JSON.parse(line) as FeedbackLine;
			if (typeof f?.persona !== "string" || typeof f.message !== "string") continue;
			if (persona !== undefined && f.persona !== persona) continue;
			if (since !== undefined && !(Date.parse(f.at) >= since)) continue;
			out.push(f);
		} catch {}
	}
	return out;
}

export function appendFeedback(house: House, line: FeedbackLine): void {
	fs.mkdirSync(house.runsDir(), { recursive: true });
	appendLine(feedbackFile(house), `${JSON.stringify(line)}\n`);
}

/** The body of the message a Not right sends: the start of the reply, quoted, and the owner's note. */
export function feedbackBody(reply: { id: string; created: string; body: string }, note: string | undefined, owner: Owner): string {
	const when = Date.parse(reply.created);
	const head = `Not right: your message ${reply.id}${Number.isNaN(when) ? "" : ` of ${localShort(when)}`}, which began:`;
	const quoted = excerpt(reply.body)
		.split("\n")
		.map((l) => (l ? `> ${l}` : ">"))
		.join("\n");
	const tail = note?.trim() ? `What it should have done:\n\n${note.trim()}` : `${cap(owner.name)} gave no note.`;
	return `${head}\n\n${quoted}\n\n${tail}\n`;
}
