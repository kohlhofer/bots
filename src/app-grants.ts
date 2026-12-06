// The Apps page giving an MCP app to a persona, or taking it away: one whole-server entry in `bots.mcp`, written by persona-edit.ts with the
// same checks as the Setup page's tool switches, and a line in the same ledger (runs/tool-changes.jsonl, tool `app:<name>`). Only a connection
// of type mcp can be given here: an api connection is granted per operation, by Admin on a card. What asks first is unchanged: the gate reads
// the connection's own `reads`, and every other tool of it needs a card unless the owner started a fresh-session run.
import { gate } from "./gate.ts";
import { PERSONA } from "./house.ts";
import { ADMIN, loadPersona, type Persona } from "./persona.ts";
import { EditRefused, FileChanged, readPersonaForEdit, readRefusal, withMcp, writePersona } from "./persona-edit.ts";
import { logToolChange, type Answer } from "./setup-log.ts";
import type { ToggleEnv } from "./tool-toggles.ts";

/** What one persona row of an app shows: whether it holds the whole server, holds only some of its tools, and what the page says first. */
export type GrantRow = {
	persona: string;
	/** `bots.mcp` names the server whole. */
	on: boolean;
	/** Only some of its tools (`server/tool` or a glob): Admin set those, and the page leaves them to Admin. */
	partial: boolean;
	can: boolean;
	why?: string;
	warnings: string[];
	notes: string[];
	confirm: boolean;
	/** persona.md as read now, for the change: another tab or a hand edit since makes it stale. */
	hash: string | null;
};

const ownerWords = (m: string) => m.replaceAll("persona.md", "its setup");
const serverOf = (e: string) => e.split("/")[0];

/** persona.md's `bots.mcp` with `server` given whole (`on`) or taken away with every entry of it. */
export function grantEntries(mcp: readonly string[], server: string, on: boolean): string[] {
	const rest = mcp.filter((e) => serverOf(e) !== server);
	return on ? [...rest, server] : rest;
}

/** What turning it on would add, in the card's words: what of it only reads, what asks first, and the save rule a first gated tool brings. */
function grantWarnings(env: ToggleEnv, id: string, server: string, before: Persona): string[] {
	const check = env.mcpCheck();
	const def = check.connections?.connections.get(server);
	const g = gate(() => check.connections, (t) => check.catalog?.get(t)?.effect);
	const name = env.name(id);
	const reads = def?.type === "mcp" ? def.reads : [];
	const out = [`gives ${name} all of ${server}${def?.description ? ` (${def.description})` : ""}: ${reads.length ? `${reads.length} tool${reads.length === 1 ? "" : "s"} only read${reads.length === 1 ? "s" : ""}, and every other` : "every"} tool asks you first unless you start a fresh-session run. The credential stays with the house`];
	if (!g.holdsGated(before)) out.push(`holding it, ${name} waits for your Keep for its memory notes, skills and schedule changes from a run you did not start`);
	return out;
}

/** Each persona's row for one app, from one read of each persona.md. Admin has none: it gets no MCP servers. */
export function grantRows(env: ToggleEnv, server: string, personas: readonly string[]): GrantRow[] {
	const rows: GrantRow[] = [];
	for (const id of personas) {
		if (id === ADMIN) continue;
		const row: GrantRow = { persona: id, on: false, partial: false, can: true, warnings: [], notes: [], confirm: false, hash: null };
		const read = readPersonaForEdit(env.house, id);
		if (read.kind !== "ok") {
			rows.push({ ...row, can: false, why: readRefusal(read, env.name(id)) });
			continue;
		}
		row.hash = read.sha;
		let before: Persona;
		try {
			before = loadPersona(env.house.root, id, read.text, env.mcpCheck(), env.limits);
		} catch (err) {
			rows.push({ ...row, can: false, why: `${env.name(id)}'s setup does not load now: ${ownerWords((err as Error).message)}. Ask Admin.` });
			continue;
		}
		row.on = before.mcp.includes(server);
		row.partial = !row.on && before.mcp.some((e) => serverOf(e) === server);
		try {
			withMcp(read.text, grantEntries(before.mcp, server, !row.on), (t) => loadPersona(env.house.root, id, t, env.mcpCheck(), env.limits));
		} catch (err) {
			row.can = false;
			row.why = err instanceof EditRefused ? err.message : `${env.name(id)}'s setup cannot be changed here. Ask Admin.`;
		}
		if (!row.on) row.warnings = grantWarnings(env, id, server, before);
		const waiting = env.waiting(id);
		if (waiting) row.notes.push(`${waiting} card${waiting === 1 ? "" : "s"} for ${env.name(id)} waiting on Approvals will go stale and have to be asked for again`);
		row.confirm = row.warnings.length > 0 || row.notes.length > 0;
		rows.push(row);
	}
	return rows;
}

/**
 * The owner's change: `{server, on, hash, confirm?}`. Synchronous from the read of persona.md to the rename, as a tool switch is. `isMcpApp`
 * says whether `server` is a connection of type mcp now.
 */
export function setGrant(env: ToggleEnv, id: string, body: Record<string, unknown> | undefined, isMcpApp: (name: string) => boolean, extra: { ulid(): string; now(): number; log(line: string): void; afterWrite(): void }): Answer {
	const refuse = (status: number, error: string, more: Record<string, unknown> = {}): Answer => ({ status, body: { error, ...more } });
	if (!PERSONA.test(id)) return refuse(400, "bad persona id");
	if (id === ADMIN) return refuse(403, "Admin gets no apps: it reads the personas and proposes changes for you to approve.");
	const server = body?.app;
	if (typeof server !== "string" || typeof body?.on !== "boolean" || typeof body?.hash !== "string" || (body.confirm !== undefined && typeof body.confirm !== "boolean"))
		return refuse(400, 'The body must be {"app", "on", "hash"}, and "confirm": true where the page asked first.');
	const name = env.name(id);
	const read = readPersonaForEdit(env.house, id);
	if (read.kind !== "ok") return refuse(read.kind === "missing" ? 404 : 409, readRefusal(read, name));
	let before: Persona;
	try {
		before = loadPersona(env.house.root, id, read.text, env.mcpCheck(), env.limits);
	} catch (err) {
		return refuse(409, `${name}'s setup does not load now: ${ownerWords((err as Error).message)}. Ask Admin.`);
	}
	// Taking an app away works for any server persona.md names, so a removed or retyped app can still be taken; giving one needs an MCP app now.
	if (body.on && !isMcpApp(server)) return refuse(400, `${server.slice(0, 40)} is not an MCP app here. A REST app is given per operation: ask Admin.`);
	const held = before.mcp.includes(server);
	const any = before.mcp.some((e) => serverOf(e) === server);
	if ((body.on && held) || (!body.on && !any)) return { status: 200, body: { ok: true, persona: id, app: server, on: body.on, already: true, hash: read.sha } };
	if (read.sha !== body.hash) return refuse(409, `${name}'s setup changed while this page was open. The page now shows what it holds; try again.`);
	const after = grantEntries(before.mcp, server, body.on);
	const load = (t: string) => loadPersona(env.house.root, id, t, env.mcpCheck(), env.limits);
	let trial: { text: string; persona: Persona };
	try {
		trial = withMcp(read.text, after, load);
	} catch (err) {
		return refuse(409, err instanceof EditRefused ? err.message : `${name}'s setup cannot be changed here. Ask Admin.`);
	}
	const warnings = body.on ? grantWarnings(env, id, server, before) : [];
	const waiting = env.waiting(id);
	const notes = waiting ? [`${waiting} card${waiting === 1 ? "" : "s"} for ${name} waiting on Approvals will go stale and have to be asked for again`] : [];
	if ((warnings.length || notes.length) && body.confirm !== true) return refuse(409, `${body.on ? "Giving" : "Taking"} ${server} ${body.on ? "to" : "from"} ${name} needs your confirmation.`, { warnings, notes });
	try {
		writePersona(env.house, id, trial.text, read.sha);
	} catch (err) {
		if (err instanceof FileChanged) return refuse(409, `${name}'s setup changed while this page was open. The page now shows what it holds; try again.`);
		extra.log(`WARN apps ${id} ${body.on ? "+" : "-"}${server} not written: ${(err as Error).message}`);
		return refuse(500, `${name}'s setup could not be written. Nothing was changed.`);
	}
	const changeId = `tools_${extra.ulid()}`;
	extra.log(`EVENT apps ${id} ${body.on ? "+" : "-"}${server} (by ${env.house.owner.id})`);
	try {
		logToolChange(env.house, { id: changeId, at: new Date(extra.now()).toISOString(), persona: id, by: env.house.owner.id, via: "apps", tool: `app:${server}`, action: body.on ? "on" : "off", before: before.mcp, after: trial.persona.mcp, warnings });
	} catch (err) {
		extra.log(`WARN apps ${id}: the change was written but not logged: ${(err as Error).message}`);
	}
	try {
		extra.afterWrite();
	} catch (err) {
		extra.log(`WARN apps ${id}: written, but the sweep failed: ${(err as Error).message}`);
	}
	const now = readPersonaForEdit(env.house, id);
	return { status: 200, body: { ok: true, persona: id, app: server, on: body.on, hash: now.kind === "ok" ? now.sha : null, change: changeId } };
}
