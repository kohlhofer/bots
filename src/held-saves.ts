// Held saves: a persona's change to its own skills or schedule from a run that may not save itself (save-rule.ts) waits on the Approvals
// page, as a held note does (src/notes.ts). A skill is standing instruction and a schedule decides when the persona runs, so the card shows
// exactly what would change (the skill's text or its diff, the entry before and after) and only the owner's Keep makes the change. The
// owner's standing keep for notes does not cover these: each one asks. A run that opened a web page is still refused outright, as before
// (src/tools/index.ts): only its notes are held. Files are the truth: runs/proposals/saves/pending/<id>.json, an answered one in done/.
import fs from "node:fs";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { askedLine, isOrigin, isStr, readCardFile } from "./approval.ts";
import type { CardKind } from "./cards.ts";
import { recordDecision } from "./decisions.ts";
import type { RunState } from "./docs.ts";
import { writeAtomic } from "./fsx.ts";
import type { Origin } from "./gate.ts";
import { ulid, type House } from "./house.ts";
import { heldReason, type HeldWhy } from "./notes.ts";
import { checkCron, describe, MAX_ENTRIES, MAX_PER_DAY_TOTAL, readScheduleFile, type Entry } from "./own-schedule.ts";
import { dropAnswered } from "./pending-cards.ts";
import { entryText, redoSchedule, type Receipt } from "./receipts.ts";
import { localIso } from "./records.ts";
import { listSkills, logChange, MAX_SKILLS, removeArchived, removeSkill, skillDiff, skillsDir, skillText, type SkillChange } from "./skills.ts";
import { escapeControls, isObj, sha256 } from "./text.ts";

/** Held saves waiting per persona: past this, a change is not held and the persona is told to wait. */
export const MAX_HELD_SAVES = 10;

export type SaveCard = {
	id: string;
	persona: string;
	run: string;
	what: "skill" | "schedule";
	/** The skill's name, or the schedule entry's id. */
	name: string;
	action: Receipt["action"];
	/** The skill file's text, or the entry as canonical JSON, as the run saw it; null when there was none. Keep checks it is still so. */
	before: string | null;
	/** What Keep puts there; null for a deletion or a removal. */
	after: string | null;
	why: HeldWhy;
	origin: Origin;
	hash: string;
	asked_at: string;
	decision?: string;
	decided_at?: string;
};

const ACTIONS = ["created", "updated", "deleted", "set", "changed", "removed"];
const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "saves", "pending"), done: path.join(house.runsDir(), "proposals", "saves", "done") });
export const saveHash = (c: Pick<SaveCard, "id" | "persona" | "what" | "name" | "before" | "after">) => sha256(JSON.stringify([c.id, c.persona, c.what, c.name, c.before, c.after]));
const nullStr = (v: unknown) => v === null || isStr(v);

export function isSaveCard(c: unknown): c is SaveCard {
	return (
		isObj(c) &&
		["id", "persona", "run", "name", "hash", "asked_at"].every((k) => isStr(c[k])) &&
		(c.what === "skill" || c.what === "schedule") &&
		ACTIONS.includes(c.action as string) &&
		nullStr(c.before) &&
		nullStr(c.after) &&
		["browsed", "tainted", "untrusted"].includes(c.why as string) &&
		isOrigin(c.origin)
	);
}

function readDir(dir: string): SaveCard[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	return names
		.sort()
		.filter((n) => !n.startsWith(".") && n.endsWith(".json"))
		.flatMap((n) => readCardFile(path.join(dir, n), n.slice(0, -5), isSaveCard, "a held save") ?? []);
}

export function readPendingSaves(house: House): SaveCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readSave(house: House, id: string): { card: SaveCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isSaveCard, "a held save");
		if (card) return { card, done };
	}
	return undefined;
}

/** A skill's text, or a schedule entry without the stamps a set gives it each time, so the same change asked twice is held once. */
const unstamped = (what: SaveCard["what"], t: string | null) => {
	if (t === null || what === "skill") return t;
	const { created: _c, updated: _u, ...rest } = JSON.parse(t) as Record<string, unknown>;
	return JSON.stringify(rest);
};
const thing = (c: Pick<SaveCard, "what" | "name">) => (c.what === "skill" ? `skill ${c.name}` : `schedule ${c.name}`);
const decide = (house: House, c: Pick<SaveCard, "id" | "persona" | "run" | "why" | "what" | "name">, kind: "card" | "answered", outcome: string, now: number, by?: string) =>
	recordDecision(house, { kind, source: "card", persona: c.persona, run: c.run, op: `own ${thing(c)}`, outcome, reason: heldReason(c.why, house.owner.name), card: c.id, ...(by ? { by } : {}) }, now);

/** What the persona is told for a held change: that it is not made yet, and not to make it again. */
const heldText = (owner: string, why: HeldWhy, c: Pick<SaveCard, "what" | "name">) =>
	`Held for ${owner}: ${why === "tainted" ? "this run read text from outside" : `${owner} did not start this run alone`}, so the change to your ${thing(c)} waits on ${owner}'s Approvals page and is made only if ${owner} keeps it. Do not make it again, and do not count on it until then.`;

export type HoldSaveEnv = { house: House; now(): number; log(line: string): void; saveAdded?(c: SaveCard): void };
export type HoldSaveReq = { persona: string; run: RunState | undefined; what: SaveCard["what"]; name: string; action: SaveCard["action"]; before: string | null; after: string | null; why: HeldWhy };

/** Holds a change for the owner, once across a crash (the id is memoized). Returns what the model is told. */
export async function holdSave(env: HoldSaveEnv, api: Pick<ToolExecutionApi, "memo">, context: Context, req: HoldSaveReq): Promise<string> {
	const owner = env.house.owner.name;
	const fixed = await api.memo<{ id: string; asked_at: string }>("held-save", { id: `save_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
	if (readSave(env.house, fixed.id)) return heldText(owner, req.why, req);
	const pending = readPendingSaves(env.house).filter((c) => c.persona === req.persona);
	if (pending.some((c) => c.what === req.what && c.name === req.name && c.before === req.before && unstamped(c.what, c.after) === unstamped(req.what, req.after))) return heldText(owner, req.why, req);
	if (pending.length >= MAX_HELD_SAVES) {
		recordDecision(env.house, { kind: "refused", source: "card", persona: req.persona, run: req.run?.runId ?? "", op: `own ${thing(req)}`, reason: `${MAX_HELD_SAVES} changes already wait` }, env.now());
		return `Not saved: ${MAX_HELD_SAVES} of your skill and schedule changes already wait for ${owner}. Say what you would change in your answer instead.`;
	}
	const card: SaveCard = {
		id: fixed.id,
		persona: req.persona,
		run: req.run?.runId ?? "",
		what: req.what,
		name: req.name,
		action: req.action,
		before: req.before,
		after: req.after,
		why: req.why,
		origin: req.run?.origin ?? { from: "bots", hop: 0, quote: "(no run on record)" },
		hash: "",
		asked_at: fixed.asked_at,
	};
	card.hash = saveHash(card);
	writeAtomic(path.join(dirs(env.house).pending, `${card.id}.json`), JSON.stringify(card, null, 2));
	decide(env.house, card, "card", "held for you", env.now());
	env.log(`EVENT save-held ${card.id} ${req.persona} ${req.what} ${req.name} ${req.why}`);
	env.saveAdded?.(card);
	return heldText(owner, req.why, req);
}

/** A schedule entry as one line: when, and its note. */
const entryLine = (text: string | null) => {
	if (text === null) return null;
	const e = JSON.parse(text) as Entry;
	return `${describe(e)}: ${escapeControls(e.note)}`;
};

/** The approvals list entry: the change as the owner reads it, the skill's text and diff or the entry before and after. */
export const saveJson = (c: SaveCard, name: (id: string) => string, ownerId: string) => ({
	kind: "save",
	id: c.id,
	persona: c.persona,
	run: c.run,
	what: c.what,
	name: c.name,
	action: c.action,
	why: c.why,
	asked: askedLine(c.origin, name, ownerId),
	origin: { ...c.origin, quote: escapeControls(c.origin.quote) },
	hash: c.hash,
	asked_at: c.asked_at,
	...(c.what === "skill"
		? { text: escapeControls(c.after ?? c.before ?? ""), diff: escapeControls(skillDiff(c.before ?? "", c.after ?? "")) }
		: { was: entryLine(c.before), will: entryLine(c.after) }),
});

/** What is there now, in the card's terms; undefined when schedule.json cannot be read. */
function current(house: House, c: SaveCard): string | null | undefined {
	if (c.what === "skill") return skillText(house, c.persona, c.name) ?? null;
	try {
		return entryText(readScheduleFile(path.join(house.personaDir(c.persona), "schedule.json")).entries.find((e) => e.id === c.name));
	} catch {
		return undefined;
	}
}

/** Why the change cannot be made now though it is still what was held: no room for it. The card stays, so the owner can make room. */
function noRoom(house: House, c: SaveCard): string | undefined {
	if (c.after === null) return undefined;
	if (c.what === "skill") return c.before === null && listSkills(house, c.persona).length >= MAX_SKILLS ? `${c.persona} has ${MAX_SKILLS} skills; delete one first` : undefined;
	const e = JSON.parse(c.after) as Entry;
	const others = readScheduleFile(path.join(house.personaDir(c.persona), "schedule.json")).entries.filter((x) => x.id !== c.name);
	if (others.length >= MAX_ENTRIES) return `${c.persona} has ${MAX_ENTRIES} schedules; remove one first`;
	const fires = (x: Entry) => {
		if (x.kind !== "cron") return 0;
		const k = checkCron(String(x.cron ?? ""));
		return "fires" in k ? k.fires : 0;
	};
	const total = others.reduce((n, x) => n + fires(x), fires(e));
	return total > MAX_PER_DAY_TOTAL ? `${c.persona}'s recurring schedules would fire ${total} times a day; at most ${MAX_PER_DAY_TOTAL} in all` : undefined;
}

export type SaveEnv = { house: House; now(): number; log(line: string): void; changed?(c: SaveCard): void; skillChanged?(c: SkillChange): void };

/**
 * Keep makes the change, only while the skill or entry is still as the run saw it; Drop ends the card. A Keep that finds the change already
 * made (a crash after the write, before the card moved to done/) only finishes the card, so a change is never made twice. Nothing is told to
 * the persona: its next run sees the skill or schedule as it is.
 */
export function answerSave(env: SaveEnv, id: string, decision: string, body: Record<string, unknown>): { status: number; body: unknown } {
	const found = readSave(env.house, id);
	if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
	const c = found.card;
	if (decision !== "once") {
		decide(env.house, c, "answered", "discarded", env.now(), env.house.owner.id);
		env.log(`EVENT save-dropped ${c.id} ${c.persona}`);
		return finish(env, c, "dropped", { status: 200, body: { ok: true } });
	}
	if (body.hash !== c.hash) return { status: 409, body: { error: "this is not the change you saw; reload the page and look again" } };
	if (!fs.existsSync(env.house.personaDir(c.persona))) return finish(env, c, "stale", { status: 409, body: { error: `${c.persona} is gone` } });
	const now = current(env.house, c);
	if (now === undefined) return { status: 409, body: { error: `${c.persona}'s schedule.json cannot be read; nothing was changed` } };
	if (now === c.after) {
		decide(env.house, c, "answered", "kept", env.now(), env.house.owner.id);
		return finish(env, c, "kept", { status: 200, body: { ok: true } });
	}
	if (now !== c.before) {
		decide(env.house, c, "answered", "stale", env.now(), "bots");
		return finish(env, c, "stale", { status: 409, body: { error: `${c.persona}'s ${thing(c)} changed since this was held, so keeping it would undo that; nothing was changed` } });
	}
	if (c.what === "schedule" && c.after !== null) {
		const e = JSON.parse(c.after) as Entry;
		if (e.kind === "once" && Date.parse(e.at) <= env.now()) {
			decide(env.house, c, "answered", "stale", env.now(), "bots");
			return finish(env, c, "stale", { status: 409, body: { error: `the one-time schedule ${c.name} was due at ${e.at}, which has passed; nothing was changed` } });
		}
	}
	const room = noRoom(env.house, c);
	if (room) return { status: 409, body: { error: `${room}; nothing was changed` } };
	decide(env.house, c, "answered", "kept", env.now(), env.house.owner.id);
	if (c.what === "skill") {
		if (c.after === null) removeSkill(env.house, c.persona, c.name);
		else {
			fs.mkdirSync(skillsDir(env.house, c.persona), { recursive: true });
			writeAtomic(path.join(skillsDir(env.house, c.persona), `${c.name}.md`), c.after);
			removeArchived(env.house, c.persona, c.name);
		}
		const change: SkillChange = { id: c.id, at: new Date(env.now()).toISOString(), persona: c.persona, name: c.name, action: c.before === null ? "created" : c.after === null ? "deleted" : "updated", by: c.persona, ...(c.run ? { run: c.run } : {}), diff: skillDiff(c.before ?? "", c.after ?? "") };
		if (logChange(env.house, change)) env.skillChanged?.(change);
	} else redoSchedule(env.house, c);
	env.log(`EVENT save-kept ${c.id} ${c.persona} ${c.what} ${c.name}`);
	return finish(env, c, "kept", { status: 200, body: { ok: true } });
}

/** The persona was deleted: its held skill and schedule changes end as stale, so Keep never writes them into one made again under its id. */
export function forgetSaves(env: SaveEnv, persona: string, why: string): number {
	const mine = readPendingSaves(env.house).filter((c) => c.persona === persona);
	for (const c of mine) {
		recordDecision(env.house, { kind: "answered", source: "card", persona: c.persona, run: c.run, op: `own ${thing(c)}`, outcome: "stale", reason: why, card: c.id, by: "bots" }, env.now());
		finish(env, c, "stale", { status: 200, body: {} });
	}
	return mine.length;
}

function finish(env: SaveEnv, c: SaveCard, decision: string, out: { status: number; body: unknown }) {
	c.decision = decision;
	c.decided_at = localIso(env.now());
	const d = dirs(env.house);
	writeAtomic(path.join(d.done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(d.pending, `${c.id}.json`), { force: true });
	env.changed?.(c);
	return out;
}

/** The held save as one kind of card (src/cards.ts). It writes its own decision lines, and adds quietly: the persona's run says it held one. */
export const saveKind = (env: SaveEnv & { name(id: string): string }): CardKind<SaveCard> => ({
	kind: "save",
	id: /^save_[0-9A-Z]{26}$/,
	logs: "all",
	pending: () => readPendingSaves(env.house),
	json: (c) => saveJson(c, env.name, env.house.owner.id),
	who: (c) => ({ persona: c.persona, run: c.run }),
	answer: (id, decision, body) => answerSave(env, id, decision, body),
});
