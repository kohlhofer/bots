// The house digest (docs/digest.md): once a week, a notice to the owner with each persona's runs of the last seven days (how many, how they
// ended, how often the conversation was summarized, how often the context filled up) and the schedules that have not fired for a while; and,
// when `daily` is on, once a day a notice of what each persona made that day and what waits on the owner. It reads the run records through
// HouseEnv.runs, the personas through HouseEnv.personas, the cards through HouseEnv.waiting and the other plugins' lines through HouseEnv.reports
// (API 13), and writes nothing but the notices and its own runs/digest/state.json. Bundled (src/plugin.ts BUNDLED): a `digest:` block turns it on.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import type { HouseEnv, Plugin, PluginPersona, PluginReport, PluginRunRecord, PluginWaiting } from "../../src/plugin-api.ts";

/** `daily`: the cron the daily notice goes out on, present only when it is on. */
export type DigestConfig = { at: string; staleDays: number; daily?: string };
export const DEFAULT_AT = "0 18 * * 0";
export const DEFAULT_STALE_DAYS = 7;
/** Every day at 18:00: the working day is over, so it is the day's whole story, and there is still an evening to answer what waits. */
export const DEFAULT_DAILY_AT = "0 18 * * *";
const DAY = 86_400_000;
const WEEK = 7 * DAY;
const FIELDS = ["at", "stale_days", "daily", "daily_at"];

const checkCron = (v: unknown, field: string, example: string, bad: (field: string, why: string) => Error): string => {
	if (typeof v !== "string") throw bad(field, `must be a cron expression, such as "${example}"`);
	try {
		new Cron(v, { paused: true });
	} catch (err) {
		throw bad(field, `is not a cron expression: ${(err as Error).message}`);
	}
	return v;
};

export function parseDigest(raw: unknown, ctx: { file: string }): DigestConfig {
	const bad = (field: string, why: string) => new Error(`parsing ${ctx.file}: digest.${field} ${why}`);
	if (raw === true) return { at: DEFAULT_AT, staleDays: DEFAULT_STALE_DAYS };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`parsing ${ctx.file}: digest must be a block, such as digest: {}`);
	const r = raw as Record<string, unknown>;
	for (const k of Object.keys(r)) if (!FIELDS.includes(k)) throw bad(k, `is not a field (${FIELDS.join(", ")})`);
	const at = checkCron(r.at === undefined ? DEFAULT_AT : r.at, "at", DEFAULT_AT, bad);
	const stale = r.stale_days === undefined ? DEFAULT_STALE_DAYS : r.stale_days;
	if (typeof stale !== "number" || !Number.isInteger(stale) || stale < 1 || stale > 60) throw bad("stale_days", "must be a whole number from 1 to 60");
	if (r.daily !== undefined && typeof r.daily !== "boolean") throw bad("daily", "must be true or false");
	const dailyAt = checkCron(r.daily_at === undefined ? DEFAULT_DAILY_AT : r.daily_at, "daily_at", DEFAULT_DAILY_AT, bad);
	return { at, staleDays: stale, ...(r.daily === true ? { daily: dailyAt } : {}) };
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

const FAILED = new Set(["failed", "timeout", "interrupted"]);
/** Shown per persona before "and N more". */
const MAX_RUNS = 3;
const MAX_FAILED = 3;
const runHref = (r: PluginRunRecord) => `#/runs/${encodeURIComponent(r.id)}/${r.started.slice(0, 10)}`;
const chatHref = (id: string) => `#/p/${encodeURIComponent(id)}`;
/** A link the page opens in place: its words with nothing that would end the link early. */
const link = (words: string, href: string) => `[${words.replace(/[[\]]/g, "")}](${href})`;

/**
 * A persona's words for one line of a notice from bots: its first line, without the marks that would make Markdown of it (a link of its own
 * among them, which would read as bots'), without control characters, at most 120 characters, in quotes.
 */
export function quoteLine(text: string | null | undefined): string | undefined {
	const first = String(text ?? "")
		.split("\n")
		.map((l) => l.replace(/^\s*(?:[#>*+-]+|\d+[.)])\s*/, "").trim())
		.find(Boolean);
	if (!first) return undefined;
	const clean = first
		.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
		.replace(/[[\]`*_<>]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return undefined;
	return `"${clean.length > 120 ? `${clean.slice(0, 119).trimEnd()}…` : clean}"`;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/**
 * The daily notice's text: per persona that made something from `since` on or has something waiting on the owner, what waits first (cards,
 * held notes, failed runs, its pause, a spend cap, a plugin's question), then what it made (finished runs by their answer's first line, a
 * plugin's work such as tasks done, pull requests its builds opened), each with a link into the page. Undefined on a quiet day.
 */
export function dailyText(
	personas: readonly PluginPersona[],
	runs: readonly PluginRunRecord[],
	waiting: readonly PluginWaiting[],
	reports: readonly PluginReport[],
	since: number,
	now: number,
): string | undefined {
	const today = runs.filter((r) => Date.parse(r.started) >= since);
	const ids = [...new Set([...personas.map((p) => p.id), ...waiting.map((w) => w.persona), ...reports.map((r) => r.persona)])];
	const named = new Map(personas.map((p) => [p.id, p]));
	const name = (id: string) => named.get(id)?.name ?? id;
	const blocks: string[] = [];
	for (const id of ids.sort((a, b) => name(a).localeCompare(name(b)))) {
		const p = named.get(id);
		const needs: string[] = [];
		const made: string[] = [];
		const cards = waiting.filter((w) => w.persona === id);
		const notes = cards.filter((w) => w.kind === "note").length;
		const asks = cards.length - notes;
		if (asks) needs.push(`${asks === 1 ? "A card waits" : `${asks} cards wait`} for your answer. ${link("Approvals", "#/approvals")}`);
		if (notes) needs.push(`${notes === 1 ? "A note it wanted to keep waits" : `${notes} notes it wanted to keep wait`} for your Keep. ${link("Approvals", "#/approvals")}`);
		const failed = today.filter((r) => r.persona === id && FAILED.has(r.status));
		for (const r of failed.slice(-MAX_FAILED)) needs.push(`${r.worker ? "A worker's run" : "A run"} ended ${r.status === "failed" ? "with an error" : r.status === "timeout" ? "at its time limit" : "interrupted"}. ${link("See the run", runHref(r))}`);
		if (failed.length > MAX_FAILED) needs.push(`${plural(failed.length - MAX_FAILED, "more run", "more runs")} failed. ${link("Activity", "#/feed/runs")}`);
		if (p?.paused) needs.push(`Paused by you: its messages and schedules wait. ${link("Resume it in its chat", chatHref(id))}`);
		if (p?.muted) needs.push(`Muted after 5 failed runs in an hour: its unattended work waits. ${link("Unmute it in its chat", chatHref(id))}`);
		if (p?.capped) needs.push(`A spend cap holds its work until the cap resets. ${link("Its limits", `${chatHref(id)}/setup`)}`);
		for (const r of reports.filter((x) => x.persona === id && x.needs)) needs.push(`${r.text}${r.href ? ` ${link("Open it", r.href)}` : ""}`);
		// Bots' own turns (session upkeep, the weekly review) and workers made nothing of their own to show.
		const done = today.filter((r) => r.persona === id && r.status === "succeeded" && !r.worker && !r.build && !r.triggers.includes("upkeep") && !r.triggers.includes("reflect"));
		for (const r of done.slice(-MAX_RUNS)) made.push(`${quoteLine(r.summary) ?? "A run finished."} ${link("See the run", runHref(r))}`);
		if (done.length > MAX_RUNS) made.push(`${plural(done.length - MAX_RUNS, "more run", "more runs")} finished. ${link("Activity", "#/feed/runs")}`);
		for (const r of reports.filter((x) => x.persona === id && !x.needs)) made.push(`${r.text}${r.href ? ` ${link("Open it", r.href)}` : ""}`);
		const prs = new Map(today.filter((r) => r.build?.persona === id && r.build.pr).map((r) => [r.build!.pr!, r.build!.title]));
		for (const [pr, title] of prs) made.push(`Opened a pull request, ${quoteLine(title) ?? "a change"}: ${pr}`);
		if (!needs.length && !made.length) continue;
		blocks.push([link(p && p.name !== id ? `${p.name} (${id})` : id, chatHref(id)), ...needs.map((l) => `- Needs you: ${l}`), ...made.map((l) => `- ${l}`)].join("\n"));
	}
	if (!blocks.length) return undefined;
	return [`The day in the house, ${day(now)}.`, ...blocks].join("\n\n");
}

/** `daily`: when the last daily notice went (or the daily mode was first seen), absent while it is off. */
type State = { last: number; daily?: number };

/** The local date of a time, YYYY-MM-DD: a notice's id names the day its cron fired. */
const localDay = (ms: number) => {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * The digest's hooks: each sweep, if the weekly cron has fired since the last digest, one notice; with `daily` on, if the daily cron has
 * fired since the last daily notice, one notice unless the day was quiet. A first sweep (or the first with `daily` on) only notes the time.
 */
export function digestHooks(env: HouseEnv): { sweep(): void } | undefined {
	const config = env.config as DigestConfig | undefined;
	if (!config) return undefined;
	const file = path.join(env.dataDir, "state.json");
	const read = (): State | undefined => {
		try {
			const s = JSON.parse(fs.readFileSync(file, "utf8"));
			return typeof s?.last === "number" ? { last: s.last, ...(typeof s.daily === "number" ? { daily: s.daily } : {}) } : undefined;
		} catch {
			return undefined;
		}
	};
	const write = (s: State) => {
		const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(s));
		fs.renameSync(tmp, file);
	};
	const cron = new Cron(config.at, { paused: true });
	const daily = config.daily ? new Cron(config.daily, { paused: true }) : undefined;
	return {
		sweep() {
			const now = env.now();
			const s = read();
			if (!s) return write({ last: now, ...(daily ? { daily: now } : {}) });
			let changed = false;
			const due = cron.nextRun(new Date(s.last));
			if (due && due.getTime() <= now) {
				const id = `digest-${new Date(due.getTime()).toISOString().slice(0, 10)}`;
				const text = digestText(env.personas(), env.runs(now - Math.max(7, config.staleDays) * DAY), now, config.staleDays);
				env.mail.send({ id, to: env.owner.id, kind: "notice", thread: id, hop: 0, body: text });
				s.last = now;
				changed = true;
				env.log(`EVENT digest ${id}`);
			}
			if (daily && s.daily === undefined) {
				s.daily = now;
				changed = true;
			} else if (daily && s.daily !== undefined) {
				const at = daily.nextRun(new Date(s.daily));
				if (at && at.getTime() <= now) {
					// The day since the last daily notice, and no more than a day before this one was due: a bots stopped for a week reports its last day.
					const since = Math.max(s.daily, at.getTime() - DAY);
					const id = `digest-day-${localDay(at.getTime())}`;
					const text = dailyText(env.personas(), env.runs(since), env.waiting(), env.reports(since), since, now);
					if (text) {
						env.mail.send({ id, to: env.owner.id, kind: "notice", thread: id, hop: 0, body: text });
						env.log(`EVENT digest ${id}`);
					} else env.log(`EVENT digest-quiet ${id}`);
					s.daily = now;
					changed = true;
				}
			}
			// Daily off: its time is dropped, so turning it on again starts from then and does not report the days it was off.
			if (!daily && s.daily !== undefined) {
				delete s.daily;
				changed = true;
			}
			if (changed) write(s);
		},
	};
}

export default {
	name: "digest",
	description: "A weekly notice to the owner of each bot's runs and the schedules that stopped firing, and if asked a daily one of what each made and what waits on the owner.",
	api: 13,
	config: {
		key: "digest",
		settings: [
			{ at: "at", label: "When", kind: "text", default: DEFAULT_AT, help: "A cron expression in this computer's time. The default is Sundays at 18:00." },
			{ at: "stale_days", label: "Quiet schedule after", kind: "int", min: 1, default: DEFAULT_STALE_DAYS, help: "Days without a scheduled run before a schedule is listed as not firing." },
			{ at: "daily", label: "A summary each day too", kind: "yesno", default: false, help: "Also a notice each day of what each bot made and what waits on you. Nothing is sent on a quiet day." },
			{ at: "daily_at", label: "Each day at", kind: "text", default: DEFAULT_DAILY_AT, help: "A cron expression in this computer's time. The default is 18:00, once the working day is over." },
		],
		parse: parseDigest,
	},
	house: (env) => digestHooks(env),
} satisfies Plugin;
