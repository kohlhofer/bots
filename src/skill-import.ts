// `skill import`: an agentskills.io skill (a SKILL.md with `name` and `description` frontmatter) becomes a persona's
// skill. Local files and text only: the name, the description and the body come across, and nothing else does, so
// `allowed-tools` grants nothing and a skill that bundles files is refused. Works with or without a running runtime: the
// file and the change log are all it writes, and a run's input notes the change as it does for any edit from outside.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import { CMD } from "./cmd-name.ts";
import { House, split, ulid } from "./house.ts";
import { ADMIN } from "./persona.ts";
import { checkSkill, listSkills, logChange, MAX_SKILLS, parseSkill, renderSkill, skillDiff, skillText, writeSkill } from "./skills.ts";
import { escapeControls, HIDDEN } from "./text.ts";

const SKILL_FILE = "SKILL.md";
/** The spec's folders for bundled files; beside a SKILL.md given by path, they mean it is not a text-only skill. */
const BUNDLED = ["scripts", "references", "assets"];
const USAGE = `usage: ${CMD} skill import <persona> <path> [--name x] [--summary y] [--replace]`;

export type ImportOptions = { name?: string; summary?: string; replace?: boolean };
export type ImportResult = {
	persona: string;
	name: string;
	action: "created" | "updated" | "unchanged";
	/** Frontmatter fields that did not come across. */
	dropped: string[];
	/** An update that left the name and summary as they were: the next run's input has no note of it. */
	silent: boolean;
};

/** Text from a file or an argument, on one line and with nothing hidden, safe to print. */
const safe = (s: string) => escapeControls(JSON.stringify(s).slice(1, -1));

/** The SKILL.md a path names, read, or why it cannot be imported. */
function readSource(source: string): string {
	const p = path.resolve(source);
	let st: fs.Stats;
	try {
		st = fs.statSync(p);
	} catch {
		throw new Error(`nothing at ${safe(p)}`);
	}
	let file = p;
	if (st.isDirectory()) {
		const entries = fs.readdirSync(p).sort();
		if (!entries.includes(SKILL_FILE)) throw new Error(`${safe(p)} has no ${SKILL_FILE}`);
		const extra = entries.filter((e) => e !== SKILL_FILE);
		if (extra.length) throw new Error(`${safe(p)} holds more than ${SKILL_FILE} (${safe(extra.slice(0, 5).join(", "))}); only a skill that is text alone can be imported`);
		file = path.join(p, SKILL_FILE);
	} else {
		if (path.basename(p) !== SKILL_FILE) throw new Error(`${safe(p)} is not a ${SKILL_FILE} or a directory holding one`);
		const bundled = BUNDLED.filter((d) => fs.statSync(path.join(path.dirname(p), d), { throwIfNoEntry: false })?.isDirectory());
		if (bundled.length) throw new Error(`${safe(p)} sits beside ${bundled.join(", ")}; only a skill that is text alone can be imported`);
	}
	if (!fs.lstatSync(file).isFile()) throw new Error(`${safe(file)} is not a regular file`);
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
	} catch {
		throw new Error(`${safe(file)} is not UTF-8 text`);
	}
}

/** The frontmatter as a map and the body, line endings normalized. Hidden characters anywhere in the file refuse it. */
function parseSource(raw: string): { front: Record<string, unknown>; body: string } {
	const text = raw.replace(/\r\n/g, "\n");
	const hidden = text.match(HIDDEN);
	if (hidden) throw new Error(`${SKILL_FILE} has a control, bidi or zero-width character, ${escapeControls(hidden[0])}`);
	const { yaml, body } = split(text);
	const front: unknown = YAML.parse(yaml);
	if (typeof front !== "object" || front === null || Array.isArray(front)) throw new Error(`${SKILL_FILE}'s frontmatter is not a set of fields`);
	return { front: front as Record<string, unknown>, body: body.replace(/^\n+/, "") };
}

/** Imports the skill at `source` into the persona, or throws why it cannot, in one line. */
export function importSkill(house: House, persona: string, source: string, opts: ImportOptions = {}): ImportResult {
	if (!house.isPersona(persona)) throw new Error(`no persona ${JSON.stringify(persona.slice(0, 60))}`);
	if (persona === ADMIN) throw new Error("the admin persona takes no imported skills: it proposes every other persona's permissions, so outside text does not go there");
	const { front, body } = parseSource(readSource(source));
	const name = opts.name ?? front.name;
	const summary = opts.summary ?? front.description;
	if (typeof name !== "string") throw new Error(`${SKILL_FILE} has no name; pass --name`);
	if (typeof summary !== "string") throw new Error(`${SKILL_FILE} has no description; pass --summary`);
	const refused = checkSkill(name, summary, body);
	if (refused) {
		const hint = refused.startsWith("the name") && opts.name === undefined ? "; pass --name" : refused.startsWith("the summary") && opts.summary === undefined ? "; pass --summary" : "";
		throw new Error(`${refused}${hint}`);
	}
	const old = skillText(house, persona, name);
	if (old !== undefined && !opts.replace) throw new Error(`${persona} already has a skill ${name}; pass --replace to overwrite it`);
	if (old === undefined && listSkills(house, persona).length >= MAX_SKILLS) throw new Error(`${persona} has ${MAX_SKILLS} skills, the most it may have; delete or merge one first`);
	const dropped = Object.keys(front)
		.filter((k) => k !== "name" && k !== "description")
		.map(safe);
	const result = { persona, name, dropped, silent: false };
	if (old === renderSkill(summary.trim(), body)) return { ...result, action: "unchanged" };
	const after = writeSkill(house, persona, name, summary, body);
	const action = old === undefined ? "created" : "updated";
	const now = Date.now();
	logChange(house, { id: `skill_${ulid(now)}`, at: new Date(now).toISOString(), persona, name, action, by: house.owner.id, diff: skillDiff(old ?? "", after) });
	return { ...result, action, silent: old !== undefined && parseSkill(old).summary === summary.trim() };
}

/** `skill <args>`: prints what happened, returns the exit code. */
export function skillCommand(houseDir: string, args: string[]): number {
	let parsed;
	try {
		parsed = parseArgs({ args, allowPositionals: true, options: { name: { type: "string" }, summary: { type: "string" }, replace: { type: "boolean" } } });
	} catch {
		console.error(USAGE);
		return 2;
	}
	const [sub, persona, source, ...extra] = parsed.positionals;
	if (sub !== "import" || !persona || !source || extra.length) {
		console.error(USAGE);
		return 2;
	}
	try {
		const r = importSkill(new House(houseDir), persona, source, parsed.values);
		const out = [r.action === "unchanged" ? `Skill ${r.name} of ${r.persona} is unchanged.` : `Imported skill ${r.name} into ${r.persona} (${r.action}).`];
		if (r.dropped.length) out.push(`Not carried over: ${r.dropped.join(", ")}.`);
		if (r.silent) out.push("Only the body changed, so the next run gets no note; the persona sees it at its next bots_skill_read.");
		console.log(out.join(" "));
		return 0;
	} catch (err) {
		// The first line only (a YAML error goes on with a code frame); file text in a reason is already safe().
		console.error(`Not imported: ${escapeControls(String(err instanceof Error ? err.message : err).split("\n")[0])}`);
		return 1;
	}
}
