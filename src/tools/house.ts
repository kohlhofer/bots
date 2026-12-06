// The house tools, ported from bots.js: messages and memory. Each writes files only, and each is exactly once across a
// crash: what it will write (a message id, a memory line) is memoized, committed, before the write, and the write is
// skipped when it is already there.
import type { Block } from "../block.ts";
import { heldReason, holdNote, KEEPABLE, keepsNotes, recordAutoKept, type HeldWhy } from "../notes.ts";
import type { RunState } from "../docs.ts";
import { recordDecision } from "../decisions.ts";
import { BROWSED_REFUSAL, saveBlock, saveRuleOf } from "./save-rule.ts";
import { holdSave } from "../held-saves.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { formatHits, OPEN_UNKNOWN, pageOpen } from "../recall.ts";
import { checkAttachments } from "../attachments.ts";
import { PERSONA, TOKEN, ulid, type Meta } from "../house.ts";
import { writeAtomic } from "../fsx.ts";
import { checkCron, checkSet, fireId, localSeconds, markNoticed, MAX_ENTRIES, MAX_PER_DAY_TOTAL, readScheduleFile, writeScheduleFile, type Entry } from "../own-schedule.ts";
import { entryText, noticeReceipt, readReceipt, redoSchedule, saveReceipt, type Receipt } from "../receipts.ts";
import { localIso } from "../records.ts";
import { RESERVED } from "../persona.ts";
import { cleanField } from "../problems.ts";
import { logMemoryChange, memoryChange, writeSnapshot, type MemoryChange } from "../memory-log.ts";
import { applyStep, movedSentence, planStep, type ArchiveStep, type Moved } from "../memory-archive.ts";
import { chars, HIDDEN } from "../text.ts";
import { caller, MAX_TEXT, personaOf, text, type ToolEnv } from "./common.ts";
import { problemParams, recordAttempt } from "./problems.ts";
import { agentOf, agentThread } from "../unread.ts";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Test hook for the rerun test: hold after the rewrite is written and logged, before the result is committed. */
const memoryPause = async (context: Context) => {
	if (!process.env.BOTS_TEST_MEMORY_PAUSE) return;
	await new Promise<void>((resolve) => {
		const t = setTimeout(resolve, Number(process.env.BOTS_TEST_MEMORY_PAUSE) * 1000);
		context.abortSignal?.addEventListener("abort", () => (clearTimeout(t), resolve()));
	});
};

/** Writes a message from the calling persona; returns the tool's reply text. Exactly once per call. */
export async function sendMessage(
	env: ToolEnv,
	api: ToolExecutionApi,
	context: Context,
	input: { to: string; text: string; thread?: string; kind: string; attachments?: unknown; surface?: string; block?: Block; beforeWrite?: (meta: Meta) => void },
): Promise<string> {
	const c = await caller(api, context);
	const me = personaOf(c);
	if (!me) return "Not sent: workers cannot message anyone; write your report instead.";
	const to = String(input.to ?? "");
	const body = String(input.text ?? "");
	const { personas, errors } = env.personas();
	if (to === "worker" || to.startsWith("worker:")) return "Not sent: workers take no replies; spawn a new one.";
	const owner = env.house.owner.id;
	if (!(to === owner || PERSONA.test(to)) || (to !== owner && RESERVED.includes(to))) return `Not sent: ${JSON.stringify(to)} is not a persona id or "${owner}" (the owner).`;
	if (to === me) return "Not sent: you cannot message yourself.";
	if (to !== owner && !personas.has(to) && !errors.has(to)) {
		const known = [owner, ...[...personas.keys()].filter((p) => p !== me)].join(", ");
		return `Not sent: no persona named ${to}. Known: ${known}.`;
	}
	if (input.thread !== undefined && input.thread !== null && !TOKEN.test(String(input.thread))) return "Not sent: thread must be a message or thread id.";
	if (!body.trim()) return "Not sent: the text is empty.";
	if (Buffer.byteLength(body) > MAX_TEXT) return `Not sent: the text is over ${MAX_TEXT} bytes.`;
	if (HIDDEN.test(body)) return "Not sent: the text has control or bidi characters.";
	// Checked once and memoized: a rerun sends what the first attempt checked, even if a file moved since.
	let attachments = await api.memo<string[]>("attachments", context);
	if (attachments === undefined) {
		try {
			attachments = await api.memo<string[]>("attachments", checkAttachments(env.house, input.attachments), context);
		} catch (err) {
			return `Not sent: ${(err as Error).message}.`;
		}
	}
	const hop = c.run ? c.run.hop + 1 : env.config.hopLimit;
	const fixed = await api.memo<{ id: string; created: string }>("message", { id: ulid(env.now()), created: new Date(env.now()).toISOString() }, context);
	const replyThread = c.run?.replyThreads[to];
	// A run for an agent's request that asks another persona with no thread of its own asks in the request's thread: the answer comes back in
	// it, and so does what the run then tells the owner (src/unread.ts).
	const agentAsk = c.run?.replyThreads[owner];
	const handOff = to !== owner && !replyThread && agentAsk && agentOf(env.house, me, agentAsk) ? agentAsk : undefined;
	const threadId = input.thread ?? (replyThread && TOKEN.test(replyThread) ? replyThread : (handOff ?? fixed.id));
	const meta: Meta = { id: fixed.id, from: me, to, thread: threadId, hop, created: fixed.created, kind: input.kind };
	// An answer in an agent's thread the owner has not written in is the agent's: it does not count as unread for him.
	const agent = to === owner ? agentThread(env.house, me, threadId) : undefined;
	if (agent) meta.agent_thread = agent;
	// Another persona's message says which run wrote it: a hand-off is found by that, not by when its file was written.
	if (to !== owner && c.run) meta.run = c.run.runId;
	if (attachments.length) meta.attachments = attachments;
	if (input.surface) meta.surface = input.surface;
	if (input.block) meta.block = input.block;
	if (env.house.exists(to, fixed.id)) {
		env.log(`EVENT send-skip ${fixed.id} (already written by an earlier attempt)`);
	} else {
		// Only when the message is not there yet, right before it is written: a surface is made first, so the message never names one that is missing.
		input.beforeWrite?.(meta);
		env.house.write(meta, body);
		env.log(`EVENT sent ${fixed.id} to ${to}`);
		if (to !== owner) env.sent?.(meta);
		if (process.env.BOTS_TEST_SEND_PAUSE) await pause(Number(process.env.BOTS_TEST_SEND_PAUSE) * 1000);
	}
	const files = attachments.length ? ` with ${attachments.length} attachment${attachments.length > 1 ? "s" : ""}` : "";
	const sent = `Sent ${fixed.id} to ${to}${files} (thread ${threadId}, hop ${hop}).`;
	const error = to === owner ? undefined : errors.get(to);
	return error ? `${sent} Warning: ${to} has an error in persona.md: ${error}; the message waits until it loads.` : sent;
}

/**
 * Appends `- <time> <line>` to memory.md once: the line is memoized under `name` first. Then, when memory is over its budget
 * or holds a line past its until date, moves lines to memory.archive.md (src/memory-archive.ts), the move memoized too so a
 * rerun moves and logs it once. Returns what moved.
 */
export async function appendMemory(env: ToolEnv, api: ToolExecutionApi, context: Context, me: string, name: string, line: string): Promise<Moved[]> {
	const entry = await api.memo<string>(name, `- ${new Date(env.now()).toISOString()} ${line}\n`, context);
	const file = path.join(env.house.personaDir(me), "memory.md");
	let old = "";
	try {
		old = fs.readFileSync(file, "utf8");
	} catch {}
	if (!old.includes(entry)) fs.appendFileSync(file, `${old && !old.endsWith("\n") ? "\n" : ""}${entry}`);
	return archiveNow(env, api, context, me, name);
}

/** Moves what must go to memory.archive.md now, memoized under `<name>-archive`. Returns what moved. */
async function archiveNow(env: ToolEnv, api: ToolExecutionApi, context: Context, me: string, name: string): Promise<Moved[]> {
	const step = await api.memo<ArchiveStep | null>(`${name}-archive`, planStep(env.house, me, env.config.memoryChars, env.now()) ?? null, context);
	if (!step) return [];
	const c = await caller(api, context);
	const change = applyStep(env.house, me, step, c.run ? { run: c.run.runId } : {});
	if (change) {
		env.log(`EVENT memory-archived ${me} ${change.before_chars} ${change.after_chars} moved=${step.moved.length}`);
		env.memoryChanged?.(change);
	}
	return step.moved;
}

/**
 * Whether a run may write the persona's memory: `held` is why not (save-rule.ts), and `kept` that the owner's standing keep lets a line
 * in all the same (never for a run that opened a web page). A persona that is not loaded has no rule to read: nothing is held.
 */
function memoryRule(env: ToolEnv, run: RunState | undefined, me: string): { held?: HeldWhy; kept: boolean } {
	const persona = env.personas().personas.get(me);
	const held = persona ? saveBlock(env, run, persona) : undefined;
	return held ? { held, kept: KEEPABLE.includes(held) && keepsNotes(env.house, me) } : { kept: false };
}

/** Appends a line to memory.md; one the standing keep let in (`held`) gets its decision line first and its auto-kept card after, for Undo. */
async function keepLine(env: ToolEnv, api: ToolExecutionApi, context: Context, me: string, run: RunState | undefined, name: string, line: string, held: HeldWhy | undefined): Promise<Moved[]> {
	// The decision log's line goes before the append: a line the standing keep let in is a decision the owner made once, ahead of it.
	if (held) recordDecision(env.house, { kind: "note", source: "held-note", persona: me, run: run?.runId ?? "", op: "memory", outcome: "kept by your standing keep", reason: heldReason(held, env.house.owner.name) }, env.now());
	const moved = await appendMemory(env, api, context, me, name, line);
	if (held) await recordAutoKept(env, api, context, { persona: me, run, line, why: held });
	return moved;
}

export function houseTools(env: ToolEnv) {
	const send = defineTool({
		name: "bots_send",
		description:
			`Send a message to another persona or to ${env.house.owner.id}. To reply, address the sender; the thread of their message is kept unless you give one. attachments are files in work/ (images you made, reports) that go with it; the recipient sees them.`,
		parameters: obj({
			to: str({ description: `A persona id, or ${env.house.owner.id}.` }),
			text: str({ description: "The message, in Markdown." }),
			thread: opt(str({ description: "Optional thread id to continue." })),
			attachments: opt(arr(str(), { description: "Up to 8 file paths in work/, e.g. work/you/images/x.png." })),
		}),
		replay: "safe",
		execute: async (input, api, context) => text(await sendMessage(env, api, context, { ...input, kind: "message" })),
	});

	const remember = defineTool({
		name: "bots_remember",
		description: `Append one note to your memory.md. It is shown to you whenever your conversation starts over or is summarized. End a note that holds only for a while with until YYYY-MM-DD. When the note fixes something ${env.house.owner.name} corrected, you may give problem, why and expect too, as with bots_skill_save.`,
		parameters: obj({ note: str({ description: "One line worth keeping." }), ...problemParams }),
		replay: "safe",
		execute: async ({ note, problem, why, expect }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not saved: workers have no memory.");
			if (HIDDEN.test(String(note ?? ""))) return text("Not saved: the note has control or bidi characters.");
			const line = String(note ?? "").replace(/\s*\n\s*/g, " ").trim();
			if (!line) return text("Not saved: the note is empty.");
			if (Buffer.byteLength(line) > 4096) return text("Not saved: keep a note under 4 KB.");
			// A run that may not write memory itself holds the note for the owner's Keep, unless his standing keep lets it in; a problem a
			// held note names is not recorded.
			const rule = memoryRule(env, c.run, me);
			if (rule.held && !rule.kept) return text(await holdNote(env, api, context, { persona: me, run: c.run, line, why: rule.held }));
			const moved = await keepLine(env, api, context, me, c.run, "line", line, rule.held);
			const sentence = await recordAttempt(env, api, context, me, c, { problem, why, expect }, { tool: "bots_remember", line: cleanField(line) }, false);
			const archived = moved.length ? ` ${movedSentence(moved, env.config.memoryChars)}` : "";
			return text(`Saved to memory.${archived}${sentence ? ` ${sentence}` : ""}`);
		},
	});

	const recall = defineTool({
		name: "recall",
		description:
			"Search what you may know: your memory and earlier memory, your skills, messages you sent or received, the text files in work/, and your past runs: their summaries and what was said and done in them. Word search, and by meaning too where the house has embeddings: use the words the thing would contain, a name, a term, a number. Returns the best hits with where each is from and an open id; open reads one in full.",
		parameters: obj({
			query: opt(str({ description: "Words to look for." })),
			scope: opt(oneOf(["all", "memory", "skills", "messages", "work", "runs"] as const, { description: "Only one kind of source. Default all." })),
			open: opt(str({ description: "A hit's open id, instead of a query." })),
			thread: opt(bool({ description: "With open on a message: its thread too." })),
			from: opt(int({ minimum: 0, description: "With open: the byte a cut says to read on from." })),
		}),
		replay: "safe",
		execute: async ({ query, scope, open, thread, from }, api, context) => {
			const me = personaOf(await caller(api, context));
			if (!me) return text("Not searched: workers have no memory or messages; read work/ with list_files and read_file.");
			const id = String(open ?? "").trim();
			if (id) {
				const found = env.recall.open(id, me, { thread: thread === true });
				return text(found === undefined ? OPEN_UNKNOWN : pageOpen(found, Number(from ?? 0)));
			}
			const q = String(query ?? "").trim();
			if (!q) return text("Not searched: the query is empty.");
			const source = scope && scope !== "all" ? ({ memory: "memory", skills: "skill", messages: "message", work: "work", runs: "run" } as const)[scope] : undefined;
			return text(formatHits(q, await env.recall.find(q.slice(0, 500), me, { source, limit: 8 })));
		},
	});

	return { send, remember, recall };
}

const seenToken = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** The persona's schedule.json; throws when it exists but cannot be read as one. */
/** After a schedule change: the owner is not told again by the sweep, and the receipt's line goes to the persona's chat. */
function scheduleReceipt(env: ToolEnv, r: Receipt, entry: Entry | undefined): void {
	try {
		markNoticed(env.house.runsDir(), r.persona, r.name, entry);
		noticeReceipt(env.house, r);
		env.receipt?.(r);
	} catch (err) {
		env.log(`WARN receipt: the notice of ${r.id} was not written: ${(err as Error).message}`);
	}
}

/** The rerun of a schedule change whose receipt was written: the change made again, and its notice. */
function redone(env: ToolEnv, r: Receipt, verb: string): string {
	try {
		redoSchedule(env.house, r);
	} catch (err) {
		return `Not ${verb === "Set" ? "set" : "removed"}: schedule.json is unreadable (${(err as Error).message}); it was left as it is.`;
	}
	scheduleReceipt(env, r, r.after === null ? undefined : (JSON.parse(r.after) as Entry));
	return `${verb} ${r.name}.`;
}

/** Drops one-time entries whose time passed and whose fire is already written. */
function prune(env: ToolEnv, me: string, entries: Entry[], now: number): Entry[] {
	return entries.filter((e) => e.kind !== "once" || !(Date.parse(e.at) <= now) || !env.house.exists(me, fireId({ id: e.id, due: Date.parse(e.at) })));
}
/** Whether two entries fire the same and say the same, whatever their stamps. */
const sameEntry = (a: Entry, b: Entry) => entryText({ ...a, created: "", updated: "" }) === entryText({ ...b, created: "", updated: "" });
const whenText = (e: Entry) => (e.kind === "cron" ? e.cron : e.at);
const describeSet = (e: Entry) => (e.kind === "cron" ? `recurring, cron ${e.cron}` : `one-time at ${e.at}`);

/** Runs `fn` once per call: its result is memoized after it ran, and a rerun after a crash returns it. */
async function once(api: ToolExecutionApi, context: Context, fn: () => Promise<string> | string): Promise<string> {
	const done = await api.memo<string>("result", context);
	if (done !== undefined) return done;
	const out = await fn();
	return api.memo<string>("result", out, context);
}

export function moreHouseTools(env: ToolEnv) {
	const ask = defineTool({
		name: "bots_ask",
		description:
			`Ask ${env.house.owner.id} a question that needs a decision. End your turn after asking; the answer arrives as a new message in a later run, and the question is kept in your memory.`,
		parameters: obj({ question: str({ description: "The question, with what you need decided." }) }),
		replay: "safe",
		execute: async ({ question }, api, context) => {
			const out = await sendMessage(env, api, context, { to: env.house.owner.id, text: question, kind: "question" });
			if (!out.startsWith("Sent")) return text(out);
			const c = await caller(api, context);
			const me = personaOf(c)!;
			// The answer comes to a fresh run, which remembers only memory.md. A run that may not save (save-rule.ts, as for bots_remember)
			// keeps no line there, its text would reach every later run, unless the owner's standing keep lets it in, as it would a note. No
			// note is held, since the question itself is in front of the owner.
			const rule = memoryRule(env, c.run, me);
			const kept = env.personas().personas.has(me) && (!rule.held || rule.kept);
			if (kept) await keepLine(env, api, context, me, c.run, "asked", `asked ${env.house.owner.name}: ${String(question).replace(/\s*\n\s*/g, " ").trim()}`, rule.held);
			return text(`${out}${kept ? "" : " This run may not save, so the question is not kept in your memory."} End your turn now; the answer will come as a new message.`);
		},
	});

	const rewrite = defineTool({
		name: "bots_rewrite_memory",
		description:
			"Replace your whole memory.md with new content, to tidy, merge or shorten your notes. Give everything you want to keep; anything left out is gone from your later runs. When your memory is longer than the prompt shows, the first call is refused and returns all of it with a seen token; call again with the rewrite and that token as seen.",
		parameters: obj({
			content: str({ description: "The complete new memory, in Markdown." }),
			seen: opt(str({ description: "Only after a refusal: the seen token it gave you." })),
		}),
		replay: "safe",
		execute: async ({ content, seen }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not saved: workers have no memory.");
			let body = String(content ?? "");
			if (!body.trim()) return text("Not saved: the content is empty.");
			if (HIDDEN.test(body)) return text("Not saved: the content has control or bidi characters.");
			if (!body.endsWith("\n")) body += "\n";
			const max = env.config.memoryChars;
			const file = path.join(env.house.personaDir(me), "memory.md");
			const exists = fs.existsSync(file);
			// The file as it was before this call: memoized, so a rerun after a crash keeps the backup of the old notes.
			const old = await api.memo<string>("old", exists ? fs.readFileSync(file, "utf8") : "", context);
			// The prompt shows only the last memory_chars characters: a rewrite from that tail alone would drop the rest
			// without the persona ever having seen it. The token says it saw all of this very file.
			if (chars(old) > max && String(seen ?? "") !== seenToken(old))
				return text(
					`Not saved. Your memory is longer than the prompt shows. Here is all of it; rewrite with everything you want to keep, under ${max} characters, and call again with seen: "${seenToken(old)}".\n\n${old}`,
				);
			if (chars(body) > max) return text(`Not saved: the content is ${chars(body)} characters; keep it under ${max} so all of it shows in your next run.`);
			// One plan, memoized: a rerun after a crash logs the change once and keeps its one snapshot.
			const plan = await api.memo<{ id: string; at: string; text: string; change: MemoryChange | null }>(
				"memory",
				(() => {
					const id = `mem_${ulid(env.now())}`;
					const taskOpen = (t: string) => env.openWork(t);
					const change = body === old ? null : memoryChange(env.house, { id, at: new Date(env.now()).toISOString(), persona: me, ...(c.run ? { run: c.run.runId } : {}), review: c.run?.triggers.includes("reflect") === true, old, next: body, now: env.now(), taskOpen });
					return { id, at: new Date(env.now()).toISOString(), text: body, change };
				})(),
				context,
			);
			if (plan.text !== old) {
				if (old) writeSnapshot(env.house, me, plan.id, old, env.now());
				if (exists || old) writeAtomic(path.join(env.house.personaDir(me), "memory.prev.md"), old);
				writeAtomic(file, plan.text);
				if (plan.change && logMemoryChange(env.house, plan.change)) {
					env.log(`EVENT memory-rewritten ${me} ${plan.change.before_chars} ${plan.change.after_chars} dropped=${plan.change.dropped_total ?? plan.change.dropped.length}`);
					env.memoryChanged?.(plan.change);
				}
				await memoryPause(context);
			}
			// A line past its until date that the rewrite kept moves to the archive at once.
			const moved = await archiveNow(env, api, context, me, "memory");
			return text(`Memory replaced (${chars(body)} characters).${moved.length ? ` ${movedSentence(moved, max)}` : ""}`);
		},
	});

	const scheduleSet = defineTool({
		name: "bots_schedule_set",
		description:
			"Set one of your own schedules. when is either a cron expression with 5 fields (minute hour day month weekday, for example 0 9 * * 1 for Mondays at 09:00; at most 4 fires a day) or a local time YYYY-MM-DD HH:MM for a one-time reminder. When it fires you get the note as a message. Setting an id you already have replaces it.",
		parameters: obj({
			id: str({ description: "A short name: a-z, 0-9, _ and -." }),
			note: str({ description: "What to do when it fires, one line." }),
			when: str({ description: "0 9 * * 1, or 2026-11-07 09:00." }),
		}),
		replay: "safe",
		execute: async ({ id, note, when }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not set: workers have no schedules.");
			const now = await api.memo<number>("now", env.now(), context);
			const rid = await api.memo<string>("receipt", `sched_${ulid(now)}`, context);
			return text(
				await once(api, context, () => {
					// A rerun after a crash between the receipt and the result: the receipt holds the change, which is made again exactly.
					const done = readReceipt(env.house, rid);
					if (done) return redone(env, done, "Set");
					const checked = checkSet(id, note, when, new Date(now));
					if ("error" in checked) return `Not set: ${checked.error}.`;
					const file = path.join(env.house.personaDir(me), "schedule.json");
					let data;
					try {
						data = readScheduleFile(file);
					} catch (err) {
						return `Not set: schedule.json is unreadable (${(err as Error).message}); it was left as it is.`;
					}
					const entries = prune(env, me, data.entries, now);
					const old = entries.find((e) => e.id === checked.entry.id);
					const others = entries.filter((e) => e.id !== checked.entry.id);
					if (others.length >= MAX_ENTRIES) return `Not set: you have ${MAX_ENTRIES} entries; remove one first (${others.map((e) => e.id).join(", ")}).`;
					const total = others.reduce((n, e) => {
						if (e.kind !== "cron") return n;
						const c = checkCron(String(e.cron ?? ""));
						return n + ("fires" in c ? c.fires : 0);
					}, checked.fires);
					if (total > MAX_PER_DAY_TOTAL) return `Not set: your recurring entries would fire ${total} times a day; at most ${MAX_PER_DAY_TOTAL} in all.`;
					const stamp = localSeconds(new Date(now));
					const entry = { ...checked.entry, created: old?.created ?? stamp, updated: stamp } as Entry;
					const next = old ? entries.map((e) => (e.id === entry.id ? entry : e)) : [...entries, entry];
					const r: Receipt = { id: rid, at: localIso(now), persona: me, ...(c.run ? { run: c.run.runId } : {}), what: "schedule", name: entry.id, action: old ? "changed" : "set", before: entryText(old), after: entryText(entry) };
					// A run that may not save holds the change for the owner's Keep (src/held-saves.ts) and writes nothing.
					const held = saveRuleOf(env, c.run, me);
					if (held === "browsed") return BROWSED_REFUSAL;
					if (held) return old && sameEntry(old, entry) ? `Set ${entry.id}: ${describeSet(entry)}, as it was.` : holdSave(env, api, context, { persona: me, run: c.run, what: "schedule", name: entry.id, action: r.action, before: r.before, after: r.after, why: held });
					if (r.before === r.after) {
						writeScheduleFile(file, next);
						return `Set ${entry.id}: ${describeSet(entry)}, as it was. Its note comes back to you as a message when it fires.`;
					}
					// The receipt first, so a crash before the write is made good by the rerun; its notice once the change is made.
					saveReceipt(env.house, r);
					writeScheduleFile(file, next);
					scheduleReceipt(env, r, entry);
					const replaced = old ? ` (replaced: ${whenText(old)} — ${old.note})` : "";
					return `Set ${entry.id}: ${describeSet(entry)}${replaced}. Its note comes back to you as a message when it fires.`;
				}),
			);
		},
	});

	const scheduleRemove = defineTool({
		name: "bots_schedule_remove",
		description: "Remove one of your own schedules by its id.",
		parameters: obj({ id: str({ description: "The id of the schedule." }) }),
		replay: "safe",
		execute: async ({ id }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not removed: workers have no schedules.");
			const now = await api.memo<number>("now", env.now(), context);
			const rid = await api.memo<string>("receipt", `sched_${ulid(now)}`, context);
			return text(
				await once(api, context, () => {
					const done = readReceipt(env.house, rid);
					if (done) return redone(env, done, "Removed");
					const file = path.join(env.house.personaDir(me), "schedule.json");
					let data;
					try {
						data = readScheduleFile(file);
					} catch (err) {
						return `Not removed: schedule.json is unreadable (${(err as Error).message}); it was left as it is.`;
					}
					const entries = prune(env, me, data.entries, now);
					const old = entries.find((e) => e.id === id);
					if (!old) return entries.length ? `Not removed: no schedule ${id}. Yours: ${entries.map((e) => e.id).join(", ")}.` : "Not removed: you have no schedules.";
					const r: Receipt = { id: rid, at: localIso(now), persona: me, ...(c.run ? { run: c.run.runId } : {}), what: "schedule", name: old.id, action: "removed", before: entryText(old), after: null };
					const held = saveRuleOf(env, c.run, me);
					if (held === "browsed") return BROWSED_REFUSAL;
					if (held) return holdSave(env, api, context, { persona: me, run: c.run, what: "schedule", name: old.id, action: "removed", before: r.before, after: null, why: held });
					saveReceipt(env.house, r);
					writeScheduleFile(file, entries.filter((e) => e.id !== id));
					scheduleReceipt(env, r, undefined);
					return `Removed ${id}.`;
				}),
			);
		},
	});

	return { ask, rewrite, scheduleSet, scheduleRemove };
}
