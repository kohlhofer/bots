// Persona proposals: the admin proposes a complete persona.md or a delete, the owner approves or rejects it. Files are the
// truth: a pending proposal is runs/proposals/pending/<id>.json in the Rust daemon's Proposal shape, an answered one
// moves to done/. A port of the retired Rust daemon's proposals for the runtime's persona format.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { readCardFile } from "./approval.ts";
import { DEFAULT_LIMITS, formatDuration, type LimitDefaults } from "./config.ts";
import { unified } from "./diff.ts";
import { split, type House } from "./house.ts";
import type { CardKind } from "./cards.ts";
import { markPersonaWrite } from "./persona-edits.ts";
import { logChange, skillDiff, skillText, writeSkill, type Skill } from "./skills.ts";
import { writeAtomic } from "./fsx.ts";
import { describe, loadOwn } from "./own-schedule.ts";
import { shellReach } from "./connections.ts";
import { gate, type Classifier } from "./gate.ts";
import { entriesGive } from "./mcp.ts";
import { cap, LEGACY_OWNER, type Owner } from "./owner.ts";
import { ADMIN, effectiveRunsOn, optInNames, parsePersona, RESERVED, RETIRED, SHELL_KEPT, type McpCheck, type Persona } from "./persona.ts";
import type { ToolCatalog } from "./plugin.ts";
import { localIso } from "./records.ts";
import { LOCAL_HOST, type ShellSpec } from "./shell-box.ts";
import { escapeControls, hasHidden, pad, sha256 } from "./text.ts";
import { dropAnswered } from "./pending-cards.ts";

export const MAX_BYTES = 32 * 1024;
export const MAX_PENDING = 5;
const PERSONA = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type Proposal = {
	id: string;
	from: string;
	run: string;
	session: string;
	requested_by: string[];
	action: "write" | "delete";
	target: string;
	content: string;
	reason: string;
	base: string | null;
	hash: string;
	warnings: string[];
	asked_at: string;
	decision?: string;
	decided_at?: string;
	note?: string;
	archived?: string;
	/** A delete the owner approved while its persona was running: carried out when that run ends. */
	approved_at?: string;
	/** An import (src/persona-share.ts): where it came from, the skills written with persona.md, and what was left out. */
	source?: string;
	skills?: Skill[];
	notes?: string[];
};

export const file = (p: Pick<Proposal, "action" | "target">) => (p.action === "delete" ? `personas/${p.target}/` : `personas/${p.target}/persona.md`);
export const what = (p: Pick<Proposal, "action" | "base">) => (p.action === "delete" ? "delete" : p.base === null ? "create" : "change");
const requested = (p: Proposal) => (p.requested_by.length ? `requested by ${p.requested_by.join(", ")}` : "no message asked for it");
const clause = (s: string) => s.trim().replace(/\.+$/, "").trimEnd();
const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "pending"), done: path.join(house.runsDir(), "proposals", "done") });

/** The first YAML anchor, alias, tag or merge key in the frontmatter (its text or its parsed document), as a refusal. */
export function yamlNodes(yaml: string | YAML.Document): string | undefined {
	const doc = typeof yaml === "string" ? YAML.parseDocument(yaml) : yaml;
	let why: string | undefined;
	YAML.visit(doc, {
		Node(_k, n) {
			if (YAML.isAlias(n) || (n as { anchor?: string }).anchor) {
				why = "the frontmatter has a YAML anchor or alias; quote this value";
				return YAML.visit.BREAK;
			}
			if ((n as { tag?: string }).tag) {
				why = "the frontmatter has a YAML tag; quote this value";
				return YAML.visit.BREAK;
			}
		},
		Pair(_k, p) {
			const k = YAML.isScalar(p.key) ? p.key.value : p.key;
			if (k === "<<") {
				why = "the frontmatter has a YAML merge key (<<); write out every key instead";
				return YAML.visit.BREAK;
			}
		},
	});
	return why;
}

const front = (text: string): Record<string, unknown> => {
	try {
		const v = YAML.parse(split(text).yaml);
		return v && typeof v === "object" ? v : {};
	} catch {
		return {};
	}
};

/** The retired keys at every level of the frontmatter: `mode`, `bots.permission`, `bots.workers.mode`. */
function retiredKeys(f: Record<string, unknown>): string[] {
	const bots = (f.bots && typeof f.bots === "object" ? f.bots : {}) as Record<string, unknown>;
	const workers = (bots.workers && typeof bots.workers === "object" ? bots.workers : {}) as Record<string, unknown>;
	return [...Object.keys(f), ...Object.keys(bots).map((k) => `bots.${k}`), ...Object.keys(workers).map((k) => `bots.workers.${k}`)].filter((k) => RETIRED.has(k.split(".").at(-1)!));
}

/** The run limits a proposal can raise: each key, its effective value, and how the owner reads it. */
const LIMIT_KEYS: [string, (l: LimitDefaults) => number, (n: number) => string][] = [
	["runs_per_hour", (l) => l.runsPerHour, String],
	["turns", (l) => l.turns, String],
	["timeout", (l) => l.timeoutMs, formatDuration],
];

/** What the owner needs to read about a new glob: the tools it matches today, the ones that ask first, and that the list can grow. */
function globWarning(target: string, entry: string, mcpCheck: McpCheck, session: Persona["session"], g: Classifier): string {
	const [server] = entry.split("/");
	const tools = mcpCheck.tools?.(server);
	if (!tools) throw new Error(`cannot list what ${entry} matches: ${server} is not connected now. Try again when it is up, or name the tools one by one`);
	const asks = session === "fresh" ? "asks you first unless you started the run yourself" : "asks you first";
	const later = `a tool ${server} adds later that matches is included and ${asks}`;
	const matched = tools.filter((t) => entriesGive([entry], server, t)).sort();
	if (!matched.length) return `gives ${target} ${entry}, which matches no tool of ${server} now; ${later}`;
	const free = matched.filter((t) => !g.isGated(server, t));
	const gated = matched.filter((t) => g.isGated(server, t));
	const parts = [gated.length ? `${asks}: ${gated.join(", ")}` : "", free.length ? `only reads: ${free.join(", ")}` : ""].filter(Boolean);
	return `gives ${target} ${entry}, which now matches ${matched.length} tool${matched.length === 1 ? "" : "s"} (${parts.join("; ")}); ${later}`;
}

/** The sentences for a tool a persona.md newly opts in to that say more than its name: what it can reach or spend. One place for the card and the Setup page. */
export function toolRiskLines(target: string, before: Persona | undefined, parsed: Persona, catalog?: ToolCatalog, card = false): string[] {
	const added = parsed.tools.filter((t) => !before?.tools.includes(t));
	const out: string[] = [];
	// A plugin's tool: the core says what it enforces from the declarations, then the plugin's own sentence. A plugin cannot take a core line away.
	for (const t of added) {
		const d = catalog?.get(t);
		if (!d) continue;
		// Only the card says it: a declared read runs in any run and may still carry what the persona knows out through a URL it fetches. The Setup switch's confirm is for what a tool brings in or warns.
		if (card && d.effect === "read") out.push(`${t} is declared read, so it runs in any run, unattended ones included: it may still send what ${target} knows to any site it fetches`);
		if (d.effect === "write")
			out.push(`${t} acts outside the house (the plugin ${d.plugin} says so, or says nothing, which counts as the same): it runs only in a run of a persona set to session: fresh that you alone started and that has read nothing from outside, and while ${target} holds it, a run you did not start saves nothing itself (its memory notes, skills and schedule changes wait for your Keep), and neither does a run that read text from outside (a connection, the browser or a tool that brings in text; what an earlier run saved is not counted)`);
		if (d.taints) out.push(`${t} brings in text from outside (the plugin ${d.plugin} says so), which enters ${target}'s conversation as data${parsed.session === "fresh" ? "" : `; ${target} keeps one conversation from run to run, so that text stays in it`}`);
		if (d.warning) out.push(d.warning);
	}
	if (added.includes("build"))
		out.push(`${target} can then ask for changes to the bots' own code: each build pushes a branch with your git credentials and, for a GitHub repo, opens a pull request. Nothing merges without you`);
	if (added.includes("script_propose")) out.push(`${target} can then ask to run programs as you, with no sandbox: each script still waits for your approval on a card`);
	return out;
}

/** The sentences for a tool a persona.md newly opts in to: the list, then the ones with something to say. */
export function toolGrantLines(target: string, before: Persona | undefined, parsed: Persona, catalog?: ToolCatalog): string[] {
	const added = parsed.tools.filter((t) => !before?.tools.includes(t));
	return [...(added.length ? [`adds tools: ${added.join(", ")}`] : []), ...toolRiskLines(target, before, parsed, catalog, true)];
}

/** What a shell may do, in full. `owner` is the name of the person it runs as, or "" when the owner is not named. */
/**
 * The card's line for a change of `bots.runs_on`, or undefined when where it works stays the same. Refused as the Setup switch refuses:
 * a computer that runs no shell has nowhere to move it.
 */
export function runsOnMove(target: string, before: Persona | undefined, after: Persona, base: string | null, mcpCheck: McpCheck = {}): string | undefined {
	// A new persona that names no place works where every persona does by default: nothing to say.
	if (base === null && after.runsOn === undefined) return undefined;
	const from = before ? effectiveRunsOn(before) : undefined;
	const to = effectiveRunsOn(after);
	if (from === to) return undefined;
	const here = to !== "mac" ? mcpCheck.notHere?.("shell") : undefined;
	if (here) throw new Error(`bots.runs_on: ${here}`);
	const sites = after.shell?.connections.length ? "only the sites its connections list" : after.shell?.secrets.length ? `only the sites listed for it, since every command gets its secrets (${after.shell.secrets.join(", ")})` : "any public https site";
	if (to === "workspace")
		return `moves ${target}'s shell into its own workspace: a container that keeps /ws between commands and runs; it sees /ws and work/ only, none of its listed folders, and reaches ${sites}`;
	if (to === "container") return `moves ${target}'s shell into a throwaway container: it sees work/ and its listed folders, and reaches ${sites}`;
	return `moves ${target}'s shell ${from === undefined ? "onto" : "back onto"} this Mac, in its sandbox: its ${shellGrantLine(after.shell, "")}`;
}

export function shellGrantLine(sh: ShellSpec | undefined, owner: string): string {
	const hosts = (sh?.hosts ?? []).map((h) => (LOCAL_HOST.test(h) ? `${h} (a service on this Mac or its network)` : h));
	return `shell runs commands as you${owner ? `, ${owner},` : ""} inside these limits: writes work/${sh?.write.length ? ` and ${sh.write.join(", ")}` : " only"}; reads in your home folder only those folders${sh?.read.length ? `, ${sh.read.join(", ")}` : ""}, its own folder and your git settings; reaches ${hosts.length ? hosts.join(", ") : "no network"}; gets ${sh?.env.length ? `the environment variables ${sh.env.join(", ")}` : "no environment variables"} besides HOME, PATH and TMPDIR. What it writes in those folders runs later outside the sandbox if you or a launch agent runs it from there, and any shell can start your existing launch agents with launchctl kickstart`;
}

/**
 * What a shell newly gets, in full: the limits when shell is newly on or its block changed, each new secret, and each new connection, which is
 * the widest grant there is (every command can use it while it runs, with no card). `before` has no block while shell was off, so turning it
 * back on with a kept block says all of it again. One place for the card and the Setup page; `owner` is the word the sentence calls the person.
 */
export function shellGrantLines(target: string, before: Persona | undefined, parsed: Persona, mcpCheck: McpCheck, owner: string): string[] {
	const out: string[] = [];
	const sh = parsed.shell;
	const shellGiven = parsed.tools.includes("shell") && !before?.tools.includes("shell");
	if (shellGiven || JSON.stringify(parsed.shell ?? null) !== JSON.stringify(before?.shell ?? null)) {
		if (parsed.tools.includes("shell")) out.push(shellGrantLine(sh, owner));
		for (const name of sh?.secrets ?? [])
			if (!before?.shell?.secrets.includes(name))
				out.push(`gives ${target}'s shell the secret ${name} (the file ~/.config/bots/secrets/${name}): every command it runs can read it and send it to a listed host`);
	}
	for (const name of sh?.connections ?? []) {
		if (before?.shell?.connections.includes(name)) continue;
		const def = mcpCheck.connections?.connections.get(name);
		const reach = def?.type === "api" ? shellReach(def) : [];
		out.push(
			`gives ${target}'s shell the connection ${name}: every command it runs can send ${reach.length ? reach.join(", ") : "requests"} under ${def?.type === "api" ? def.base_url : name} with your credentials, while it runs, with no card`,
		);
	}
	return out;
}

/** A browser reaches anywhere public: what it is, what it is not, and what a page can do to the run. */
export function browserGrantLine(target: string, parsed: Persona, setupLine = true, catalog?: ToolCatalog): string {
	const reading = parsed.tools.filter((t) => catalog?.get(t)?.taints);
	return `browser opens public https pages for ${target} in a throwaway container on this Mac: none of your cookies, logins or files, and nothing on this Mac or your network, is reachable. Sending, booking, buying or changing anything needs your words naming the site, as the house's model reads them, in that run or in ${target}'s persona.md, which counts in every run when the site's address is written out there, sends you a notice when it acts in a run you did not start, and does not act again on a site within 6 days of an earlier run. A form your words do not cover is put to you on Approvals with exactly what the form sends, and the form goes only if you allow it there, once, whichever run asked; the page's own scripts can still send other things after the press, which the card does not show; while you are around the run waits up to 3 minutes for you, which can hold up other personas, and a card you allow later wakes the persona, and only the run it wakes can send it. A button the page's scripts handle is put on a card that shows the step and what was typed, not what it sends, and a form it then sends may go to that site only; passwords, payments and forms to another site or in a frame are refused. ${target} can send anything it knows to any public site by opening a URL. After a page, a connection write asks you first, and the run cannot change its skills or schedule; a memory note waits for your Keep.${setupLine ? " It needs `node src/cli.ts browser setup` once on this Mac; the Setup page shows whether it is ready." : ""}${reading.length ? ` ${reading.join(" and ")} still ${reading.length === 1 ? "reads" : "read"} from outside, from this Mac.` : ""}`;
}

/** Checks what a write proposal would write. Throws why it is refused; returns the warnings for the card. */
export function check(
	target: string,
	content: string,
	reason: string,
	base: string | null,
	mcpCheck: McpCheck = {},
	limits: LimitDefaults = DEFAULT_LIMITS,
	scriptProblem?: (script: string) => string | undefined,
	shellProblem?: (path: string) => string | undefined,
	owner: Owner = LEGACY_OWNER,
): string[] {
	if (!PERSONA.test(target)) throw new Error(`${JSON.stringify(target)} is not a persona id`);
	if (RESERVED.includes(target)) throw new Error(`${target} is a reserved name (${RESERVED.join(", ")}); pick another persona id`);
	if (Buffer.byteLength(content) > MAX_BYTES) throw new Error(`the content is over ${MAX_BYTES} bytes`);
	if (!reason.trim()) throw new Error("the reason is empty");
	if (hasHidden(content) || hasHidden(reason)) throw new Error("it has control, bidi or zero-width characters");
	let yaml: string | undefined;
	try {
		yaml = split(content).yaml;
	} catch {}
	if (yaml !== undefined) {
		const why = yamlNodes(yaml);
		if (why) throw new Error(why);
	}
	let parsed: Persona;
	try {
		parsed = parsePersona(target, content, mcpCheck, limits);
	} catch (err) {
		throw new Error(`persona.md would not load: ${(err as Error).message}`);
	}
	if (base === content) throw new Error("it changes nothing");
	// A retired key loads only because old files carry it: a file may keep one, a proposal may not add one.
	const carried = base === null ? [] : retiredKeys(front(base));
	const adds = retiredKeys(front(content)).find((k) => !carried.includes(k));
	if (adds) throw new Error(`persona.md would not load: unknown key ${adds}`);
	if (target === ADMIN) {
		if (parsed.tools.length) throw new Error("the admin opts into no tools");
		if (parsed.workers) throw new Error("the admin gets no workers");
		// A block waits in the file while shell is off, and the admin never gets shell: not even to keep one.
		const adminBots = front(content).bots;
		if (adminBots && typeof adminBots === "object" && (adminBots as Record<string, unknown>).shell != null) throw new Error("the admin gets no shell settings");
		if (parsed.mcp.length) throw new Error("the admin gets no MCP servers");
	}
	const warnings: string[] = [];
	// What asks first is read from the connections' definitions; with none given, only the MCP read lists decide.
	const g = gate(() => mcpCheck.connections, (t) => mcpCheck.catalog?.get(t)?.effect);
	const none = { mcp: [], connections: {}, tools: [] };
	let before: Persona | undefined;
	try {
		before = base === null ? undefined : parsePersona(target, base, {}, limits);
	} catch {}
	const raised = new Map<string, string>();
	for (const [key, value, show] of LIMIT_KEYS) {
		const from = value(before ?? limits);
		const to = value(parsed);
		if (to > from) raised.set(key, `raises bots.${key} from ${show(from)} to ${show(to)}`);
	}
	// Its own token cap: raised, or taken out (then only the house's caps hold it).
	const capFrom = before?.dailyTokens;
	if (capFrom !== undefined && (parsed.dailyTokens ?? Infinity) > capFrom) raised.set("daily_tokens", `raises bots.daily_tokens from ${capFrom} to ${parsed.dailyTokens ?? "no cap of its own"}`);
	const added = parsed.tools.filter((t) => !before?.tools.includes(t));
	// A name no plugin gives may stay where persona.md already has it, and cannot be added: a typo would otherwise pass as a tool.
	if (mcpCheck.catalog) {
		const names = optInNames(mcpCheck.catalog);
		const unknown = added.find((t) => !names.includes(t));
		if (unknown) throw new Error(`bots.tools: ${unknown} is not a tool here: no plugin gives it (${names.join(", ")})`);
		const unknownWorker = (parsed.workers?.tools ?? []).find((t) => !before?.workers?.tools.includes(t) && !mcpCheck.catalog!.has(t));
		if (unknownWorker) throw new Error(`bots.workers.tools: ${unknownWorker} is not a tool here: no plugin gives it`);
		// A tool whose plugin keeps it from workers would load and be withheld: the card refuses it.
		const noWorker = (parsed.workers?.tools ?? []).find((t) => !before?.workers?.tools.includes(t) && mcpCheck.catalog!.get(t)?.workers !== true);
		if (noWorker) throw new Error(`bots.workers.tools: ${noWorker} is a tool its plugin does not let workers have`);
	}
	// A tool that acts outside the house runs only in a run of a fresh persona, so a card must not hand it to one that keeps one conversation (the browser's rule).
	if (parsed.session !== "fresh") {
		const stuck = parsed.tools.find((t) => mcpCheck.catalog?.get(t)?.effect === "write" && (added.includes(t) || before?.session === "fresh"));
		if (stuck) throw new Error(`bots.tools: ${stuck} acts outside the house, and it runs only in a persona set to session: fresh; ${target} keeps one conversation from run to run, so it would never run. Make ${target} start each run fresh first`);
	}
	// A card must not promise a shell or a build that cannot run here (the same rule as the Setup switch). One a persona already holds may stay.
	for (const t of ["shell", "build"] as const) {
		const here = added.includes(t) ? mcpCheck.notHere?.(t) : undefined;
		if (here) throw new Error(`bots.tools: ${t} cannot be added: ${here}`);
	}
	const givesWorkers = !!parsed.workers && !before?.workers;
	const beforeServers = new Set((before?.mcp ?? []).map((e) => e.split("/")[0]));
	const givesMcp = [...new Set(parsed.mcp.map((e) => e.split("/")[0]))].filter((s) => !beforeServers.has(s));
	const newEntries = parsed.mcp.filter((e) => !before?.mcp.includes(e));
	const globs = newEntries.filter((e) => e.includes("*"));
	const givesGated = newEntries.filter((e) => !e.includes("*") && (e.split("/").length === 1 || g.isGated(e.split("/")[0], e.split("/")[1])));
	const nf = front(content);
	// Where a bot works: a card may move it, and says plainly what the move changes (the Setup switch's rules: no secret goes into a container).
	const movedTo = runsOnMove(target, before, parsed, base, mcpCheck);
	if (movedTo) warnings.push(movedTo);
	if (base === null) warnings.push(`creates a new persona, ${target}`);
	else {
		const of = front(base);
		const keys = new Set([...Object.keys(of), ...Object.keys(nf)]);
		for (const k of [...keys].sort()) {
			// Display text and retired keys: neither gives nor takes anything.
			if (k === "description" || k === "name" || RETIRED.has(k)) continue;
			if (k === "bots") {
				const ob = (of.bots ?? {}) as Record<string, unknown>;
				const nb = (nf.bots ?? {}) as Record<string, unknown>;
				for (const sub of [...new Set([...Object.keys(ob), ...Object.keys(nb)])].sort()) {
					if (RETIRED.has(sub) || JSON.stringify(ob[sub]) === JSON.stringify(nb[sub])) continue;
					if (sub === "tools" && added.length) continue;
					if (sub === "workers" && givesWorkers) continue;
					if (sub === "mcp" && (givesMcp.length || givesGated.length || globs.length)) continue;
					if (sub === "jobs" || sub === "shell" || sub === "connections" || sub === "runs_on") continue;
					if (raised.has(sub)) continue;
					warnings.push(`changes bots.${sub}`);
				}
			} else if (JSON.stringify(of[k]) !== JSON.stringify(nf[k])) warnings.push(`changes ${k}`);
		}
	}
	warnings.push(...raised.values());
	warnings.push(...toolGrantLines(target, before, parsed, mcpCheck.catalog));
	if (givesWorkers) warnings.push(`gives ${target} workers`);
	for (const s of givesMcp) warnings.push(`gives ${target} MCP server ${s}`);
	for (const e of givesGated) {
		const [server, tool] = e.split("/");
		warnings.push(tool === undefined ? `gives ${target} all of ${server}, including tools that change or run things` : `gives ${target} ${e}, which needs your approval unless you start a fresh-session run`);
	}
	// A connection grant spells out each operation it adds: what only reads, and what asks first.
	for (const [name, ops] of Object.entries(parsed.connections)) {
		const had = new Set(before?.connections[name] ?? []);
		const added = ops.filter((o) => !had.has(o));
		if (!added.length) continue;
		const def = mcpCheck.connections?.connections.get(name);
		const reads = added.filter((o) => !g.isWrite(name, o));
		const writes = added.filter((o) => !reads.includes(o));
		const desc = def?.description ? ` (${def.description})` : "";
		warnings.push(
			`gives ${target} the connection ${name}${desc}: ${[
				reads.length ? `reads ${reads.join(", ")}` : "",
				writes.length ? `writes ${writes.join(", ")}, which need your approval unless you start a fresh-session run` : "",
			]
				.filter(Boolean)
				.join("; ")}. The credential stays with the house`,
		);
	}
	// A job runs a program: each one added or changed says so, in the owner's words for it.
	const jobWas = new Map((before?.jobs ?? []).map((j) => [j.id, j]));
	for (const j of parsed.jobs) {
		if (JSON.stringify(jobWas.get(j.id)) === JSON.stringify(j)) continue;
		// A caller that cannot look at scripts/ gets a refusal, not a pass. An unchanged job is left to the check at each fire.
		const problem = scriptProblem ? scriptProblem(j.script) : "the scripts folder cannot be checked here";
		if (problem) throw new Error(`job ${j.id} names script ${j.script}: ${problem}`);
		warnings.push(`runs script ${j.script} on cron ${j.cron} (job ${j.id}, output to ${j.to === "persona" ? target : owner.id})`);
	}
	for (const j of before?.jobs ?? []) if (!parsed.jobs.some((x) => x.id === j.id)) warnings.push(`stops job ${j.id} (script ${j.script})`);
	const sh = parsed.shell;
	// Every proposal that keeps a block checks its paths, so a file that would not load is never approved again.
	for (const key of ["write", "read"] as const)
		for (const p of sh?.[key] ?? []) {
			// A caller that cannot look at the disk gets a refusal, not a pass.
			const problem = shellProblem ? shellProblem(p) : "cannot be checked here";
			// A folder gone since is only left out at load, as there: it blocks no other edit, but is never added anew.
			if (problem === "does not exist" && before?.shell?.[key].includes(p)) continue;
			if (problem) throw new Error(`bots.shell.${key}: ${p} ${problem}`);
		}
	// Shell runs as the owner: a grant or a change of its limits spells them out in full, and what it newly reaches.
	warnings.push(...shellGrantLines(target, before, parsed, mcpCheck, owner.named ? owner.name : ""));
	if (parsed.tools.includes("browser") && !before?.tools.includes("browser")) warnings.push(browserGrantLine(target, parsed, true, mcpCheck.catalog));
	// persona.md's text is read as his words by every browser step, so an edit of it is an edit of what the browser may do.
	if (parsed.tools.includes("browser") && before?.tools.includes("browser") && parsed.body !== before.body) warnings.push(`changes the text of ${target}'s persona.md, which counts as your words for browser steps in every run, scheduled ones too`);
	for (const e of globs) warnings.push(globWarning(target, e, mcpCheck, parsed.session, g));
	// A glob counts as holding a gated tool even when all it matches today are reads.
	if (globs.length && !g.holdsGated(before ?? none)) warnings.push(`holding a glob, ${target} waits for your Keep for its memory notes, skills and schedule changes from a run you did not start`);
	// A write grant counts as holding a gated tool as a glob does.
	const newWrites = Object.entries(parsed.connections).some(([c, ops]) => ops.some((o) => g.isWrite(c, o) && !before?.connections[c]?.includes(o)));
	if (newWrites && !g.holdsGated(before ?? none)) warnings.push(`holding a write grant, ${target} waits for your Keep for its memory notes, skills and schedule changes from a run you did not start`);
	// A block set or changed while shell is off waits in the file: say so, rather than the plain note an unrelated edit gets.
	const blockChanged = JSON.stringify(front(content).bots && (front(content).bots as Record<string, unknown>).shell) !== JSON.stringify(base === null ? undefined : (front(base).bots as Record<string, unknown> | undefined)?.shell);
	for (const w of parsed.warnings) warnings.push(w === SHELL_KEPT && blockChanged ? "sets shell settings that take effect only when shell is on; turning shell on lists them in full" : w);
	return warnings;
}

/** The other personas whose persona.md names `target` as a word (any case), sorted. */
export function naming(house: House, target: string): string[] {
	const out: string[] = [];
	let names: string[] = [];
	try {
		names = fs.readdirSync(path.join(house.root, "personas"));
	} catch {
		return out;
	}
	const re = new RegExp(`(^|[^a-z0-9_-])${target.replace(/[-]/g, "\\-")}($|[^a-z0-9_-])`);
	for (const id of names.sort()) {
		if (id === target || !PERSONA.test(id)) continue;
		try {
			if (re.test(fs.readFileSync(path.join(house.personaDir(id), "persona.md"), "utf8").toLowerCase())) out.push(id);
		} catch {}
	}
	return out;
}

/** Checks a delete proposal. Throws why it is refused; returns the warnings. */
export function checkDelete(house: House, target: string, reason: string, requestedBy: string[]): string[] {
	if (!PERSONA.test(target)) throw new Error(`${JSON.stringify(target)} is not a persona id`);
	if (target === ADMIN) throw new Error("the admin cannot be deleted");
	if (!fs.existsSync(path.join(house.personaDir(target), "persona.md"))) throw new Error(`there is no persona ${target}`);
	if (!reason.trim()) throw new Error("the reason is empty");
	if (hasHidden(reason)) throw new Error("it has control, bidi or zero-width characters");
	// bots' own notices may share the batch; any other persona's message means the owner did not ask alone.
	const askers = requestedBy.filter((s) => s !== "bots");
	if (!askers.length || askers.some((s) => s !== house.owner.id))
		throw new Error(`a delete needs ${house.owner.name}'s own request in this run. Call bots_ask with "Delete ${target}? Reply yes and I will propose it." and end your turn`);
	return naming(house, target).map((id) => `${id}'s persona.md still names ${target}`);
}

/** The warning when anyone but the owner sent the messages behind a proposal. */
export function sendersWarning(senders: string[], ownerId: string): string | undefined {
	const others = senders.filter((s) => s !== ownerId);
	return others.length ? `asked for by ${others.join(", ")}, not by you` : undefined;
}

export type Losses = { memory_bytes: number; memory_lines: number; own_schedules: { id: string; what: string; note: string }[]; alex_schedules: number; inbox_waiting: number };

/** What deleting `target` would move to the archive, from its files. */
export function losses(house: House, target: string, base: string): Losses {
	let memory = "";
	try {
		memory = fs.readFileSync(path.join(house.personaDir(target), "memory.md"), "utf8");
	} catch {}
	const own = loadOwn(house.personaDir(target), Date.now());
	const { messages, errors } = house.scan(target);
	const s = (front(base).bots as { schedule?: unknown } | undefined)?.schedule;
	return {
		memory_bytes: Buffer.byteLength(memory),
		memory_lines: memory ? memory.replace(/\n$/, "").split("\n").length : 0,
		own_schedules: own.entries.map((e) => ({ id: e.id, what: describe(e), note: e.note })),
		alex_schedules: typeof s === "string" ? 1 : Array.isArray(s) ? s.length : 0,
		inbox_waiting: messages.length + errors.length,
	};
}

export function lossesSummary(l: Losses): string {
	const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
	return `its memory (${n(l.memory_lines, "line")}), ${n(l.own_schedules.length + l.alex_schedules, "schedule")} and ${n(l.inbox_waiting, "unread message")}`;
}

/** archive/personas/<id>-<YYYYMMDD-HHMMSS>, with -2, -3, ... when that is taken. */
export function archiveDest(house: House, id: string, now: number): string {
	const d = new Date(now);
	const stem = `${id}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
	const archive = path.join(house.root, "archive", "personas");
	let dest = path.join(archive, stem);
	for (let n = 2; fs.existsSync(dest); n++) dest = path.join(archive, `${stem}-${n}`);
	return dest;
}

/** Pending proposals. done/ is authoritative: a pending file left beside its answer (a crash in finish) is removed. */
export function readPending(house: House): Proposal[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}
export function readProposal(house: House, id: string): { p: Proposal; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const p = written(readCardFile(path.join(dir, `${id}.json`), id, isProposal, "a proposal"));
		if (p) return { p, done };
	}
	return undefined;
}
/** Whether a parsed file has every field `toJson`, `proposedNotice`, `checkDelete` and the runtime read. */
/** A record from before deletes existed has no `action`: it was a write, and is read as one (a reader's else-branch would take it for a delete). */
function written<T extends Proposal | undefined>(p: T): T {
	if (p && (p as { action?: string }).action === undefined) p.action = "write";
	return p;
}

export function isProposal(p: unknown): p is Proposal {
	if (typeof p !== "object" || p === null || Array.isArray(p)) return false;
	const o = p as Record<string, unknown>;
	const strs = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
	for (const k of ["id", "from", "run", "target", "content", "reason", "hash", "asked_at"]) if (typeof o[k] !== "string") return false;
	// A record from before deletes existed has no `action`; it was a write, and `written` says so before any reader sees it.
	return (o.action === undefined || o.action === "write" || o.action === "delete") && (o.base === null || typeof o.base === "string") && strs(o.requested_by) && strs(o.warnings) && (o.approved_at === undefined || typeof o.approved_at === "string") && (o.notes === undefined || strs(o.notes)) && (o.source === undefined || typeof o.source === "string") && (o.skills === undefined || (Array.isArray(o.skills) && o.skills.every((k) => k && typeof k === "object" && ["name", "summary", "body"].every((f) => typeof (k as Record<string, unknown>)[f] === "string"))));
}

function readDir(dir: string): Proposal[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: Proposal[] = [];
	for (const n of names.sort()) {
		if (n.startsWith(".") || !n.endsWith(".json")) continue;
		const p = written(readCardFile(path.join(dir, n), n.slice(0, -5), isProposal, "a proposal"));
		if (p) out.push(p);
	}
	return out;
}

export function writePending(house: House, p: Proposal): void {
	writeAtomic(path.join(dirs(house).pending, `${p.id}.json`), JSON.stringify(p, null, 2));
}

/** Moves a proposal to done/ with its decision. */
export function finish(house: House, p: Proposal, decision: string, note: string | undefined, now: number): void {
	p.decision = decision;
	p.decided_at = localIso(now);
	if (note !== undefined) p.note = note;
	writeAtomic(path.join(dirs(house).done, `${p.id}.json`), JSON.stringify(p, null, 2));
	fs.rmSync(path.join(dirs(house).pending, `${p.id}.json`), { force: true });
}

/** The approvals list entry: the snapshot, its diff and how to answer (the Rust daemon's proposal JSON). */
export function toJson(house: House, p: Proposal, running: boolean) {
	const d = unified(p.base ?? "", p.content);
	return {
		kind: "persona",
		id: p.id,
		persona: p.from,
		run: p.run,
		requested_by: p.requested_by,
		action: p.action === "delete" ? "delete" : "edit",
		resources: [file(p)],
		target: p.target,
		new: p.base === null,
		reason: p.reason,
		content: p.content,
		base: p.base,
		diff: d.text,
		additions: d.additions,
		deletions: d.deletions,
		warnings: p.warnings,
		hash: p.hash,
		asked_at: p.asked_at,
		...(p.source !== undefined ? { import: true, source: p.source, skills: p.skills ?? [], notes: p.notes ?? [] } : {}),
		...(p.action === "delete" ? { loses: losses(house, p.target, p.base ?? ""), running, approved: !!p.approved_at } : {}),
	};
}

/** The owner's notice about a new proposal. */
export function proposedNotice(house: House, p: Proposal): string {
	const warn = p.warnings.length ? ` Warnings: ${p.warnings.join("; ")}.` : "";
	const reason = escapeControls(clause(p.reason));
	if (p.action === "write")
		return `admin proposes to ${what(p)} ${file(p)} (${requested(p)}): ${reason}.${warn} Proposal ${p.id}; read the diff and approve or reject it on the Approvals page.`;
	return `admin proposes to DELETE persona ${p.target} (${requested(p)}): ${reason}. It stops; ${lossesSummary(losses(house, p.target, p.base ?? ""))} move to archive/personas/.${warn} Proposal ${p.id}; approve or reject it on the Approvals page.`;
}

export type ProposalsEnv = {
	house: House;
	now(): number;
	log(line: string): void;
	name(id: string): string;
	notice(text: string, id?: string, about?: string): void;
	/** A message from bots to a persona (the admin) about its proposal, when it still exists. */
	tell(who: string, text: string, id: string): void;
	emit(type: string, persona: string | null, run: string | null, data: unknown): void;
	kick(): void;
	/** The persona has a run going: a delete waits for it to end. */
	running(id: string): boolean;
	/** Moves a persona to the archive and archives its conversation; the archive path, relative to the house. */
	archive(id: string): Promise<string>;
};

/** The owner's answer to a proposal and what follows it: persona.md written or the persona archived, the admin told. */
export class Proposals {
	private env: ProposalsEnv;
	/** Delete proposals being carried out: the folder is moved and the conversation archived across an await, and a Cancel then must not say kept. */
	private readonly deleting = new Set<string>();

	constructor(env: ProposalsEnv) {
		this.env = env;
	}

	/** The kind as the Approvals list and the runtime's answer see it. Admin's proposals tell the owner themselves, so the kind adds quietly. */
	kind(): CardKind<Proposal> {
		const env = this.env;
		return {
			kind: "persona",
			id: /^prop_[0-9A-Z]{26}$/,
			pending: () => readPending(env.house),
			json: (p) => toJson(env.house, p, env.running(p.target)),
			who: (p) => ({ persona: p.from, run: p.run }),
			answer: (id, decision, body) => this.answer(id, decision, body),
		};
	}

	/** The proposal is stale: the admin hears, the card goes, and the owner is told what to do. */
	private stale(p: Proposal, why: string): { status: number; body: unknown } {
		finish(this.env.house, p, "stale", why, this.env.now());
		this.env.tell(p.from, `Your proposal ${p.id} was not applied: ${why}. Read it again and propose anew if the change still matters.`, `stale-${p.id}`);
		// One the owner approved and then lost to a change (a delete held for a running persona): he is told, once, since his page showed it as approved.
		if (p.approved_at) this.env.notice(`The ${p.action === "delete" ? "deletion of" : "change to"} ${this.env.name(p.target)} you approved (proposal ${p.id}) was not applied: ${escapeControls(why)}. Ask admin to propose it again if you still want it.`, `stale-alex-${p.id}`, p.target);
		this.env.emit("approval.removed", ADMIN, p.run, { id: p.id });
		return { status: 409, body: { error: `${p.target} changed since admin proposed this; ask admin to propose again` } };
	}


	/** The owner's answer to a proposal: `once` (with the hash it was shown) applies it, `reject` drops it. */
	async answer(id: string, decision: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
		const found = /^prop_[0-9A-Z]{26}$/.test(id) ? readProposal(this.env.house, id) : undefined;
		if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
		const p = found.p;
		if (this.deleting.has(id)) return { status: 409, body: { error: `${p.target} is being deleted now, so it can no longer be kept` } };
		if (decision === "reject") {
			const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : undefined;
			const tail = message ? `: ${escapeControls(message.trim().replace(/\.+$/, ""))}` : "";
			finish(this.env.house, p, "rejected", message, this.env.now());
			this.env.tell(p.from, `${cap(this.env.house.owner.name)} rejected your proposal ${id} for ${file(p)}${tail}.`, `rejected-${id}`);
			this.env.emit("approval.removed", ADMIN, p.run, { id });
			return { status: 200, body: { ok: true } };
		}
		if (typeof body.hash !== "string") return { status: 400, body: { error: "approving a proposal needs its hash" } };
		if (body.hash !== p.hash) return { status: 409, body: { error: `the proposal for ${p.target} is not the one you saw; reload the page and look again` } };
		// Answered already: a second approve while the first applies must not see the half-done result and call it stale.
		if (p.approved_at) return { status: 409, body: { error: `the proposal for ${p.target} is already approved and being applied` } };
		const target = path.join(this.env.house.personaDir(p.target), "persona.md");
		let now: string | null = null;
		try {
			now = fs.readFileSync(target, "utf8");
		} catch {}
		if (p.action === "write") {
			if (now !== p.content && now !== p.base) return this.stale(p, `${file(p)} changed since this was proposed`);
			// The owner's answer is recorded before the file changes, so recovery acts on his answer, never on file state.
			p.approved_at = localIso(this.env.now());
			writePending(this.env.house, p);
			this.applyWrite(p);
			return { status: 200, body: { ok: true } };
		}
		if (now === null) return this.stale(p, `${file(p)} is gone`);
		if (now !== p.base) return this.stale(p, `personas/${p.target}/persona.md changed since this was proposed`);
		p.approved_at = localIso(this.env.now());
		writePending(this.env.house, p);
		if (this.env.running(p.target)) {
			this.env.emit("approval.changed", ADMIN, p.run, { id });
			return { status: 202, body: { ok: true, deferred: true, message: `approved; ${p.target} is deleted when its current run ends` } };
		}
		const archived = await this.applyDelete(p);
		return { status: 200, body: { ok: true, archived_to: archived } };
	}

	/** Carries out what the owner approved and the last process did not finish. Only his answer (approved_at) counts; file state alone never does. */
	async reconcile(): Promise<void> {
		for (const p of readPending(this.env.house)) {
			if (!p.approved_at || this.deleting.has(p.id)) continue;
			let now: string | null = null;
			try {
				now = fs.readFileSync(path.join(this.env.house.personaDir(p.target), "persona.md"), "utf8");
			} catch {}
			if (p.action === "write") {
				if (now === p.content || now === p.base) this.applyWrite(p);
				else this.stale(p, `${file(p)} changed since this was proposed`);
			} else if (!this.env.running(p.target)) {
				if (!fs.existsSync(this.env.house.personaDir(p.target))) this.approved(p, `${cap(this.env.house.owner.name)} approved your proposal ${p.id}: ${p.target} is deleted.`);
				else if (now !== p.base) this.stale(p, `personas/${p.target}/persona.md changed since this was approved`);
				else await this.applyDelete(p);
			}
		}
	}

	/** Writes an approved proposal's persona.md (unless it already holds it) and finishes the proposal. */
	private applyWrite(p: Proposal): void {
		const target = path.join(this.env.house.personaDir(p.target), "persona.md");
		let now: string | null = null;
		try {
			now = fs.readFileSync(target, "utf8");
		} catch {}
		// An import's skills go first: a crash between them and persona.md leaves the proposal approved, and recovery writes both again.
		if (p.skills?.length) {
			this.env.house.ensurePersona(p.target);
			for (const s of p.skills) {
				const old = skillText(this.env.house, p.target, s.name);
				const after = writeSkill(this.env.house, p.target, s.name, s.summary, s.body);
				if (old !== after) logChange(this.env.house, { id: `skill_${p.id}_${s.name}`, at: new Date(this.env.now()).toISOString(), persona: p.target, name: s.name, action: old === undefined ? "created" : "updated", by: this.env.house.owner.id, diff: skillDiff(old ?? "", after) });
			}
		}
		if (now !== p.content) {
			this.env.house.ensurePersona(p.target);
			markPersonaWrite(this.env.house, p.target, p.content);
			writeAtomic(target, p.content);
		}
		this.approved(p, `${cap(this.env.house.owner.name)} approved your proposal ${p.id}: ${file(p)} is written and loads within a few seconds.`);
		this.env.kick();
	}

	private approved(p: Proposal, told: string): void {
		finish(this.env.house, p, "approved", undefined, this.env.now());
		this.env.tell(p.from, told, `approved-${p.id}`);
		this.env.emit("approval.removed", ADMIN, p.run, { id: p.id });
	}

	private async applyDelete(p: Proposal): Promise<string> {
		this.deleting.add(p.id);
		try {
			return await this.carryOutDelete(p);
		} finally {
			this.deleting.delete(p.id);
		}
	}

	private async carryOutDelete(p: Proposal): Promise<string> {
		const t = p.target;
		const archived = await this.env.archive(t);
		const names = naming(this.env.house, t);
		const still =
			names.length === 0
				? ""
				: names.length === 1
					? ` ${names[0]}'s persona.md still names ${t}; propose a change to it if that should go too.`
					: ` ${names.join(", ")} still name ${t} in their persona.md; propose a change to each if that should go too.`;
		p.archived = archived;
		this.approved(p, `${cap(this.env.house.owner.name)} approved your proposal ${p.id}: ${t} is deleted and its directory is in ${archived}.${still}`);
		this.env.log(`EVENT deleted ${t} to ${archived}`);
		this.env.kick();
		return archived;
	}
}
