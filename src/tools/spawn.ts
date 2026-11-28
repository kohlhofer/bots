// bots_spawn: a persona with bots.workers hands one task to a worker. Every check runs here, so the persona hears at
// once; the request file is written already accepted and the sweep queues it. Exactly once: the worker id is memoized
// before the file is written, and a rerun finds the file (or the worker's record).
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { ulid } from "../house.ts";
import { ADMIN } from "../persona.ts";
import { maxPriority, type Priority } from "../queue.ts";
import { localDate, workersOn } from "../records.ts";
import { hasHidden } from "../text.ts";
import { findRecord, MAX_BRIEF, readRequest, readRequests, writeRequest } from "../worker.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";

const reply = (id: string) => `Requested worker ${id}. Its report comes back as a message (kind worker-report). End your turn unless other work remains.`;

export function spawnTool(env: ToolEnv) {
	return defineTool({
		name: "bots_spawn",
		description:
			"Hand one task to a worker: a fresh run on the same model with no shell. It reads the files in work/ (the brief names them by path) and writes only its own folder work/workers/<id>/; it cannot see personas/ or your memory and messages, and cannot message anyone. Spawn for long reading or writing over files in work/ that would crowd this run; do short work yourself. The brief must stand alone: the goal, every file to read by path, what to write where, and what to report. One worker at a time; its report comes back to you as a message (kind worker-report). End your turn after spawning unless other work remains.",
		parameters: obj({ brief: str({ description: "The whole task: goal, every file to read by path, what to write where, what to report." }) }),
		replay: "safe",
		execute: async ({ brief }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me || !c.run) return text("Not spawned: workers start only from a persona's run.");
			const fixed = await api.memo<{ id: string; created: string }>("worker", { id: ulid(env.now()), created: new Date(env.now()).toISOString() }, context);
			if (readRequest(env.house, fixed.id) || findRecord(env.house, fixed.id)) return text(reply(fixed.id));
			const refused = await api.memo<string>("refused", context);
			if (refused !== undefined) return text(refused);
			const no = async (why: string) => text(await api.memo<string>("refused", `Not spawned: ${why}.`, context));
			const persona = env.personas().personas.get(me);
			if (me === ADMIN) return no("the admin gets no workers");
			if (!persona?.workers) return no(`you have no workers; ${env.house.owner.name} gives them with bots.workers in persona.md`);
			const b = String(brief ?? "");
			if (!b.trim()) return no("the brief is empty");
			if (Buffer.byteLength(b) > MAX_BRIEF) return no(`the brief is over ${MAX_BRIEF} bytes`);
			if (hasHidden(b)) return no("the brief has control, bidi or zero-width characters");
			const hop = c.run.hop + 1;
			if (hop > env.config.hopLimit) return no(`hop ${hop} is over the limit of ${env.config.hopLimit}; finish this yourself or tell ${env.house.owner.id}`);
			const mine = readRequests(env.house).filter((r) => r.from === me);
			if (mine.length) return no(`your worker ${mine[0].id} is still queued or running; its report comes back as a message. One worker at a time`);
			const used = workersOn(env.house.runsDir(), me, localDate(env.now()));
			if (used >= persona.workers.daily) return no(`you used all ${persona.workers.daily} of today's workers`);
			const priority: Priority = c.run.priority === "alex" ? "message" : maxPriority("cron", c.run.priority);
			writeRequest(env.house, { id: fixed.id, from: me, run: c.run.runId, session: "", brief: b, hop, created: fixed.created, accepted_at: fixed.created, priority });
			env.log(`EVENT spawned worker ${fixed.id} for ${me}`);
			return text(reply(fixed.id));
		},
	});
}
