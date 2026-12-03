// The Setup page's tool switches: what each `bots.tools` opt-in is called, what the page says before it turns on, whether it can turn at all
// (from one read of persona.md), the change itself, and the ledger of changes Activity shows. The file is changed by persona-edit.ts and the
// sentences come from proposal.ts, the same code the Admin card uses.
import path from "node:path";
import type { LimitDefaults } from "./config.ts";
import { appendOnce, readTailLines } from "./memory-log.ts";
import { PERSONA, type House } from "./house.ts";
import { formatDuration } from "./config.ts";
import type { Effect } from "./plugin-api.ts";
import type { ToolCatalog } from "./plugin.ts";
import { ADMIN, CORE_OPT_INS, effectiveRunsOn, loadPersona, optInNames, type McpCheck, type Persona } from "./persona.ts";
import { EditRefused, FileChanged, readPersonaForEdit, readRefusal, withRunsOn, withTools, writePersona, type PersonaRead } from "./persona-edit.ts";
import { runsOnSentences } from "./runs-on.ts";
import { browserGrantLine, shellGrantLines, toolRiskLines } from "./proposal.ts";
import { ADMIN_TOOLS, DISPLAY_TOOLS, FILE_TOOLS, HOUSE_TOOLS, OPT_IN_GIVES, SURFACE_TOOLS } from "./tools/index.ts";

export type CoreOptIn = (typeof CORE_OPT_INS)[number];

/** What the page calls each opt-in, and one line of what it does. Names and descriptions, not warnings: the warnings come from the card's code. */
export const TOOL_INFO: Record<CoreOptIn, { label: string; line: string }> = {
	shell: { label: "Shell", line: "Runs commands on this Mac in a sandbox" },
	build: { label: "Code changes", line: "Asks for a change to the bots' own code, to be reviewed before it is merged" },
	script_propose: { label: "Script proposals", line: "Asks you to install scripts, each on a card you approve" },
	browser: { label: "Browser", line: "Opens public pages in a browser kept apart from this Mac, and can take screenshots" },
};

export const ADMIN_FIXED = "Admin's tools are fixed: it reads the personas and proposes changes for you to approve.";
export const MAX_BODY = 64 * 1024;

export type ToolRow = {
	tool: string;
	label: string;
	line: string;
	/** A plugin's tool: which plugin, and what it declares (the core enforces it; Bots cannot check it). */
	plugin?: { name: string; effect: Effect; taints: boolean };
	/** A name in persona.md that no plugin gives: it is not offered, and can only be turned off. */
	missing?: true;
	on: boolean;
	can: boolean;
	why?: string;
	/** Set only on a tool that is on and cannot run now: this computer cannot run it (src/platform.ts) or its plugin says why not. The page says so under the row. */
	unavailable?: string;
	/** What turning it on would add, the card's own sentences. */
	warnings: string[];
	/** Other things to read before the change: waiting cards, a build. */
	notes: string[];
	/** Warnings or notes: the page asks first, and the API wants `confirm: true`. */
	confirm: boolean;
};

/** What the page needs from the runtime. Everything is read now, so a row is the state of one moment. */
export type ToggleEnv = {
	house: House;
	mcpCheck(): McpCheck;
	limits: LimitDefaults;
	name(id: string): string;
	/** Why a persona may not lose a plugin's opt-in now (its open work), or undefined (src/plugin-house.ts release). */
	release?(plugin: string, optIn: string, persona: string): string | undefined;
	/** Cards that wait for the persona's persona.md to be what they were made against. */
	waiting(id: string): number;
	/** Why the tool cannot run in this house, or undefined: only what the code already checks. */
	unavailable(tool: string): string | undefined;
	/** Why the computer itself cannot run a tool that is on (shell and build off a Mac), or undefined: what the row says while the tool is held. Absent: always undefined. */
	notHere?(tool: string): string | undefined;
	/** Whether a shell turned on here goes into a workspace of its own (the container system is ready on this Mac). Absent: never. */
	workspaceFirst?(): boolean;
};

/** A loader message for the owner: it says persona.md where the page says its setup. */
const ownerWords = (m: string) => m.replaceAll("persona.md", "its setup");

/** Why a kept `bots.shell` block does not load, from the loader's message, in the owner's words. */
function shellBlockWhy(detail: string): string {
	const ask = (what: string) => `Ask Admin to take ${what} out of its shell settings.`;
	let m = /^bots\.shell\.connections: (\S+) is not open to a shell/.exec(detail);
	if (m) return `Its saved shell settings use the app ${m[1]}, which is not open to a shell. ${ask(m[1])}`;
	m = /^bots\.shell\.connections: no connection (\S+) /.exec(detail);
	if (m) return `Its saved shell settings use the app ${m[1]}, which no longer exists. ${ask(m[1])}`;
	m = /^bots\.shell\.(write|read): (.+?) ((?:is in|holds) .*)$/.exec(detail);
	if (m) return `Its saved shell settings let it ${m[1] === "write" ? "write to" : "read"} ${m[2]}, which ${m[3]}. ${ask("it")}`;
	return `Its saved shell settings no longer load: ${ownerWords(detail).replaceAll("bots.shell.", "").replaceAll("`", "").replace("only the owner adds", "only you add")}. Ask Admin to change or remove them first.`;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

const WORKSPACE_LINE = "Runs commands in a workspace of its own, a container on this Mac that keeps its files";

/** A row for each opt-in, from this one reading of the file. */
export function toolRows(env: ToggleEnv, id: string, text: string, before: Persona): { rows: ToolRow[]; trials: Map<string, { text: string; persona: Persona }> } {
	const load = (t: string) => loadPersona(env.house.root, id, t, env.mcpCheck(), env.limits);
	const who = env.name(id);
	const waiting = env.waiting(id);
	const catalog = env.mcpCheck().catalog;
	const trials = new Map<string, { text: string; persona: Persona }>();
	const names = optInNames(catalog);
	// A name persona.md holds that nothing gives (a plugin that is gone) is a row too, so it can be turned off.
	const rows = [...names, ...before.tools.filter((t) => !names.includes(t))].map((tool): ToolRow => {
		const on = before.tools.includes(tool);
		const info = (TOOL_INFO as Record<string, { label: string; line: string } | undefined>)[tool];
		const given = catalog?.get(tool);
		const base = given
			? { label: given.label, line: given.line, plugin: { name: given.plugin, effect: given.effect, taints: given.taints } }
			: info ?? { label: tool, line: "No plugin in bots.yaml gives it, so it is not offered", missing: true as const };
		// A tool that is on and cannot run says why under its row: the computer cannot (shell, build), or a plugin says its program is not here.
		const here = on ? env.notHere?.(tool) ?? given?.available() : undefined;
		// A shell that cannot run here is not a sandbox, on or off: its line says what it is and nothing of where.
		// A shell that is on says where it runs: the Mac's sandbox line is the default's.
		const place = tool === "shell" && on ? effectiveRunsOn(before) : undefined;
		const placeLine = place === "workspace" ? { line: WORKSPACE_LINE } : place === "container" ? { line: "Runs commands in a throwaway container on this Mac" } : {};
		const row: ToolRow = { tool, ...base, ...placeLine, ...(tool === "shell" && env.notHere?.(tool) ? { line: "Runs commands" } : {}), on, can: true, ...(here ? { unavailable: here } : {}), warnings: [], notes: [], confirm: false };
		const no = (why: string): ToolRow => ({ ...row, can: false, why });
		// A write plugin tool already on for a persona that keeps one conversation (a hand edit) can never run: the row says so as it does for the same tool off.
		if (on && !here && given?.effect === "write" && before.session !== "fresh")
			row.unavailable = `It keeps one conversation from run to run, and ${given.label} acts outside the house, which only a run of a fresh persona may do, so it would never run.`;
		if (!on) {
			const gone = env.unavailable(tool);
			if (gone) return no(gone);
			if (tool === "browser" && before.session !== "fresh")
				return no("It keeps one conversation from run to run, and the browser needs a fresh start every run, so a page cannot stay in its conversation. Ask Admin to make it start each run fresh first.");
			if (given?.effect === "write" && before.session !== "fresh")
				return no(`It keeps one conversation from run to run, and ${given.label} acts outside the house, which only a run of a fresh persona may do, so it would never run. Ask Admin to make it start each run fresh first.`);
		} else {
			// A plugin's opt-in may hold open work for the persona (a task): its plugin says why it cannot go yet.
			const held = given?.gives ? env.release?.(given.plugin, tool, id) : undefined;
			if (held) return no(held);
			if (before.workers?.tools.includes(tool)) return no("Its helpers use it. Ask Admin to take it from its helpers first.");
		}
		const next = on ? before.tools.filter((t) => t !== tool) : [...before.tools, tool];
		let trial: { text: string; persona: Persona };
		try {
			const t = withTools(text, next, load);
			trial = { text: t.text, persona: t.persona };
		} catch (err) {
			if (!(err instanceof EditRefused)) throw err;
			// Shell back on with a block it kept: the block is checked now, and a connection deleted or a path refused since says so here.
			if (tool === "shell" && !on && err.reason === "load") return no(shellBlockWhy(err.detail ?? ""));
			return no(ownerWords(err.message));
		}
		// A path the block names that is gone: the card refuses it, so the page does too.
		if (tool === "shell" && !on) {
			const gone = trial.persona.warnings.map((w) => /^bots\.shell\.(write|read): (.+) does not exist; shell leaves it out$/.exec(w)).find(Boolean);
			if (gone) return no(`Its saved shell settings let it ${gone[1] === "write" ? "write to" : "read"} ${gone[2]}, which does not exist on this Mac. Ask Admin to take it out of its shell settings, or create the folder first.`);
		}
		// A shell turned on for a persona that names no place, and lists no Mac folder for it, works in a workspace of its own where the
		// container system is ready: the place with the least reach of this Mac that can still install what it needs (docs/shell.md).
		const toWorkspace = tool === "shell" && !on && before.runsOn === undefined && !trial.persona.shell?.write.length && !trial.persona.shell?.read.length && env.workspaceFirst?.() === true;
		if (toWorkspace) {
			try {
				trial = withRunsOn(trial.text, "workspace", load);
			} catch (err) {
				if (!(err instanceof EditRefused)) throw err;
			}
		}
		const inWorkspace = toWorkspace && trial.persona.runsOn === "workspace";
		if (inWorkspace) row.line = WORKSPACE_LINE;
		trials.set(tool, trial);
		if (!on) {
			const grants = shellGrantLines(who, before, trial.persona, env.mcpCheck(), "");
			// The Mac sandbox's line does not say what a workspace is: its own sentence takes that place.
			if (inWorkspace && grants.length) grants[0] = `gives ${who} a shell in a workspace of its own: ${runsOnSentences(trial.persona).workspace}`;
			row.warnings = [
				...toolRiskLines(who, before, trial.persona, catalog),
				...grants,
				...(tool === "browser" ? [browserGrantLine(who, trial.persona, false, catalog)] : []),
			];
		}
		if (waiting) row.notes.push(`${waiting} ${plural(waiting, "card", "cards")} for ${who} on Approvals ${plural(waiting, "was", "were")} made against its current setup and cannot be approved after this change; ${plural(waiting, "it", "they")} will have to be asked for again.`);
		const need = !on ? given?.minTimeoutMs : undefined;
		if (need !== undefined && need > before.timeoutMs) row.notes.push(`${given!.label} needs runs of at least ${formatDuration(need)}; ${who}'s runs have ${formatDuration(before.timeoutMs)}. Ask Admin to raise its timeout.`);
		if (tool === "build" && on) row.notes.push(`A build of ${who} that is queued fails with a notice to you; one that is running finishes.`);
		row.confirm = row.warnings.length > 0 || row.notes.length > 0;
		return row;
	});
	return { rows, trials };
}

/** Where each tool a persona holds shows on the page: a switch, fixed, or granted by Admin. Every name lands in exactly one place. */
export function classifyTools(held: readonly string[], connectionCall: string, workerTools: readonly string[] = [], catalog?: ToolCatalog): { fixed: string[]; switches: Record<string, string[]>; byAdmin: { helpers: string[]; connections: string[]; mcp: string[] } } {
	const fixed: string[] = [];
	const switches: Record<string, string[]> = {};
	const byAdmin = { helpers: [...workerTools] as string[], connections: [] as string[], mcp: [] as string[] };
	const gives = Object.entries(OPT_IN_GIVES);
	for (const name of held) {
		if ((HOUSE_TOOLS as readonly string[]).includes(name) || (SURFACE_TOOLS as readonly string[]).includes(name) || (DISPLAY_TOOLS as readonly string[]).includes(name) || (FILE_TOOLS as readonly string[]).includes(name) || (ADMIN_TOOLS as readonly string[]).includes(name)) fixed.push(name);
		else if ((CORE_OPT_INS as readonly string[]).includes(name) || catalog?.has(name)) (switches[name] ??= []).push(name);
		else if (gives.some(([, g]) => (g as readonly string[]).includes(name))) {
			const owner = gives.find(([, g]) => (g as readonly string[]).includes(name))![0];
			(switches[owner] ??= []).push(name);
		} else if (name === "bots_spawn") byAdmin.helpers.push(name);
		else if (name === connectionCall) byAdmin.connections.push(name);
		else byAdmin.mcp.push(name);
	}
	return { fixed, switches, byAdmin };
}

export type ToolsView = {
	hash: string | null;
	/** Admin: nothing is a switch. */
	fixed_note?: string;
	/** Why nothing can change now: the file does not load or cannot be read. */
	blocked?: string;
	always: string[];
	rows: ToolRow[];
	by_admin: { group: "helpers" | "connections" | "mcp"; tools: string[] }[];
};

/** The tools section of the setup JSON, from one read of persona.md. `held` is toolNames() for the persona. */
export function toolsView(env: ToggleEnv, id: string, held: readonly string[], connectionCall: string): ToolsView {
	const read = readPersonaForEdit(env.house, id);
	const view: ToolsView = { hash: read.kind === "ok" ? read.sha : null, always: [], rows: [], by_admin: [] };
	const sorted = classifyTools(held, connectionCall, [], env.mcpCheck().catalog);
	view.always = sorted.fixed;
	if (id === ADMIN) {
		view.fixed_note = ADMIN_FIXED;
		return view;
	}
	if (read.kind !== "ok") {
		view.blocked = readRefusal(read, env.name(id));
		return view;
	}
	let before: Persona;
	try {
		before = loadPersona(env.house.root, id, read.text, env.mcpCheck(), env.limits);
	} catch (err) {
		view.blocked = `${env.name(id)}'s setup does not load now: ${ownerWords((err as Error).message)}. Ask Admin.`;
		return view;
	}
	view.rows = toolRows(env, id, read.text, before).rows;
	const helpers = classifyTools(held, connectionCall, before.workers?.tools ?? [], env.mcpCheck().catalog).byAdmin;
	for (const group of ["helpers", "connections", "mcp"] as const) if (helpers[group].length) view.by_admin.push({ group, tools: helpers[group] });
	return view;
}

export type ToolChange = {
	id: string;
	at: string;
	persona: string;
	by: string;
	via: "setup" | "apps";
	tool: string;
	action: "on" | "off";
	before: string[];
	after: string[];
	/** The sentences in force when it was written, which are not always the ones the page showed (`confirm` is not bound to them). */
	warnings: string[];
};

export const toolChangesFile = (house: House) => path.join(house.runsDir(), "tool-changes.jsonl");
export const MAX_TOOL_CHANGES = 200;
export const MAX_TOOL_CHANGE_BYTES = 512 * 1024;

/** Appends the change unless one with its id is in the ledger's tail. */
export const logToolChange = (house: House, change: ToolChange): boolean => appendOnce(toolChangesFile(house), change.id, change);

/** The newest changes, oldest first, from the ledger's last 512 KB; lines that do not parse are skipped. */
export function readToolChanges(house: House, opts: { records?: number; bytes?: number } = {}): ToolChange[] {
	const out: ToolChange[] = [];
	for (const line of readTailLines(toolChangesFile(house), { records: opts.records ?? MAX_TOOL_CHANGES, bytes: opts.bytes ?? MAX_TOOL_CHANGE_BYTES })) {
		try {
			const c = JSON.parse(line) as ToolChange;
			if (typeof c?.id === "string" && typeof c.persona === "string" && typeof c.tool === "string" && (c.action === "on" || c.action === "off") && Array.isArray(c.before) && Array.isArray(c.after)) out.push(c);
		} catch {}
	}
	return out;
}

export type Answer = { status: number; body: Record<string, unknown> };

/**
 * The owner's change of one tool. Synchronous from the read of persona.md to the rename, so nothing else in this process runs between them;
 * `hash` guards against another tab or an edit by hand. `ulid` names the ledger line, `now` stamps it.
 */
export function setTool(env: ToggleEnv, id: string, body: Record<string, unknown> | undefined, extra: { ulid(): string; now(): number; log(line: string): void; afterWrite(): void }): Answer {
	const refuse = (status: number, error: string, more: Record<string, unknown> = {}): Answer => ({ status, body: { error, ...more } });
	if (!PERSONA.test(id)) return refuse(400, "bad persona id");
	if (id === ADMIN) return refuse(403, "Admin's tools are fixed.");
	const tool = body?.tool;
	if (typeof tool !== "string" || typeof body?.on !== "boolean" || typeof body?.hash !== "string" || (body.confirm !== undefined && typeof body.confirm !== "boolean"))
		return refuse(400, 'The body must be {"tool", "on", "hash"}, and "confirm": true where the page asked first.');
	const switches = optInNames(env.mcpCheck().catalog);
	const name = env.name(id);
	const read: PersonaRead = readPersonaForEdit(env.house, id);
	if (read.kind !== "ok") return refuse(read.kind === "missing" ? 404 : 409, readRefusal(read, name));
	let before: Persona;
	try {
		before = loadPersona(env.house.root, id, read.text, env.mcpCheck(), env.limits);
	} catch (err) {
		return refuse(409, `${name}'s setup does not load now: ${ownerWords((err as Error).message)}. Ask Admin.`);
	}
	// A name nothing gives can be turned off where persona.md holds it, and never on.
	if (!switches.includes(tool) && !(body.on === false && before.tools.includes(tool))) return refuse(400, `${tool.slice(0, 40)} is not a tool this page turns on and off (${switches.join(", ")}).`);
	// A repeat of what the file already says is harmless from any page, so it is answered before the hash is compared.
	if (before.tools.includes(tool) === body.on) return { status: 200, body: { ok: true, persona: id, tool, on: body.on, already: true, hash: read.sha } };
	if (read.sha !== body.hash) return refuse(409, `${name}'s setup changed while this page was open. The switches now show what it holds; try again.`);
	const { rows, trials } = toolRows(env, id, read.text, before);
	const row = rows.find((r) => r.tool === tool)!;
	if (!row.can) return refuse(409, row.why ?? `${row.label} cannot be changed here.`);
	if (row.confirm && body.confirm !== true) return refuse(409, `${body.on ? "Turning on" : "Turning off"} ${row.label} needs your confirmation.`, { warnings: row.warnings, notes: row.notes });
	const trial = trials.get(row.tool)!;
	try {
		writePersona(env.house, id, trial.text, read.sha);
	} catch (err) {
		if (err instanceof FileChanged) return refuse(409, `${name}'s setup changed while this page was open. The switches now show what it holds; try again.`);
		extra.log(`WARN tools ${id} ${body.on ? "+" : "-"}${tool} not written: ${(err as Error).message}`);
		return refuse(500, `${name}'s setup could not be written. Nothing was changed.`);
	}
	const changeId = `tools_${extra.ulid()}`;
	extra.log(`EVENT tools ${id} ${body.on ? "+" : "-"}${tool} (by ${env.house.owner.id})`);
	try {
		logToolChange(env.house, { id: changeId, at: new Date(extra.now()).toISOString(), persona: id, by: env.house.owner.id, via: "setup", tool, action: body.on ? "on" : "off", before: before.tools, after: trial.persona.tools, warnings: row.warnings });
	} catch (err) {
		extra.log(`WARN tools ${id}: the change was written but not logged: ${(err as Error).message}`);
	}
	// Off must be immediate: the persona map the next tool call checks is the one just read.
	try {
		extra.afterWrite();
	} catch (err) {
		extra.log(`WARN tools ${id}: written, but the sweep failed: ${(err as Error).message}`);
	}
	const after = readPersonaForEdit(env.house, id);
	return { status: 200, body: { ok: true, persona: id, tool, on: body.on, hash: after.kind === "ok" ? after.sha : null, change: changeId } };
}

