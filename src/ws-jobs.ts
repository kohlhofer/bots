// Background commands in a persona's workspace (src/workspace.ts): `shell(command, background: true)` starts a command that outlives
// the call and the run, its output appended to /ws/.jobs/<id>.log in the workspace, and ends with a message from bots to the persona
// (kind `workspace-job`) that says how it ended and quotes the end of its log. That message starts a run like any other, so long
// work (a test suite, a build, a migration) holds no slot and no run's timeout while it goes on.
//
// A job holds one of the workspace's slots for its life (at most MAX_BACKGROUND, so commands can still run beside them), and so the
// workspace's idle stop waits for it. Its network is decided when it starts, as for any command: its run's taint and hosts, its
// connections, its run's byte budget. It ends at its own time limit (default 4 hours, at most 24), when the persona stops it, when its
// workspace stops, or when bots closes. Each job has a record in runs/ws-jobs/<id>.json; one still marked running at the next start
// was cut off by a killed process, and its persona is told so.
import fs from "node:fs";
import path from "node:path";
import { ulid, type House } from "./house.ts";
import type { ShellSpec } from "./shell-box.ts";
import type { RunOptions } from "./shell-container.ts";
import { escapeControls } from "./text.ts";
import type { ConnectionLink, ShellResult } from "./tools/shell.ts";
import type { Workspaces } from "./workspace.ts";
import { MAX_BACKGROUND } from "./workspace-limits.ts";

export { MAX_BACKGROUND };
export const DEFAULT_BACKGROUND_MS = 4 * 60 * 60_000;
export const MAX_BACKGROUND_MS = 24 * 60 * 60_000;
/** How much of the end of a job's log its message quotes. */
const TAIL_BYTES = 3000;
const ID = /^j[0-9a-z]{26}$/;

export type JobState = "running" | "done" | "stopped" | "timed_out" | "lost" | "failed";
export type JobRecord = { id: string; persona: string; command: string; started: string; log: string; state: JobState; ended?: string; exit_code?: number | null; why?: string; run?: string };

/** The minutes of a background job's limit: default 4 hours, at most 24; an absent or non-positive value is the default. */
export const backgroundMs = (minutes: number | undefined) => (minutes !== undefined && Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes * 60_000, MAX_BACKGROUND_MS) : DEFAULT_BACKGROUND_MS);

export type JobsEnv = {
	house: House;
	workspaces: Workspaces;
	/** A message from bots to the persona, once per id. */
	tell(persona: string, text: string, id: string): void;
	log(line: string): void;
	now(): number;
};

type Live = { rec: JobRecord; abort: AbortController; done: Promise<void>; began: boolean };

const dur = (ms: number) => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

export class BackgroundJobs {
	private env: JobsEnv;
	private live = new Map<string, Live>();
	private closing = false;

	constructor(env: JobsEnv) {
		this.env = env;
	}

	private get dir() {
		return path.join(this.env.house.runsDir(), "ws-jobs");
	}

	private save(rec: JobRecord): void {
		fs.mkdirSync(this.dir, { recursive: true });
		const file = path.join(this.dir, `${rec.id}.json`);
		fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(rec, null, 2)}\n`);
		fs.renameSync(`${file}.tmp`, file);
	}

	/** The persona's jobs that are running now. */
	running(persona: string): JobRecord[] {
		return [...this.live.values()].filter((l) => l.rec.persona === persona).map((l) => ({ ...l.rec }));
	}

	/**
	 * Starts a background job. Resolves when the command has started in the workspace (or could not), never when it ends: its end is
	 * the message. Refused, with a sentence, past MAX_BACKGROUND running for the persona.
	 */
	async start(persona: string, spec: ShellSpec | undefined, command: string, ms: number, link: ConnectionLink | undefined, opts: RunOptions): Promise<{ ok: true; rec: JobRecord } | { ok: false; why: string }> {
		if (this.closing) return { ok: false, why: "bots is closing; start it again after the restart." };
		if (this.running(persona).length >= MAX_BACKGROUND) return { ok: false, why: `${MAX_BACKGROUND} background commands are already running; stop one (stop_job) or wait for its message.` };
		const id = `j${ulid().toLowerCase()}`;
		const rec: JobRecord = { id, persona, command, started: new Date(this.env.now()).toISOString(), log: `${this.env.workspaces.guestRoot}/.jobs/${id}.log`, state: "running", ...(opts.run ? { run: opts.run } : {}) };
		this.save(rec);
		const abort = new AbortController();
		let started!: () => void;
		const up = new Promise<void>((r) => (started = r));
		let live!: Live;
		const t0 = this.env.now();
		const result = this.env.workspaces.run(this.env.house, persona, spec, command, ms, abort.signal, link, { ...opts, log: rec.log, onStart: () => ((live.began = true), started()) });
		live = { rec, abort, began: false, done: result.then((r) => this.finish(live, r, t0), (err) => this.finish(live, { stdout: "", stderr: `Not run: ${(err as Error).message}`, exit_code: null, timed_out: false }, t0)) };
		this.live.set(id, live);
		await Promise.race([up, live.done]);
		if (!live.began) return { ok: false, why: rec.why ?? "the command did not start." };
		this.env.log(`EVENT workspace ${persona} job ${id} started: ${escapeControls(command.slice(0, 80))}`);
		return { ok: true, rec: { ...rec } };
	}

	/** Stops one of the persona's running jobs: false when it has none of that id. */
	stop(persona: string, id: string): boolean {
		const l = ID.test(id) ? this.live.get(id) : undefined;
		if (!l || l.rec.persona !== persona) return false;
		l.rec.why = "stopped";
		l.abort.abort();
		return true;
	}

	private async finish(l: Live, r: ShellResult, t0: number): Promise<void> {
		const rec = l.rec;
		this.live.delete(rec.id);
		const took = this.env.now() - t0;
		rec.ended = new Date(this.env.now()).toISOString();
		rec.exit_code = r.exit_code;
		const notRun = r.stderr.startsWith("Not run: ") && r.exit_code === null && !r.timed_out;
		if (l.abort.signal.aborted && rec.why === "stopped") rec.state = "stopped";
		else if (r.timed_out) rec.state = "timed_out";
		else if (this.closing || /The workspace ended while the command ran|broke its link/.test(r.stderr)) rec.state = "lost";
		else if (notRun) ((rec.state = "failed"), (rec.why = r.stderr.slice("Not run: ".length).split("\n")[0]));
		else rec.state = "done";
		this.save(rec);
		this.env.log(`EVENT workspace ${rec.persona} job ${rec.id} ${rec.state}${r.exit_code !== null && r.exit_code !== undefined ? ` (exit ${r.exit_code})` : ""} after ${dur(took)}`);
		// One that never started is answered by the call itself.
		if (!l.began) return;
		const how =
			rec.state === "done" ? `ended with exit code ${r.exit_code}` : rec.state === "stopped" ? "was stopped, as you asked" : rec.state === "timed_out" ? "reached its time limit and was killed" : rec.state === "lost" ? (this.closing ? "was cut off: bots was restarting" : "was cut off: its workspace stopped") : `did not run: ${rec.why}`;
		let tail = "";
		if (!this.closing && rec.state !== "lost" && rec.state !== "failed" && this.env.workspaces.running(rec.persona)) {
			const t = await this.env.workspaces.run(this.env.house, rec.persona, undefined, `tail -c ${TAIL_BYTES} ${JSON.stringify(rec.log)} 2>/dev/null`, 30_000, undefined, undefined, { hosts: [] });
			tail = t.stdout;
		}
		const text = [`Your background command ${rec.id} ${how} after ${dur(took)}: ${escapeControls(rec.command.slice(0, 300))}`, `Its whole output is in ${rec.log} in your workspace.`, tail ? `The end of it:\n${tail}` : "It printed nothing, or its log could not be read now."].join("\n\n");
		this.env.tell(rec.persona, text, `ws-job-${rec.id}`);
	}

	/** At the start, before any job can run: a record still marked running was cut off by a process that did not close; its persona is told. */
	sweep(): number {
		let n = 0;
		let names: string[] = [];
		try {
			names = fs.readdirSync(this.dir).filter((f) => f.endsWith(".json"));
		} catch {
			return 0;
		}
		for (const f of names) {
			try {
				const rec = JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf8")) as JobRecord;
				if (rec.state !== "running" || !ID.test(rec.id)) continue;
				rec.state = "lost";
				rec.ended = new Date(this.env.now()).toISOString();
				this.save(rec);
				this.env.tell(rec.persona, `Your background command ${rec.id} was cut off: bots stopped while it ran. It started at ${rec.started}: ${escapeControls(rec.command.slice(0, 300))}\n\nWhat it printed is in ${rec.log} in your workspace; start it again if it is still needed.`, `ws-job-${rec.id}`);
				n++;
			} catch {}
		}
		if (n) this.env.log(`EVENT workspace jobs: ${n} cut off by the last process`);
		return n;
	}

	/** Before the workspaces close: every job's end is reported as cut off by the restart. */
	async close(): Promise<void> {
		this.closing = true;
		const all = [...this.live.values()];
		for (const l of all) l.abort.abort();
		await Promise.all(all.map((l) => l.done));
	}
}
