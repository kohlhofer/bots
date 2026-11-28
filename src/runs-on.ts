// The Setup page's "Where it works" row: where a persona's shell commands run, in a throwaway container, in its own workspace (a container
// that keeps /ws, src/workspace.ts) or directly on this Mac in a sandbox (`bots.runs_on`). The row shows the choice, whether the container system is ready, and what each choice changes; the change is
// the owner's alone: a bearer-token request, the file edited in place by persona-edit.ts (every other byte stays), a line in
// runs/tool-changes.jsonl (an Activity item). An Admin proposal may change it too, on a card that says what the move changes (src/proposal.ts runsOnMove).
import YAML from "yaml";
import type { Availability } from "./browser.ts";
import type { LimitDefaults } from "./config.ts";
import { PERSONA, split, type House } from "./house.ts";
import { ADMIN, effectiveRunsOn, loadPersona, RUNS_ON, type McpCheck, type Persona, type RunsOn } from "./persona.ts";
import { WORKSPACE_DEFAULTS } from "./workspace-limits.ts";
import { EditRefused, FileChanged, readPersonaForEdit, readRefusal, withRunsOn, writePersona } from "./persona-edit.ts";
import { shellGrantLine } from "./proposal.ts";
import { logToolChange, type Answer } from "./tool-toggles.ts";

export const RUNS_ON_LABEL = "Where it works";
export const SECRETS_NOT_YET = "This bot's shell holds a secret; that comes to containers in a later step.";

/** What the page needs from the runtime. */
export type RunsOnEnv = {
	house: House;
	mcpCheck(): McpCheck;
	limits: LimitDefaults;
	name(id: string): string;
	/** The last background probe of the container system (never run on a request). */
	availability(): Availability;
	/** Why this computer cannot run a shell at all (the owner's sentence), or undefined: always undefined on a Mac. */
	notHere?(): string | undefined;
};

/** How many secrets a persona.md's `bots.shell` block names, whether or not shell is on: a kept block counts. */
function heldSecrets(text: string): number {
	try {
		const front = YAML.parse(split(text).yaml) as { bots?: { shell?: { secrets?: unknown } } } | null;
		const s = front?.bots?.shell?.secrets;
		return Array.isArray(s) ? s.length : 0;
	} catch {
		return 0;
	}
}

/** What choosing each place changes, in words, from the persona's own shell block. */
export function runsOnSentences(p: Persona): Record<RunsOn, string> {
	const folders = [...(p.shell?.write ?? []), ...(p.shell?.read ?? [])];
	return {
		container: `Its shell will see only work/${folders.length ? ` and ${folders.join(", ")}` : ""}, and reach any public https site. Mac programs, Homebrew tools and other Mac folders will not be there. It can change any file in the folders listed as writable, git settings included; you get a notice if it changes one your Mac's tools obey. A run that read a web page or untrusted text reaches only the sites listed for it.${p.shell?.connections.length ? " With its connections it reaches only the sites listed for it." : ""}`,
		workspace: `Its shell will work in a container of its own that keeps a ${WORKSPACE_DEFAULTS.diskGb} GB folder, /ws, between commands and runs: its clones, installed packages and builds stay there for its next commands. It sees /ws and work/ only, none of the folders listed for it, and reaches any public https site. It can change anything in work/. By default it gets ${WORKSPACE_DEFAULTS.cpus} CPUs and ${WORKSPACE_DEFAULTS.memoryMb / 1024} GB of memory and stops after ${WORKSPACE_DEFAULTS.idleMs / 3_600_000} hours with nothing running; you change that on its Workspace card. It can ask you on a card to open a port of it on this Mac. A run that read a web page or untrusted text reaches only the sites listed for it and the package registries.${p.shell?.connections.length ? " With its connections it reaches only the sites listed for it." : ""}`,
		mac: `Its ${shellGrantLine(p.shell, "")}. This is this Mac's own sandbox, instead of a container.`,
	};
}

export type RunsOnView = {
	/** The sha256 the page loaded; a change is refused if the file is not this any more. */
	hash: string | null;
	/** Where it works now: what the file says, or the code's default. */
	value: RunsOn;
	/** The file names it (a default is not written until the owner chooses). */
	explicit: boolean;
	/** The container system as the last probe found it. */
	container: Availability;
	/** Why the container cannot be chosen, if it cannot. */
	container_why?: string;
	/** The page asks first, before either choice, with these sentences. */
	confirm: Record<RunsOn, string>;
	/** Why nothing can change now: the file does not load or cannot be read. */
	blocked?: string;
};

/** The row for a persona that holds the shell, from one read of persona.md; undefined for any other (the key is for its shell, for now). */
export function runsOnView(env: RunsOnEnv, p: Persona): RunsOnView | undefined {
	if (p.id === ADMIN || !p.tools.includes("shell")) return undefined;
	const read = readPersonaForEdit(env.house, p.id);
	const view: RunsOnView = { hash: read.kind === "ok" ? read.sha : null, value: effectiveRunsOn(p), explicit: p.runsOn !== undefined, container: env.availability(), confirm: runsOnSentences(p) };
	const here = env.notHere?.();
	if (here) view.blocked = here;
	else if (read.kind !== "ok") view.blocked = readRefusal(read, env.name(p.id));
	else if (heldSecrets(read.text)) view.container_why = SECRETS_NOT_YET;
	return view;
}

/** A loader message for the owner: it says persona.md where the page says its setup. */
const ownerWords = (m: string) => m.replaceAll("persona.md", "its setup");

/**
 * The owner's change of where one persona works. Synchronous from the read of persona.md to the rename, so nothing else in this process
 * runs between them; `hash` guards against another tab or an edit by hand, and `confirm` must say that the sentences were read.
 * Refused: Admin and workers (403), a stale hash (409), a shell that holds a secret when the container is chosen (409), a file this
 * page cannot change without touching other lines (409).
 */
export function setRunsOn(env: RunsOnEnv, id: string, body: Record<string, unknown> | undefined, extra: { ulid(): string; now(): number; log(line: string): void; afterWrite(): void }): Answer {
	const refuse = (status: number, error: string, more: Record<string, unknown> = {}): Answer => ({ status, body: { error, ...more } });
	if (id === "worker" || id.startsWith("worker:")) return refuse(403, "A worker works where its persona does.");
	if (!PERSONA.test(id)) return refuse(400, "bad persona id");
	if (id === ADMIN) return refuse(403, "Admin runs no commands, so there is nothing to move.");
	const here = env.notHere?.();
	if (here) return refuse(409, here);
	const value = body?.value;
	if (!RUNS_ON.includes(value as RunsOn) || typeof body?.hash !== "string" || (body.confirm !== undefined && typeof body.confirm !== "boolean"))
		return refuse(400, 'The body must be {"value": "container", "workspace" or "mac", "hash"}, and "confirm": true where the page asked first.');
	const name = env.name(id);
	const read = readPersonaForEdit(env.house, id);
	if (read.kind !== "ok") return refuse(read.kind === "missing" ? 404 : 409, readRefusal(read, name));
	let before: Persona;
	try {
		before = loadPersona(env.house.root, id, read.text, env.mcpCheck(), env.limits);
	} catch (err) {
		return refuse(409, `${name}'s setup does not load now: ${ownerWords((err as Error).message)}. Ask Admin.`);
	}
	// A repeat of what the file already says is harmless from any page, so it is answered before the hash is compared.
	if (before.runsOn === value) return { status: 200, body: { ok: true, persona: id, value, already: true, hash: read.sha } };
	if (read.sha !== body.hash) return refuse(409, `${name}'s setup changed while this page was open. The row now shows what it holds; try again.`);
	const to = value as RunsOn;
	if (to !== "mac" && heldSecrets(read.text)) return refuse(409, SECRETS_NOT_YET);
	const sentences = runsOnSentences(before);
	const sentence = sentences[to];
	if (body.confirm !== true) return refuse(409, `Moving ${name}'s shell ${to === "container" ? "into a container" : to === "workspace" ? "into a workspace" : "back to this Mac"} needs your confirmation.`, { warnings: [sentence] });
	let trial: { text: string; persona: Persona };
	try {
		trial = withRunsOn(read.text, to, (t) => loadPersona(env.house.root, id, t, env.mcpCheck(), env.limits));
	} catch (err) {
		if (err instanceof EditRefused) return refuse(409, ownerWords(err.message));
		throw err;
	}
	try {
		writePersona(env.house, id, trial.text, read.sha);
	} catch (err) {
		if (err instanceof FileChanged) return refuse(409, `${name}'s setup changed while this page was open. The row now shows what it holds; try again.`);
		extra.log(`WARN runs_on ${id} ${value} not written: ${(err as Error).message}`);
		return refuse(500, `${name}'s setup could not be written. Nothing was changed.`);
	}
	const changeId = `runs_on_${extra.ulid()}`;
	extra.log(`EVENT runs_on ${id} ${value} (by ${env.house.owner.id})`);
	try {
		logToolChange(env.house, { id: changeId, at: new Date(extra.now()).toISOString(), persona: id, by: env.house.owner.id, via: "setup", tool: "runs_on", action: to === "mac" ? "off" : "on", before: [effectiveRunsOn(before)], after: [to], warnings: [sentence] });
	} catch (err) {
		extra.log(`WARN runs_on ${id}: the change was written but not logged: ${(err as Error).message}`);
	}
	try {
		extra.afterWrite();
	} catch (err) {
		extra.log(`WARN runs_on ${id}: written, but the sweep failed: ${(err as Error).message}`);
	}
	const after = readPersonaForEdit(env.house, id);
	return { status: 200, body: { ok: true, persona: id, value, hash: after.kind === "ok" ? after.sha : null, change: changeId } };
}
