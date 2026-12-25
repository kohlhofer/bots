// The persona routes under /api/personas: the list the sidebar and Home read, a persona's Setup page (its setup, sessions, goal, runs-on,
// settings, workspace, memory, tools, apps, skills and notes keep), Read, export, import and delete. web.ts checks the Host and the bearer
// token before a request reaches here. A body is the lenient JSON of readJson, or JSON of a fixed size read in time where the route says so.
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { keepsNotes, setKeeps } from "./notes.ts";
import { PERSONA } from "./house.ts";
import { nextFire } from "./own-schedule.ts";
import { ADMIN, parseCron, type Persona } from "./persona.ts";
import { localIso } from "./records.ts";
import type { MemoryEditView } from "./memory-edit.ts";
import { readArchive } from "./memory-archive.ts";
import { archivedText, listSkills, parseSkill, readSkill, skillStatuses, SKILL_NAME } from "./skills.ts";
import { DEFAULT_ROUNDS, MAX_GOAL_BYTES, MAX_ROUNDS } from "./goals.ts";
import { scriptProblem } from "./jobs.ts";
import { entriesGive } from "./mcp.ts";
import type { Runtime } from "./runtime.ts";
import { escapeControls } from "./text.ts";
import { foldProblems, problemsJson, readRecord as readProblems } from "./problems.ts";
import { losses } from "./proposal.ts";
import { exportPersona, readGitHub, readZipBundle, zipOf, type Bundle } from "./persona-share.ts";
import { MAX_BODY as TOOLS_BODY_MAX, type ToolsView } from "./tool-toggles.ts";
import type { RunsOnView } from "./runs-on.ts";
import type { WorkspaceView } from "./workspace-settings.ts";
import type { PersonaSettingsView } from "./persona-settings.ts";
import type { PageView } from "./plugin-web.ts";
import { error, json, jsonOf, readJson, type PageTokens, type Res } from "./web-http.ts";

/** What of the runtime these routes use. */
export type PersonasHost = Pick<Runtime, "house" | "broker" | "browsers" | "bus" | "checker" | "currentSession" | "deletePersona" | "deleteRefusal" | "deleteSkill" | "gate" | "goals" | "housePaused" | "importPersona" | "log" | "markRead" | "mcp" | "mcpDeferred" | "memoryEditSetup" | "missedSchedules" | "modelConfigured" | "modelIdOf" | "mutedView" | "now" | "own" | "ownerPausedSince" | "pausedUntil" | "personas" | "personaSettingsSetup" | "plugins" | "queue" | "requestUpkeep" | "restoreSkill" | "runsOnSetup" | "sessionsOf" | "sessionView" | "setGrant" | "setMemory" | "setPersonaSettings" | "setRunsOn" | "setTool" | "spend" | "spendCaps" | "toolsSetup" | "unreadAll" | "workspaceAction" | "workspaceSetup">;

/** The largest body of POST /api/personas/import: a zip of MAX_ZIP in base64, with room. */
const IMPORT_BODY_MAX = 4 * 1024 * 1024;

const iso = (ms: number | undefined) => (ms === undefined ? null : localIso(ms));

/** A route handler's answer when the route is not one of its own. */
const MISS = Symbol("not this module's route");

/** The owner's schedules from persona.md, then the persona's own, and the earliest next fire across both. */
function schedules(rt: PersonasHost, p: Persona, now: number) {
	const list: Record<string, unknown>[] = [];
	let next: number | undefined;
	const earliest = (t: number | undefined) => {
		if (t !== undefined) next = next === undefined ? t : Math.min(next, t);
		return t;
	};
	for (const expr of p.schedule) {
		const at = earliest(parseCron(expr).nextRun(new Date(now))?.getTime());
		list.push({ source: "alex", id: null, kind: "cron", cron: expr, note: null, next_fire: iso(at) });
	}
	const own = rt.own.get(p.id);
	for (const e of own?.entries ?? []) {
		const { cronJob: _c, ...entry } = e;
		list.push({ ...entry, source: "own", next_fire: iso(earliest(nextFire(e, now))), fired: e.kind === "once" && Date.parse(e.at) <= now });
	}
	return { list, next: iso(next), errors: own?.errors ?? [] };
}

async function personasJson(rt: PersonasHost, pages: PageView[]) {
	const now = rt.now();
	const unread = rt.unreadAll();
	// What the model used today (and this month) against the caps, for the house and each persona (src/spend.ts).
	const spend = rt.spend.view(rt.spendCaps(), [...rt.personas.personas.keys()]);
	const list = [];
	for (const p of rt.personas.personas.values()) {
		const s = schedules(rt, p, now);
		list.push({
			id: p.id,
			name: p.name ?? null,
			description: p.description ?? null,
			bots: { schedule: p.schedule, tools: p.tools, mcp: p.mcp, skills: [], runs_per_hour: p.runsPerHour, turns: p.turns, timeout_secs: Math.round(p.timeoutMs / 1000), ...(p.workers ? { workers: p.workers } : {}) },
			next_fire: s.next,
			schedules: s.list,
			schedule_errors: s.errors,
			// Fires that passed while bots was off or the computer slept and were not made up for (src/schedule-state.ts), newest first.
			missed_schedules: rt.missedSchedules(p.id),
			runs_last_hour: rt.queue.runsInWindow(p.id, now),
			paused: rt.pausedUntil(p.id),
			// The owner's own pause of this persona (Pause on its page), apart from the rate's above and the house's below.
			owner_paused: rt.ownerPausedSince(p.id),
			// Muted after MUTE_FAILURES failed runs in an hour (src/failure-mute.ts): {at, runs} until the owner unmutes it, else null.
			muted: rt.mutedView(p.id),
			spend: spend.personas[p.id],
			running: rt.queue.isRunning(p.id),
			pending: rt.queue.isPending(p.id),
			unread: unread[p.id] ?? 0,
			warnings: p.warnings,
			session: await rt.sessionView(p),
			goal: rt.goals.view(p.id),
		});
	}
	// Who the page calls the owner: the id its messages are from and to, and the name (null when the house has none, so the page greets without one).
	const o = rt.house.owner;
	// `pages`: the plugins' pages the sidebar shows now (src/plugin-web.ts).
	// `house_paused`: since when the owner paused every persona (Pause all on Home), or null.
	return { personas: list, errors: Object.fromEntries(rt.personas.errors), owner: { id: o.id, name: o.named ? o.name : null }, pages, house_paused: rt.housePaused(), spend: { today: spend.today, month: spend.month } };
}

/** What makes up a persona beyond /api/personas, for its read-only setup page. Text a persona or its files hold shows hidden characters. */
export function setupJson(rt: PersonasHost, p: Persona, mcpDeferred = false, tools?: ToolsView, runsOn?: RunsOnView, edit?: PersonaSettingsView, workspace?: WorkspaceView, memoryEdit?: MemoryEditView) {
	return {
		// The memory form: memory.md as it is (unescaped, for the text box) and its hash, or why it cannot be edited here.
		...(memoryEdit ? { memory_edit: memoryEdit } : {}),
		// Its workspace: for a persona that works in one, or has files left in one.
		...(workspace ? { workspace } : {}),
		// The forms for its schedule, limits, conversation and instructions: the values as persona.md writes them.
		...(edit ? { edit } : {}),
		...(tools ? { tools } : {}),
		// Where its shell works: only for a persona that holds the shell.
		...(runsOn ? { runs_on: runsOn } : {}),
		persona: p.id,
		instructions: escapeControls(p.body),
		session: p.session,
		reflect: p.reflect,
		jobs: p.jobs.map((j) => ({ id: j.id, cron: j.cron, script: j.script, to: j.to, timeout_secs: j.timeoutMs / 1000, problem: scriptProblem(rt.house.root, j.script) ?? null })),
		memory: escapeControls(rt.house.memory(p.id)),
		// memory.archive.md: older notes moved out of memory.md when it was full or past their until date; read-only here.
		memory_archive: escapeControls(readArchive(rt.house, p.id)),
		// Whether its notes can be held for the owner (it holds a gated tool or a plugin tool that acts outside), and the owner's standing keep.
		keep_notes: { applies: rt.gate.holdsGated(p), on: keepsNotes(rt.house, p.id) },
		mcp: p.mcp.map((entry) => {
			const [server, tool] = entry.split("/");
			// A glob shows what it matches now; the tools a server adds later are gated and asked about when called.
			const matches = tool?.includes("*") ? rt.mcp.toolsOf(server)?.filter((t) => entriesGive([entry], server, t)).map((t) => ({ tool: t, gated: rt.gate.isGated(server, t) })) : undefined;
			return { entry, gated: tool === undefined || rt.gate.isGated(server, tool), ...(matches ? { matches } : {}) };
		}),
		mcp_deferred: mcpDeferred,
		// A persona that holds the browser: whether it can open one now, from the last background probe (never run here).
		...(p.tools.includes("browser") ? { browser: { ...rt.browsers.availability(), ...(rt.modelConfigured ? { check: rt.checker } : {}) } } : {}),
		// What each granted connection operation is, never a credential: whether it only reads or asks first.
		connections: Object.entries(p.connections).flatMap(([name, ops]) => ops.map((op) => ({ connection: name, operation: op, write: rt.gate.isWrite(name, op), usable: rt.broker.config.connections.get(name)?.type === "api" }))),
		// What the owner's Delete on the setup page would move to the archive, or why it is not offered.
		delete: (() => {
			const refused = rt.deleteRefusal(p.id);
			let l;
			try {
				l = losses(rt.house, p.id, fs.readFileSync(path.join(rt.house.personaDir(p.id), "persona.md"), "utf8"));
			} catch {}
			return refused ? { allowed: false, why: refused, loses: l } : { allowed: true, loses: l };
		})(),
		skills: listSkills(rt.house, p.id).map((s) => ({ name: s.name, summary: escapeControls(s.summary), updated: s.updated, body: escapeControls(readSkill(rt.house, p.id, s.name)?.body ?? "") })),
		// What it was corrected on and what it changed for it, read-only; `model` is the one it runs now.
		problems: (() => {
			try {
				return problemsJson(foldProblems(readProblems(rt.house, p.id)), rt.now());
			} catch (err) {
				rt.log(`EVENT setup-step-failed ${p.id} problems: ${(err as Error).message}`);
				return [];
			}
		})(),
		model: rt.modelIdOf(p.id),
	};
}


/**
 * The routes, given the page's token (an export scrubs it), the plugins' pages the sidebar shows now, what to do when an app is given or
 * taken (the Apps page's listing is made again), and, for a test, GitHub's fetch for an import.
 */
export function personaRoutes(o: { tokens: PageTokens; pages: () => PageView[]; relist: () => void; fetch?: typeof fetch }) {
	const { tokens } = o;

	/** Answers a route under /api/personas; false when it is none of these. */
	async function handle(r: PersonasHost, req: http.IncomingMessage, res: Res, method: string, route: string): Promise<boolean> {
		return (await serve(r, req, res, method, route)) !== MISS;
	}

	async function serve(r: PersonasHost, req: http.IncomingMessage, res: Res, method: string, route: string): Promise<void | typeof MISS> {
		let m: RegExpExecArray | null;
		if (method === "GET" && route === "/api/personas") return json(res, 200, await personasJson(r, o.pages()));

		// POST .../session {action: new|compact, save?}: a new session or a compaction, after a save turn unless save is false.
		// GET .../sessions: every session of the persona and its compactions.
		const sessionRoute = (method === "POST" && /^\/api\/personas\/([^/]+)\/session$/.exec(route)) || (method === "GET" && /^\/api\/personas\/([^/]+)\/sessions$/.exec(route));
		if (sessionRoute) {
			const id = decodeURIComponent(sessionRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			const p = r.personas.personas.get(id);
			if (!p) return error(res, 404, `no persona ${id}`);
			if (method === "GET") return json(res, 200, { persona: id, sessions: await r.sessionsOf(id) });
			const body = (await readJson(req)) ?? {};
			const action = body.action;
			if (action !== "new" && action !== "compact") return error(res, 400, "action must be new or compact");
			if (p.session === "fresh") return error(res, 409, `${id} starts every run afresh (bots.session: fresh); it has no session to ${action === "new" ? "renew" : "compact"}`);
			if (!(await r.currentSession(id))) return error(res, 409, `${id} has no session yet`);
			const upkeep = await r.requestUpkeep(id, { action, why: "alex", save: body.save !== false });
			return json(res, 202, { persona: id, upkeep });
		}

		// POST .../goal {text, max_rounds?}: the owner sets a standing goal; .../goal/end ends it; .../goal/resume asks the judge again, or continues a stalled goal.
		const goalRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/goal(?:\/(end|resume))?$/.exec(route);
		if (goalRoute) {
			const id = decodeURIComponent(goalRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			// End and Judge again work while persona.md does not load; a new goal needs a persona that runs.
			if (!(goalRoute[2] ? r.house.isPersona(id) : r.personas.personas.has(id))) return error(res, 404, `no persona ${id}`);
			if (goalRoute[2] === "end") {
				const out = await r.goals.end(id);
				return json(res, out.status, out.body);
			}
			if (goalRoute[2] === "resume") {
				const out = r.goals.resume(id);
				return json(res, out.status, out.body);
			}
			const body = (await readJson(req)) ?? {};
			const text = typeof body.text === "string" ? body.text.trim() : "";
			if (!text || Buffer.byteLength(text) > MAX_GOAL_BYTES) return error(res, 400, `text must be 1 byte to ${MAX_GOAL_BYTES / 1024} KB`);
			const rounds = body.max_rounds === undefined || body.max_rounds === null ? DEFAULT_ROUNDS : body.max_rounds;
			if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) return error(res, 400, `max_rounds must be a whole number from 1 to ${MAX_ROUNDS}`);
			const out = r.goals.set(id, text, rounds);
			return json(res, out.status, out.body);
		}

		// GET .../setup: everything that makes up a persona, to read. Changes go through the admin.
		const setupRoute = method === "GET" && /^\/api\/personas\/([^/]+)\/setup$/.exec(route);
		if (setupRoute) {
			const id = decodeURIComponent(setupRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			const p = r.personas.personas.get(id);
			if (!p) return error(res, 404, `no persona ${id}`);
			return json(res, 200, setupJson(r, p, await r.mcpDeferred(p), await r.toolsSetup(p), r.runsOnSetup(p), r.personaSettingsSetup(p), r.workspaceSetup(p), r.memoryEditSetup(p)));
		}


		// POST .../runs-on {value, hash, confirm?}: the owner moves a persona's shell into a container or back to this Mac; the bearer token, a JSON body of at most 64 KB.
		const runsOnRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/(runs-on|settings|workspace|memory)$/.exec(route);
		if (runsOnRoute) {
			const id = decodeURIComponent(runsOnRoute[1]);
			const got = await jsonOf(req, { max: TOOLS_BODY_MAX, ms: 10_000, type: true, object: true });
			if (!got.ok) return error(res, got.status, got.error);
			const body = got.value;
			// POST .../settings {hash, set}: its schedule, limits, conversation or instructions (persona-settings.ts).
			// POST .../workspace {action, ...}: its workspace's settings, Stop, Close a port or Delete (workspace-settings.ts).
			if (runsOnRoute[2] === "workspace") {
				if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
				const w = await r.workspaceAction(id, body as Record<string, unknown>);
				return json(res, w.status, w.body, { "cache-control": "no-store" });
			}
			// POST .../memory {hash, text}: its whole memory.md, from the Knowledge tab (memory-edit.ts).
			if (runsOnRoute[2] === "memory") {
				const m = r.setMemory(id, body as Record<string, unknown>);
				return json(res, m.status, m.body, { "cache-control": "no-store" });
			}
			const out = runsOnRoute[2] === "settings" ? r.setPersonaSettings(id, body as Record<string, unknown>) : r.setRunsOn(id, body as Record<string, unknown>);
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}

		// POST .../tools {tool, on, hash, confirm?}: the owner turns one bots.tools opt-in on or off; POST .../apps {app, on, hash, confirm?}: the
		// Apps page gives an MCP app to the persona or takes it away (bots.mcp). The bearer token, a JSON body of at most 64 KB.
		const toolsRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/(tools|apps)$/.exec(route);
		if (toolsRoute) {
			const id = decodeURIComponent(toolsRoute[1]);
			const got = await jsonOf(req, { max: TOOLS_BODY_MAX, ms: 10_000, type: true, object: true });
			if (!got.ok) return error(res, got.status, got.error);
			const body = got.value;
			const out = toolsRoute[2] === "apps" ? r.setGrant(id, body as Record<string, unknown>) : r.setTool(id, body as Record<string, unknown>);
			if (toolsRoute[2] === "apps" && out.status === 200) o.relist();
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}

		// GET /api/personas/<id>/export: a copy of the persona to share (src/persona-share.ts), a zip in base64 with what was left out and scrubbed.
		const exportRoute = method === "GET" && /^\/api\/personas\/([^/]+)\/export$/.exec(route);
		if (exportRoute) {
			const id = decodeURIComponent(exportRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			if (id === ADMIN) return error(res, 403, "The admin is the house's own, and every house has one: it is not shared.");
			if (!r.house.isPersona(id)) return error(res, 404, `no persona ${id}`);
			const ex = exportPersona(r.house, id, tokens(req));
			return json(res, 200, { persona: id, file: `${id}.zip`, zip: zipOf(ex).toString("base64"), files: ex.files.map((f) => f.path), left_out: ex.leftOut, scrubbed: ex.scrubbed, warnings: ex.warnings }, { "cache-control": "no-store" });
		}
		// POST /api/personas/import {url} | {zip, name} | {files, name, source}, with `as` for the id: a card on Approvals, never a write. The bearer token, JSON of at most 4 MB.
		if (method === "POST" && route === "/api/personas/import") {
			const got = await jsonOf(req, { max: IMPORT_BODY_MAX, ms: 30_000, type: true, object: true });
			if (!got.ok) return error(res, got.status, got.error);
			const b = got.value as Record<string, unknown>;
			if (b.as !== undefined && typeof b.as !== "string") return error(res, 400, "as is the persona id to give it.");
			const as = typeof b.as === "string" && b.as.trim() ? b.as.trim() : undefined;
			let bundle: Bundle;
			try {
				if (typeof b.url === "string") bundle = await readGitHub(b.url, o.fetch ?? fetch);
				else if (typeof b.zip === "string") bundle = readZipBundle(Buffer.from(b.zip, "base64"), typeof b.name === "string" && b.name ? b.name : "imported.zip");
				else if (b.files && typeof b.files === "object" && !Array.isArray(b.files)) {
					const files = new Map<string, Buffer | null>();
					for (const [p, v] of Object.entries(b.files as Record<string, unknown>)) files.set(p, typeof v === "string" ? Buffer.from(v, "base64") : null);
					bundle = { files, source: typeof b.source === "string" ? b.source : "a folder", name: typeof b.name === "string" ? b.name : "" };
				} else return error(res, 400, "Give url (a public GitHub address), zip (a zip in base64) or files.");
			} catch (err) {
				return error(res, 400, escapeControls((err as Error).message.split("\n")[0]));
			}
			const out = r.importPersona(bundle, as);
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}

		// DELETE /api/personas/<id> {confirm: <id>}: the owner deletes a persona; its folder moves to archive/personas/ like an approved delete proposal.
		const personaRoute = method === "DELETE" && /^\/api\/personas\/([^/]+)$/.exec(route);
		if (personaRoute) {
			const id = decodeURIComponent(personaRoute[1]);
			const body = (await readJson(req)) ?? {};
			const out = await r.deletePersona(id, body.confirm);
			return json(res, out.status, out.body);
		}

		// GET .../skills: the persona's skills; GET .../skills/<name>: one, with its body; DELETE: the owner removes it.
		const skillRoute = /^\/api\/personas\/([^/]+)\/skills(?:\/([^/]+))?$/.exec(route);
		if (skillRoute && (method === "GET" || (method === "DELETE" && skillRoute[2] !== undefined))) {
			const id = decodeURIComponent(skillRoute[1]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			if (!r.house.isPersona(id)) return error(res, 404, `no persona ${id}`);
			if (skillRoute[2] === undefined) {
				// What the page shows as text: hidden characters are spelled out, as in the setup JSON.
				const st = skillStatuses(r.house, id, r.now());
				const esc = (l: typeof st.skills) => l.map((x) => ({ ...x, summary: escapeControls(x.summary) }));
				return json(res, 200, { persona: id, skills: esc(st.skills), archived: esc(st.archived) });
			}
			const name = decodeURIComponent(skillRoute[2]);
			if (!SKILL_NAME.test(name)) return error(res, 400, "bad skill name");
			if (method === "DELETE") return r.deleteSkill(id, name) ? json(res, 200, { ok: true, persona: id, name }) : error(res, 404, `${id} has no skill ${name}`);
			const sk = readSkill(r.house, id, name);
			if (!sk) {
				const old = method === "GET" ? archivedText(r.house, id, name) : undefined;
				if (old === undefined) return error(res, 404, `${id} has no skill ${name}`);
				return json(res, 200, { persona: id, name, ...(({ summary, body }) => ({ summary: escapeControls(summary), body: escapeControls(body) }))(parseSkill(old)), updated: skillStatuses(r.house, id, r.now()).archived.find((x) => x.name === name)?.updated ?? null, state: "archived" });
			}
			const info = listSkills(r.house, id).find((x) => x.name === name);
			return json(res, 200, { persona: id, ...sk, updated: info?.updated ?? null });
		}

		// POST .../skills/<name>/restore: the owner brings an archived skill back.
		const restoreRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/skills\/([^/]+)\/restore$/.exec(route);
		if (restoreRoute) {
			const id = decodeURIComponent(restoreRoute[1]);
			const name = decodeURIComponent(restoreRoute[2]);
			if (!PERSONA.test(id)) return error(res, 400, "bad persona id");
			if (!r.house.isPersona(id)) return error(res, 404, `no persona ${id}`);
			if (!SKILL_NAME.test(name)) return error(res, 400, "bad skill name");
			const refused = r.restoreSkill(id, name);
			return refused ? error(res, refused.status, refused.error) : json(res, 200, { ok: true, persona: id, name });
		}

		// POST .../read: alex opened the conversation; what the persona sent him and the notices about it are read.
		// A persona whose persona.md does not load has a page too, and its notices are read there.
		const readRoute = method === "POST" && /^\/api\/personas\/([^/]+)\/read$/.exec(route);
		if (readRoute) {
			const id = decodeURIComponent(readRoute[1]);
			if (!PERSONA.test(id) || id === r.house.owner.id) return error(res, 400, "bad persona id");
			if (!r.personas.personas.has(id) && !r.personas.errors.has(id)) return error(res, 404, `no persona ${id}`);
			return json(res, 200, { ok: true, persona: id, read: r.markRead(id), unread: 0 });
		}

		// The owner's standing keep for one persona's notes (Setup, Knowledge).
		if (method === "POST" && (m = /^\/api\/personas\/([^/]+)\/keep-notes$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!PERSONA.test(id) || !r.personas.personas.has(id)) return error(res, 404, `no persona ${id}`);
			const body = (await readJson(req)) ?? {};
			if (typeof body.on !== "boolean") return error(res, 400, "on must be true or false");
			setKeeps(r.house, id, body.on, r.now());
			r.log(`EVENT note-keeps ${id} ${body.on ? "on" : "off"}`);
			r.bus.emitBots("personas.changed", id, null, { keep_notes: body.on });
			return json(res, 200, { on: keepsNotes(r.house, id) });
		}
		return MISS;
	}

	return { handle };
}
