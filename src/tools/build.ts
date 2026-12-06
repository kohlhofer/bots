// build and build_status: a persona with the opt-in tool `build` asks for a change to the bots' own code (build.ts
// does it). Every check runs here, so the persona hears at once; the build file is written queued and the sweep takes
// it. Exactly once: the build id is memoized before the file is written, and a rerun finds the file.
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { MAX_BRIEF, MAX_TITLE, openBuild, readBuild, readBuilds, writeBuild, type Build } from "../build.ts";
import { ulid } from "../house.ts";
import type { Owner } from "../owner.ts";
import { ADMIN } from "../persona.ts";
import { maxPriority, type Priority } from "../queue.ts";
import { localDate } from "../records.ts";
import { chars, escapeControls, hasHidden } from "../text.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";

const reply = (id: string) => `Requested build ${id}; the pull request link comes back as a message. End your turn unless other work remains.`;

/** One line about a build, for build_status. */
export function describeBuild(b: Build, owner: Owner): string {
	const head = `${b.id} "${escapeControls(b.title)}"`;
	switch (b.state) {
		case "queued":
			return `${head}: queued since ${b.created}.`;
		case "running":
			return `${head}: running, ${b.phase ?? "starting"} phase.`;
		case "done": {
			const checks = b.checks ? `typecheck ${b.checks.typecheck.ok ? "pass" : "fail"}, test ${b.checks.test.ok ? "pass" : "fail"}` : "no checks";
			const where = b.pr ? `pull request ${b.pr}${b.draft ? " (draft)" : ""}` : `branch ${b.branch} pushed to ${b.pushed ?? b.repo}`;
			return `${head}: done, ${where}; ${checks}. Not live until ${owner.name} merges it.`;
		}
		case "failed":
			return `${head}: failed, ${escapeControls(b.error ?? "unknown error")}.`;
	}
}

export function buildTools(env: ToolEnv) {
	const build = defineTool({
		name: "build",
		description:
			`Ask for a change to the bots' own code. A coding agent on the same local model makes it on a fresh branch in a sandbox, the typecheck and tests run, and a pull request opens for ${env.house.owner.name} to review; nothing is live until it is merged. The brief must stand alone: the goal, the files likely involved, the acceptance checks, what is out of scope. One build at a time house-wide, a few a day. The pull request link comes back to you as a message (kind build-report). End your turn after asking unless other work remains.`,
		parameters: obj({
			title: str({ description: `The pull request's title: one line, at most ${MAX_TITLE} characters.` }),
			brief: str({ description: "The whole task: goal, files likely involved, acceptance checks, out of scope. At most 8 KB." }),
		}),
		replay: "safe",
		execute: async ({ title, brief }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me || !c.run) return text("Not requested: builds start only from a persona's run.");
			const here = env.notHere?.("build");
			if (here) return text(`Not requested: ${here} Tell ${env.house.owner.id} with bots_ask.`);
			const fixed = await api.memo<{ id: string; created: string }>("build", { id: ulid(env.now()), created: new Date(env.now()).toISOString() }, context);
			if (readBuild(env.house, fixed.id)) return text(reply(fixed.id));
			const refused = await api.memo<string>("refused", context);
			if (refused !== undefined) return text(refused);
			const no = async (why: string) => text(await api.memo<string>("refused", `Not requested: ${why}.`, context));
			if (me === ADMIN) return no("the admin does not build");
			const persona = env.personas().personas.get(me);
			if (!persona?.tools.includes("build")) return no(`you do not have the build tool; ${env.house.owner.name} gives it with bots.tools: [build]`);
			const t = String(title ?? "").trim();
			const b = String(brief ?? "");
			if (!t) return no("the title is empty");
			if (chars(t) > MAX_TITLE) return no(`the title is over ${MAX_TITLE} characters`);
			if (t.includes("\n") || t.includes("\t") || hasHidden(t)) return no("the title must be one line without control, bidi or zero-width characters");
			if (!b.trim()) return no("the brief is empty");
			if (Buffer.byteLength(b) > MAX_BRIEF) return no(`the brief is over ${MAX_BRIEF} bytes`);
			if (hasHidden(b)) return no("the brief has control, bidi or zero-width characters");
			const all = readBuilds(env.house);
			const open = openBuild(all, (x) => env.buildPassedOver?.(x) ?? false);
			if (open) return no(`build ${open.id} for ${open.persona} is still ${open.state}; one build at a time house-wide. Ask again after its report`);
			const today = localDate(env.now());
			const used = all.filter((x) => localDate(Date.parse(x.created)) === today).length;
			if (used >= env.config.buildsDaily) return no(`the house used all ${env.config.buildsDaily} of today's builds`);
			const priority: Priority = c.run.priority === "alex" ? "message" : maxPriority("cron", c.run.priority);
			const r = c.run;
			const asked = { from: r.origin?.from ?? "bots", ...(r.origin?.via ? { via: r.origin.via } : {}), trusted: r.trusted === true, tainted: r.tainted === true, browsed: r.browsed === true };
			writeBuild(env.house, { id: fixed.id, persona: me, run: r.runId, asked, title: t, brief: b, state: "queued", created: fixed.created, priority });
			env.log(`EVENT build requested ${fixed.id} by ${me}`);
			return text(reply(fixed.id));
		},
	});

	const status = defineTool({
		name: "build_status",
		description: "The state of your builds, newest first (at most 10), or of one by id: queued, running and its phase, done with its pull request, or failed and why.",
		parameters: obj({ id: opt(str({ description: "One build's id." })) }),
		replay: "safe",
		execute: async ({ id }, api, context) => {
			const me = personaOf(await caller(api, context));
			if (!me) return text("Builds belong to personas.");
			const mine = readBuilds(env.house)
				.filter((b) => b.persona === me)
				.sort((a, b) => (a.id < b.id ? 1 : -1));
			if (id) {
				const b = mine.find((x) => x.id === id.trim());
				return text(b ? describeBuild(b, env.house.owner) : `No build ${escapeControls(id)} of yours.`);
			}
			if (!mine.length) return text("You have asked for no builds.");
			return text(mine.slice(0, 10).map((x) => describeBuild(x, env.house.owner)).join("\n"));
		},
	});
	return { build, status };
}
