// The house digest (docs/digest.md): once a week, a notice to the owner with each persona's runs of the last seven days (how many, how they
// ended, how often the conversation was summarized, how often the context filled up) and the schedules that have not fired for a while. It
// reads the run records through HouseEnv.runs and the personas' schedules through PluginPersona.schedules (API 8), and writes nothing but
// the notice and its own runs/digest/state.json. Bundled (src/plugin.ts BUNDLED): a `digest:` block in bots.yaml turns it on.
import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import type { HouseEnv, Plugin, PluginPersona, PluginRunRecord } from "../../src/plugin-api.ts";

export type DigestConfig = { at: string; staleDays: number };
export const DEFAULT_AT = "0 18 * * 0";
export const DEFAULT_STALE_DAYS = 7;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

export function parseDigest(raw: unknown, ctx: { file: string }): DigestConfig {
	const bad = (field: string, why: string) => new Error(`parsing ${ctx.file}: digest.${field} ${why}`);
	if (raw === true) return { at: DEFAULT_AT, staleDays: DEFAULT_STALE_DAYS };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`parsing ${ctx.file}: digest must be a block, such as digest: {}`);
	const r = raw as Record<string, unknown>;
	for (const k of Object.keys(r)) if (k !== "at" && k !== "stale_days") throw bad(k, "is not a field (at, stale_days)");
	const at = r.at === undefined ? DEFAULT_AT : r.at;
	if (typeof at !== "string") throw bad("at", "must be a cron expression, such as \"0 18 * * 0\"");
	try {
		new Cron(at, { paused: true });
	} catch (err) {
		throw bad("at", `is not a cron expression: ${(err as Error).message}`);
	}
	const stale = r.stale_days === undefined ? DEFAULT_STALE_DAYS : r.stale_days;
	if (typeof stale !== "number" || !Number.isInteger(stale) || stale < 1 || stale > 60) throw bad("stale_days", "must be a whole number from 1 to 60");
	return { at, staleDays: stale };
}

const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const times = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** The notice's text, from the personas, the runs of the last `staleDays` days or seven, whichever is longer, and now. */
export function digestText(personas: readonly PluginPersona[], runs: readonly PluginRunRecord[], now: number, staleDays: number): string {
	const weekAgo = now - WEEK;
	const week = runs.filter((r) => Date.parse(r.started) >= weekAgo);
	const lines = [`The week in the house, ${day(weekAgo)} to ${day(now)}.`, ""];
	const quiet: string[] = [];
	for (const p of [...personas].sort((a, b) => a.name.localeCompare(b.name))) {
		const mine = week.filter((r) => r.persona === p.id);
		// Upkeep and the weekly review are bots' own turns: their summaries count, the turns do not.
		const work = mine.filter((r) => !r.worker && !r.triggers.includes("upkeep") && !r.triggers.includes("reflect"));
		const compactions = mine.reduce((n, r) => n + r.compactions, 0);
		const label = p.name === p.id ? p.id : `${p.name} (${p.id})`;
		if (!work.length && !compactions) {
			quiet.push(label);
			continue;
		}
		const ok = work.filter((r) => r.status === "succeeded").length;
		const failed = work.filter((r) => r.status === "failed" || r.status === "timeout" || r.status === "interrupted").length;
		const stopped = work.filter((r) => r.status === "stopped").length;
		const running = work.filter((r) => r.status === "running").length;
		const full = work.filter((r) => r.contextStopped).length;
		const workers = mine.filter((r) => r.worker).length;
		const how = [ok && `${ok} ok`, failed && `${failed} failed`, stopped && `${stopped} stopped`, running && `${running} still running`].filter(Boolean).join(", ");
		const parts = [`${times(work.length, "run", "runs")}${how ? `: ${how}` : ""}`];
		if (workers) parts.push(times(workers, "worker", "workers"));
		if (compactions) parts.push(`summarized ${times(compactions, "time", "times")}`);
		if (full) parts.push(`context full in ${times(full, "run", "runs")}`);
		lines.push(`- ${label}: ${parts.join("; ")}.`);
	}
	if (quiet.length) lines.push(`- No runs: ${quiet.join(", ")}.`);
	const since = now - staleDays * DAY;
	const stale = personas.filter((p) => !p.broken && p.schedules.length && !runs.some((r) => r.persona === p.id && r.triggers.includes("cron") && Date.parse(r.started) >= since));
	if (stale.length) {
		lines.push("", `Schedules that have not fired in ${times(staleDays, "day", "days")}:`);
		for (const p of stale) lines.push(`- ${p.name === p.id ? p.id : `${p.name} (${p.id})`}: ${p.schedules.join(", ")}`);
	}
	return lines.join("\n");
}

type State = { last: number };

/** The digest's hooks: each sweep, if the cron has fired since the last digest, one notice. The first sweep only notes the time. */
export function digestHooks(env: HouseEnv): { sweep(): void } | undefined {
	const config = env.config as DigestConfig | undefined;
	if (!config) return undefined;
	const file = path.join(env.dataDir, "state.json");
	const read = (): State | undefined => {
		try {
			const s = JSON.parse(fs.readFileSync(file, "utf8"));
			return typeof s?.last === "number" ? s : undefined;
		} catch {
			return undefined;
		}
	};
	const write = (s: State) => {
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(s));
		fs.renameSync(tmp, file);
	};
	const cron = new Cron(config.at, { paused: true });
	return {
		sweep() {
			const now = env.now();
			const s = read();
			if (!s) return write({ last: now });
			const due = cron.nextRun(new Date(s.last));
			if (!due || due.getTime() > now) return;
			const id = `digest-${new Date(due.getTime()).toISOString().slice(0, 10)}`;
			const text = digestText(env.personas(), env.runs(now - Math.max(7, config.staleDays) * DAY), now, config.staleDays);
			env.mail.send({ id, to: env.owner.id, kind: "notice", thread: id, hop: 0, body: text });
			write({ last: now });
			env.log(`EVENT digest ${id}`);
		},
	};
}

export default {
	name: "digest",
	description: "A weekly notice to the owner: each persona's runs, how they ended, and schedules that stopped firing.",
	api: 8,
	config: {
		key: "digest",
		settings: [
			{ at: "at", label: "When", kind: "text", default: DEFAULT_AT, help: "A cron expression in this computer's time. The default is Sundays at 18:00." },
			{ at: "stale_days", label: "Quiet schedule after", kind: "int", min: 1, default: DEFAULT_STALE_DAYS, help: "Days without a scheduled run before a schedule is listed as not firing." },
		],
		parse: parseDigest,
	},
	house: (env) => digestHooks(env),
} satisfies Plugin;
