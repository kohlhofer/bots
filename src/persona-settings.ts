// The Setup page's own edits of a persona: when it runs (`bots.schedule`), its limits (`bots.runs_per_hour`, `bots.turns`, `bots.timeout`, `bots.daily_tokens`),
// its conversation (`bots.session`), its model (`bots.model`) and its instructions (the body of persona.md). The owner's alone: a bearer-token request, persona.md
// edited in place by persona-edit.ts (each value spliced in, every other byte, comment and key the same, the loader reading the result), and
// for the instructions the frontmatter kept byte for byte. Admin and workers are refused, as for the tool switches.
import YAML from "yaml";
import { isDeepStrictEqual } from "node:util";
import { parseDuration, type LimitDefaults } from "./config.ts";
import { PERSONA, split, type House } from "./house.ts";
import { ADMIN, loadPersona, type McpCheck, type Persona } from "./persona.ts";
import { EditRefused, FileChanged, planValueSplice, readPersonaForEdit, readRefusal, verifiedChange, writePersona } from "./persona-edit.ts";
import { yamlNodes } from "./proposal.ts";
import type { Answer } from "./tool-toggles.ts";

export type PersonaSettingsEnv = {
	house: House;
	mcpCheck(): McpCheck;
	limits: LimitDefaults;
	name(id: string): string;
	/** The house's model entries a persona may run on, the default marked. Absent: none to choose from. */
	models?: readonly ModelOption[];
};

/** One bots.yaml model entry as the Setup page offers it: its name, the model id and who serves it. Never a key or an address. */
export type ModelOption = { name: string; id: string; provider: string; default: boolean };

/** The keys of `bots` this page writes, and the instructions. */
export const SETTING_KEYS = ["schedule", "runs_per_hour", "turns", "timeout", "daily_tokens", "session", "model", "instructions"] as const;
type Key = (typeof SETTING_KEYS)[number];

/** Instructions longer than this are refused: the whole of it goes into every prompt. */
export const MAX_INSTRUCTIONS = 48 * 1024;
const MAX_SCHEDULES = 20;
const CRON_TEXT = /^[0-9A-Za-z*/,?\- ]{1,100}$/;
const DURATION = /^\d{1,6}[smh]$/;
/** Control characters other than tab and newline, and the line and direction marks that hide or reorder text. */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** What the page shows in its forms: the values as the file writes them, and the house's defaults for the limits it leaves out. */
export type PersonaSettingsView = {
	hash: string | null;
	schedule: string[];
	runs_per_hour: number | null;
	turns: number | null;
	timeout: string | null;
	/** Its own token cap a day; null: none of its own (only the house's). */
	daily_tokens: number | null;
	session: "continuous" | "fresh";
	/** `bots.model` as written; null: the house's default model. */
	model: string | null;
	/** The models it may run on, the default marked; a choice is offered when there are two or more. */
	models: readonly ModelOption[];
	instructions: string;
	defaults: { runs_per_hour: number; turns: number; timeout_secs: number };
	/** Why nothing can change from this page: Admin, or a file that cannot be read. */
	blocked?: string;
};

/** The form values of one persona, from one read of persona.md. */
export function personaSettingsView(env: PersonaSettingsEnv, p: Persona): PersonaSettingsView {
	const read = readPersonaForEdit(env.house, p.id);
	const defaults = { runs_per_hour: env.limits.runsPerHour, turns: env.limits.turns, timeout_secs: env.limits.timeoutMs / 1000 };
	const base: PersonaSettingsView = { hash: null, schedule: p.schedule, runs_per_hour: null, turns: null, timeout: null, daily_tokens: null, session: p.session, model: p.model ?? null, models: env.models ?? [], instructions: p.body, defaults };
	if (p.id === ADMIN) return { ...base, blocked: "Admin's setup is changed by hand in its persona.md, since it is the one that approves changes." };
	if (read.kind !== "ok") return { ...base, blocked: readRefusal(read, env.name(p.id)) };
	let bots: Record<string, unknown> = {};
	let body = "";
	try {
		const parts = split(read.text);
		body = parts.body;
		const front = YAML.parse(parts.yaml) as { bots?: Record<string, unknown> } | null;
		bots = front?.bots && typeof front.bots === "object" ? front.bots : {};
	} catch {
		return { ...base, blocked: readRefusal({ kind: "unreadable" }, env.name(p.id)) };
	}
	const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);
	return {
		...base,
		hash: read.sha,
		runs_per_hour: int(bots.runs_per_hour),
		turns: int(bots.turns),
		timeout: typeof bots.timeout === "string" || typeof bots.timeout === "number" ? String(bots.timeout) : null,
		daily_tokens: int(bots.daily_tokens),
		instructions: body.replace(/^\r?\n/, ""),
	};
}

/** A loader message for the owner: it says persona.md where the page says its setup. */
const ownerWords = (m: string) => m.replaceAll("persona.md", "its setup");

/** The checked value of one key from the request, or a sentence saying what is wrong with it. */
function parseValue(key: Exclude<Key, "instructions">, v: unknown): { text: string; value: unknown } | string {
	switch (key) {
		case "schedule": {
			if (!Array.isArray(v) || v.length > MAX_SCHEDULES || !v.every((x) => typeof x === "string")) return `The schedule is a list of at most ${MAX_SCHEDULES} cron lines.`;
			const list = (v as string[]).map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean);
			const bad = list.find((x) => !CRON_TEXT.test(x));
			if (bad !== undefined) return `"${bad.slice(0, 40)}" is not a cron line: five fields of digits, *, /, - and commas, like 30 7 * * 1-5.`;
			return { text: `[${list.map((x) => JSON.stringify(x)).join(", ")}]`, value: list };
		}
		case "runs_per_hour":
		case "turns": {
			if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 10_000) return `${key === "turns" ? "Tool rounds" : "Runs per hour"} must be a whole number from 1 to 10,000.`;
			return { text: String(v), value: v };
		}
		case "daily_tokens": {
			// null writes `daily_tokens: null`: no cap of its own, which the loader reads as the key left out.
			if (v === null) return { text: "null", value: null };
			if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 1_000_000_000_000) return "Tokens a day must be a whole number of at least 1, or empty for no cap of its own.";
			return { text: String(v), value: v };
		}
		case "timeout": {
			const t = typeof v === "string" ? v.trim() : "";
			if (!DURATION.test(t)) return "The longest run is a number and a unit: 90s, 25m or 2h.";
			try {
				parseDuration(t);
			} catch (err) {
				return (err as Error).message;
			}
			return { text: t, value: t };
		}
		case "session":
			if (v !== "continuous" && v !== "fresh") return 'The conversation is "continuous" or "fresh".';
			return { text: v, value: v };
		case "model":
			// null writes `model: null`: the house's default, which the loader reads as the key left out. Whether the house has the name is the loader's check.
			if (v === null) return { text: "null", value: null };
			if (typeof v !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(v)) return "The model is the name of one of the house's models in Settings, Model.";
			return { text: v, value: v };
	}
}

/** What the span of each key may hold before it is replaced: one value on its own, never a comment or a nested block. */
// Anchors, aliases and tags are refused for the whole file first, so a * here is a cron's.
const OLD_SPAN = /^(?:\[[^#{}|>]*\]|[^#\n[\]{}|>]*)$/;

/** How the loaded persona shows a key's new value. */
function holds(key: Exclude<Key, "instructions">, value: unknown, p: Persona): boolean {
	switch (key) {
		case "schedule":
			return isDeepStrictEqual(p.schedule, value);
		case "runs_per_hour":
			return p.runsPerHour === value;
		case "turns":
			return p.turns === value;
		case "timeout":
			return p.timeoutMs === parseDuration(value as string);
		case "daily_tokens":
			return (p.dailyTokens ?? null) === value;
		case "session":
			return p.session === value;
		case "model":
			return (p.model ?? null) === value;
	}
}

/**
 * persona.md with the given keys of `bots` set and, when `instructions` is given, its body replaced: each key one splice checked as the
 * tool switches are, then the body swapped with the frontmatter kept byte for byte. Throws EditRefused, with the loader's words when the
 * result would not load.
 */
export function withSettings(raw: string, set: Partial<Record<Key, unknown>>, load: (text: string) => Persona): { text: string; persona: Persona; changed: Key[] } {
	const refuse = (reason: string, sentence: string) => new EditRefused(reason, sentence);
	let yaml: string;
	try {
		yaml = split(raw).yaml;
	} catch {
		throw refuse("split", "Its setup is written in a way this page cannot change without touching other lines. Ask Admin to make the change.");
	}
	if (yamlNodes(yaml)) throw refuse("anchors", "Its setup uses a YAML anchor, alias, tag or merge key, which this page does not change. Ask Admin to make the change.");
	let text = raw;
	let persona: Persona | undefined;
	const changed: Key[] = [];
	for (const key of SETTING_KEYS) {
		if (key === "instructions" || !(key in set)) continue;
		const parsed = parseValue(key, set[key]);
		if (typeof parsed === "string") throw refuse("value", parsed);
		// No cap of its own where it has none: no `daily_tokens: null` line is added, so the file stays one older code reads.
		if (key === "daily_tokens" && parsed.value === null && (persona ?? load(text)).dailyTokens === undefined) continue;
		// The default where it already runs on it: no `model: null` line, so the file stays one older code reads.
		if (key === "model" && parsed.value === null && (persona ?? load(text)).model === undefined) continue;
		const splice = planValueSplice(text, key, parsed.text);
		const out = verifiedChange(text, splice, load, { oldSpan: OLD_SPAN, differs: `${key}-differs`, holds: (p) => holds(key, parsed.value, p), set: (bots) => void (bots[key] = parsed.value) });
		if (out.text !== text) changed.push(key);
		text = out.text;
		persona = out.persona;
	}
	if ("instructions" in set) {
		const v = set.instructions;
		if (typeof v !== "string") throw refuse("value", "The instructions must be text.");
		if (Buffer.byteLength(v, "utf8") > MAX_INSTRUCTIONS) throw refuse("value", `The instructions are over ${MAX_INSTRUCTIONS / 1024} KB. Every word of them is in each run's prompt; keep them shorter.`);
		// Characters other than tab and newline are refused: the page shows them spelled out and could not write them back the same.
		if (HIDDEN.test(v.replace(/\r\n/g, "\n"))) throw refuse("value", "The instructions hold a hidden or control character. Take it out and save again.");
		if (!v.trim()) throw refuse("value", "The instructions cannot be empty: they are what it is told it is.");
		const { body } = split(text);
		const eol = text.startsWith("---\r\n") ? "\r\n" : "\n";
		// A blank line under the closing --- stays: the page shows the text without it.
		let next = (/^\r?\n/.test(body) ? "\n" : "") + v.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\s+$/, "") + "\n";
		if (eol === "\r\n") next = next.replace(/\n/g, "\r\n");
		const head = text.slice(0, text.length - body.length);
		const after = head + next;
		if (split(after).yaml !== split(text).yaml || split(after).body !== next) throw refuse("body-split", "The instructions would change where its setup ends. Take out a line that is only --- or ... near the top and save again.");
		if (after !== text) {
			try {
				persona = load(after);
			} catch (err) {
				throw refuse("load", `Its setup would not load with these instructions: ${(err as Error).message}.`);
			}
			changed.push("instructions");
			text = after;
		}
	}
	if (!persona) persona = load(text);
	return { text, persona, changed };
}

/**
 * The owner's change of a persona's schedule, limits, conversation or instructions. `body` is `{hash, set: {<key>: value}}`. Synchronous
 * from the read of persona.md to the rename. Refused: Admin and workers (403), a stale hash (409), a value the page cannot write or the
 * loader would not read (400 or 409).
 */
export function setPersonaSettings(env: PersonaSettingsEnv, id: string, body: Record<string, unknown> | undefined, extra: { log(line: string): void; afterWrite(): void }): Answer {
	const refuse = (status: number, error: string): Answer => ({ status, body: { error } });
	if (id === "worker" || id.startsWith("worker:")) return refuse(403, "A helper is set up by its persona.");
	if (!PERSONA.test(id)) return refuse(400, "bad persona id");
	if (id === ADMIN) return refuse(403, "Admin's setup is changed by hand in its persona.md, since it is the one that approves changes.");
	const set = body?.set;
	if (typeof body?.hash !== "string" || !set || typeof set !== "object" || Array.isArray(set) || Object.keys(body).some((k) => k !== "hash" && k !== "set"))
		return refuse(400, 'The body must be {"hash", "set": {...}}.');
	const keys = Object.keys(set);
	if (!keys.length || keys.some((k) => !(SETTING_KEYS as readonly string[]).includes(k))) return refuse(400, `"set" takes ${SETTING_KEYS.join(", ")}.`);
	const name = env.name(id);
	const read = readPersonaForEdit(env.house, id);
	if (read.kind !== "ok") return refuse(read.kind === "missing" ? 404 : 409, readRefusal(read, name));
	if (read.sha !== body.hash) return refuse(409, `${name}'s setup changed while this page was open. The page now shows what it holds; try again.`);
	const load = (t: string) => loadPersona(env.house.root, id, t, env.mcpCheck(), env.limits);
	try {
		load(read.text);
	} catch (err) {
		return refuse(409, `${name}'s setup does not load now: ${ownerWords((err as Error).message)}. Ask Admin.`);
	}
	let trial: { text: string; changed: Key[] };
	try {
		trial = withSettings(read.text, set as Partial<Record<Key, unknown>>, load);
	} catch (err) {
		if (err instanceof EditRefused) return refuse(err.reason === "value" ? 400 : 409, ownerWords(err.message));
		throw err;
	}
	if (!trial.changed.length) return { status: 200, body: { ok: true, persona: id, already: true, hash: read.sha } };
	try {
		writePersona(env.house, id, trial.text, read.sha);
	} catch (err) {
		if (err instanceof FileChanged) return refuse(409, `${name}'s setup changed while this page was open. The page now shows what it holds; try again.`);
		extra.log(`WARN setup ${id} not written: ${(err as Error).message}`);
		return refuse(500, `${name}'s setup could not be written. Nothing was changed.`);
	}
	extra.log(`EVENT setup ${id} ${trial.changed.join(",")} (by ${env.house.owner.id})`);
	try {
		extra.afterWrite();
	} catch (err) {
		extra.log(`WARN setup ${id}: written, but the sweep failed: ${(err as Error).message}`);
	}
	const after = readPersonaForEdit(env.house, id);
	return { status: 200, body: { ok: true, persona: id, changed: trial.changed, hash: after.kind === "ok" ? after.sha : null } };
}
