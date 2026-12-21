// What the owner reads and answers: the messages and the feed under /api/messages and /api/feed, the surfaces under /api/surfaces, the cast
// report, the weekly outcomes, the owner's feedback on a reply, and search. web.ts checks the Host and the bearer token before a request
// reaches here. A surface's answer is JSON of at most 64 KB read within 10 seconds, and never carries the token; the other bodies are the
// lenient JSON of readJson.
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { RunDoc } from "./docs.ts";
import { inverseOf, readUndone } from "./undo.ts";
import { receiptStates } from "./receipts.ts";
import { autoKeptNotes } from "./notes.ts";
import { recentUses, type GrantUse } from "./grants.ts";
import { checkAttachments } from "./attachments.ts";
import { parse, PERSONA, TOKEN, ulid, type House, type Message, type Meta } from "./house.ts";
import { ADMIN } from "./persona.ts";
import { addLocalDays, liveRun, localDate, readAround, readDay, readRecord, type RunRecord } from "./records.ts";
import { readMemoryChanges, type MemoryChange } from "./memory-log.ts";
import { castMessageId, castReport } from "./cast.ts";
import { readOutcomes, reviewRunIn, stampTime } from "./outcome.ts";
import { FEED_MEMORY_BYTES, FEED_MEMORY_RECORDS } from "./thresholds.ts";
import { readChanges, type SkillChange } from "./skills.ts";
import { appendFeedback, excerpt, feedbackBody, MAX_NOTE, readFeedback } from "./feedback.ts";
import type { Runtime } from "./runtime.ts";
import { escapeControls } from "./text.ts";
import { readToolChanges, type ToolChange } from "./setup-log.ts";
import { listSurfaces, readSurface, shownBy, surfaceView } from "./surface.ts";
import { error, json, jsonOf, readJson, type PageTokens, type Res } from "./web-http.ts";

/** What of the runtime these routes use. */
export type MessagesHost = Pick<Runtime, "house" | "answerSurface" | "askAdminAboutCast" | "bus" | "deliver" | "houses" | "deliverOwnerMessage" | "active" | "harness" | "now" | "passOn" | "personas" | "recall" | "surfaceGet" | "surfacesOpen" | "toolLabel">;

/** The prefixes web.ts sends here. */
export const MESSAGE_PREFIXES = ["/api/surfaces", "/api/messages", "/api/feed", "/api/cast", "/api/outcomes", "/api/feedback", "/api/search"] as const;

/** A route handler's answer when the route is not one of its own. */
const MISS = Symbol("not this module's route");

/** The shortest piece of the bearer token that is refused too: a token split across two fields, or cut short, still carries 16 characters of it. */
const TOKEN_PIECE = 16;
/** Whether any string in a JSON value contains the bearer token or any piece of it of 16 characters or more: an answer that carries it is refused, and nothing of it is written. */
function holds(v: unknown, secret: string, depth = 0): boolean {
	if (typeof v === "string") {
		if (!secret.length || v.includes(secret)) return secret.length > 0;
		// Any substring of 16 or more characters contains the window of 16 that starts it, so the windows of the token are enough.
		for (let i = 0; i + TOKEN_PIECE <= secret.length; i++) if (v.includes(secret.slice(i, i + TOKEN_PIECE))) return true;
		return false;
	}
	if (depth > 8 || !v || typeof v !== "object") return false;
	return Object.entries(v).some(([k, x]) => holds(k, secret, depth + 1) || holds(x, secret, depth + 1));
}

const messageJson = (m: Message, done: boolean) => ({ ...m.meta, body: m.body, done });

/** A skill change as a feed item: from the persona (or alex, or bots when it archived it), kind skill, with its diff. */
const skillItem = (c: SkillChange): Record<string, unknown> => ({
	id: c.id,
	kind: "skill",
	from: c.by,
	to: c.persona,
	thread: c.id,
	hop: 0,
	created: c.at,
	body: "",
	done: true,
	persona: c.persona,
	name: c.name,
	action: c.action,
	by: c.by,
	run: c.run ?? null,
	diff: c.diff,
});

/** A tool the owner turned on or off on the Setup page, as a feed item: kind tools. */
const toolsItem = (c: ToolChange, label: string): Record<string, unknown> => ({
	id: c.id,
	kind: "tools",
	from: c.by,
	to: c.persona,
	thread: c.id,
	hop: 0,
	created: c.at,
	body: "",
	done: true,
	persona: c.persona,
	by: c.by,
	tool: c.tool,
	label,
	action: c.action,
	before: c.before,
	after: c.after,
	warnings: c.warnings ?? [],
});

/** A call a standing grant let run without a card, as a feed item: kind grant, with the arguments it ran with. */
const grantItem = (u: GrantUse, undo: (u: GrantUse) => string | null): Record<string, unknown> => ({
	id: `${u.grant}-${u.at}-${u.run}`,
	kind: "grant",
	from: u.persona,
	to: u.persona,
	thread: u.grant,
	hop: 0,
	created: u.at,
	body: "",
	done: true,
	persona: u.persona,
	grant: u.grant,
	server: u.server,
	tool: u.tool,
	run: u.run || null,
	// An older use kept what it ran with; one from the decision log keeps the argument names only (its run shows the call).
	args: escapeControls(u.args ?? ""),
	keys: (u.keys ?? []).map((k) => escapeControls(k)),
	source: u.source ? escapeControls(u.source) : null,
	use: u.id ?? null,
	// How the call ended: went, failed, or null when that was not recorded (src/grants.ts Ran).
	ran: u.ran ?? null,
	undo: undo(u),
	because: u.grant === "words" && u.because ? escapeControls(u.because) : null,
});

/** Each use's undo: `can` (an inverse exists and the call went through), `done`, `unknown` (pressed, and the outcome was not written), or null for none. */
function grantItems(house: House, now: number): Record<string, unknown>[] {
	const undone = readUndone(house, now);
	return recentUses(house, now).map((u) =>
		grantItem(u, (x) => {
			const d = x.id ? undone.get(x.id) : undefined;
			if (d) return d.ok ? "done" : "unknown";
			// Only a call known to have gone through has Undo (src/grants.ts Ran).
			return x.id && x.ran === "went" && inverseOf(x) ? "can" : null;
		}),
	);
}

/** A note a standing keep put into memory, as a feed item: kind memory, with Undo while the line is in. */
function keptNoteItems(house: House): Record<string, unknown>[] {
	return autoKeptNotes(house).map((c) => ({
		id: c.id,
		kind: "memory",
		note: true,
		from: c.persona,
		to: c.persona,
		thread: c.id,
		hop: 0,
		created: c.decided_at ?? c.asked_at,
		body: "",
		done: true,
		persona: c.persona,
		run: c.run || null,
		line: escapeControls(c.line),
		why: c.why,
		undo: c.undone_at ? "done" : "can",
	}));
}

/** A memory rewrite as a feed item: kind memory, with the lines it dropped and its diff. */
const memoryItem = (c: MemoryChange): Record<string, unknown> => ({
	id: c.id,
	kind: "memory",
	from: c.by,
	to: c.persona,
	thread: c.id,
	hop: 0,
	created: c.at,
	body: "",
	done: true,
	persona: c.persona,
	by: c.by,
	run: c.run ?? null,
	review: c.review === true,
	before_chars: c.before_chars,
	after_chars: c.after_chars,
	shrink: c.shrink === true,
	dropped: c.dropped.length,
	dropped_total: c.dropped_total ?? c.dropped.length,
	kept: c.dropped.filter((d) => d.keep).length,
	diff: c.diff,
	// The owner's own edit on the Setup page: `by` is the owner's id.
	...(c.action === "edited" ? { action: "edited" } : {}),
	...(c.action === "archived" ? { archived: true, moved_full: (c.moved ?? []).filter((m) => m.why === "full").length, moved_expired: (c.moved ?? []).filter((m) => m.why === "expired").length } : {}),
});

/** Every message of these inboxes and their done/, newest first by created, then id. */
export function readAll(house: House, who: string[]): ReturnType<typeof messageJson>[] {
	const out: ReturnType<typeof messageJson>[] = [];
	for (const w of who) {
		const inbox = house.inbox(w);
		for (const [dir, done] of [
			[inbox, false],
			[path.join(inbox, "done"), true],
		] as const) {
			let names: string[] = [];
			try {
				names = fs.readdirSync(dir);
			} catch {
				continue;
			}
			for (const n of names) {
				if (n.startsWith(".") || !n.endsWith(".md")) continue;
				const p = path.join(dir, n);
				try {
					if (!fs.statSync(p).isFile()) continue;
					const { meta, body } = parseFile(p, n.slice(0, -3), w);
					out.push(messageJson({ meta, body, path: p }, done));
				} catch {}
			}
		}
	}
	const t = (m: { created: string }) => {
		const v = Date.parse(m.created);
		return Number.isNaN(v) ? -Infinity : v;
	};
	return out.sort((a, b) => t(b) - t(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}
const parseFile = (p: string, stem: string, owner: string) => parse(fs.readFileSync(p, "utf8"), stem, owner);

/**
 * `handled_in` (the newest run whose batch had the message) and `sent_in` (the run of the sending persona that was
 * live when it was written), each `{run, date}` or null, from the records of today and the messages' dates.
 */
function linkRuns(runsDir: string, messages: Record<string, unknown>[], now: number, ownerId: string): void {
	const dates = new Set([localDate(now)]);
	for (const m of messages) {
		const t = Date.parse(String(m.created));
		if (!Number.isNaN(t)) for (const d of [-1, 0, 1]) dates.add(localDate(addLocalDays(t, d)));
	}
	const runs: RunRecord[] = [...dates]
		.sort()
		.reverse()
		.slice(0, 8)
		.flatMap((d) => readDay(runsDir, d));
	const link = (r: RunRecord) => ({ run: r.id, date: localDate(Date.parse(r.started)) });
	for (const m of messages) {
		const id = String(m.id);
		const from = String(m.from);
		const at = Date.parse(String(m.created));
		const handled = runs.filter((r) => r.consumed.includes(id) && (r.prompt_sent || r.status === "running")).sort((a, b) => Date.parse(b.started) - Date.parse(a.started))[0];
		const sent =
			Number.isNaN(at) || from === ownerId || from === "bots"
				? undefined
				: liveRun(runs, from, at);
		m.handled_in = handled ? link(handled) : null;
		m.sent_in = sent ? link(sent) : null;
	}
}

/** Steers and queued messages both stay in the inbox until the run ends. Check the ledger once per recipient. */
async function followUpStates(r: MessagesHost, page: ReturnType<typeof readAll>) {
	const pending = page.filter((m) => !m.done && m.from === r.house.owner.id && m.kind === "message");
	const result = new Map<string, boolean>();
	for (const to of new Set(pending.map((m) => m.to))) {
		const active = r.active.get(to);
		if (!active || !pending.some((m) => m.to === to && !active.run.messages.includes(m.id))) continue;
		const run = (await r.harness.snapshot(RunDoc, active.conv.id, context))?.current;
		if (run?.runId !== active.run.runId) continue;
		const steers = new Set(run.steers?.map((s) => s.message));
		for (const m of pending) if (m.to === to && !run.messages.includes(m.id)) result.set(m.id, steers.has(m.id));
	}
	return result;
}

function limitOf(url: URL, fallback: number): number | undefined {
	const l = url.searchParams.get("limit");
	if (l === null) return fallback;
	if (!/^\d+$/.test(l)) return undefined;
	return Math.min(Number(l), 1000);
}


/** The routes, given the page's token: an answer to a surface that carries it is refused. */
export function messageRoutes(o: { tokens: PageTokens }) {
	const { tokens } = o;

	/** Answers a route under MESSAGE_PREFIXES; false when it is none of these. */
	async function handle(r: MessagesHost, req: http.IncomingMessage, res: Res, method: string, route: string, url: URL): Promise<boolean> {
		return (await serve(r, req, res, method, route, url)) !== MISS;
	}

	async function serve(r: MessagesHost, req: http.IncomingMessage, res: Res, method: string, route: string, url: URL): Promise<void | typeof MISS> {
		let m: RegExpExecArray | null;
		// GET /api/surfaces: what still waits for the owner, from the files. GET /api/surfaces/<id>?persona=<id>: one, as the page draws it.
		if (method === "GET" && route === "/api/surfaces") return json(res, 200, { surfaces: r.surfacesOpen() }, { "cache-control": "no-store" });
		const surfaceRoute = /^\/api\/surfaces\/([^/]+?)(?:\/(action))?$/.exec(route);
		if (surfaceRoute && method === "GET" && !surfaceRoute[2]) {
			const out = r.surfaceGet(url.searchParams.get("persona"), decodeURIComponent(surfaceRoute[1]));
			return json(res, out.status, out.body, { "cache-control": "no-store" });
		}
		// POST /api/surfaces/<id>/action {persona, rev, component, values}: the owner's press or submit; the bearer token, a JSON body of at most 64 KB.
		if (surfaceRoute && method === "POST" && surfaceRoute[2]) {
			const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
			const got = await jsonOf(req, { max: 64 * 1024, ms: 10_000, type: true, object: true });
			if (!got.ok) return reply(got.status, { error: got.error });
			const body = got.value;
			// What is typed goes to a persona: the token that lets this page act is never sent on.
			if (tokens(req).some((t) => holds(body, t))) return reply(400, { error: "That looks like the bots token; it is never sent to a bot." });
			const out = r.answerSurface(decodeURIComponent(surfaceRoute[1]), body as Record<string, unknown>);
			return reply(out.status, out.body);
		}

		if (method === "GET" && route === "/api/messages") {
			const limit = limitOf(url, 100);
			if (limit === undefined) return error(res, 400, "limit must be a number");
			const p = url.searchParams.get("persona");
			let who: string[];
			if (p !== null) {
				if (!(p === r.house.owner.id || PERSONA.test(p))) return error(res, 400, "bad persona id");
				if (p !== r.house.owner.id && !r.personas.personas.has(p)) return error(res, 404, `no persona ${p}`);
				who = [p];
			} else who = [...r.personas.personas.keys(), r.house.owner.id];
			// The page takes its unread state from this list: what still waits in alex/inbox comes along past the limit.
			const all = readAll(r.house, who);
			const page = all.slice(0, limit);
			const shown = new Set(page.map((x) => x.id));
			const waiting = who.includes(r.house.owner.id) ? all.filter((x) => x.to === r.house.owner.id && !x.done && !shown.has(x.id)) : [];
			// A message that shows a surface carries its view when the file is what the message says: the page draws it, and an older page shows the body.
			const now = r.now();
			const receipts = receiptStates(r.house, [...page, ...waiting].flatMap((x) => (x.receipt ? [x.receipt] : [])));
			const followUps = r.houses.delivery ? await followUpStates(r, page) : undefined;
			const out = [...page, ...waiting].map((x) => {
				if (followUps?.has(x.id)) return { ...x, steered: followUps.get(x.id) };
				if (x.receipt) return { ...x, receipt_undo: receipts.get(x.receipt) ?? null };
				if (typeof x.surface !== "string" || x.to !== r.house.owner.id) return x;
				const file = readSurface(r.house, x.from, x.surface);
				return file && shownBy(r.house, file)?.meta.id === x.id ? { ...x, surface_view: surfaceView(r.house, file, now, listSurfaces(r.house, x.from)) } : x;
			});
			return json(res, 200, { messages: out });
		}

		if (method === "GET" && route === "/api/feed") {
			const limit = limitOf(url, 200);
			if (limit === undefined) return error(res, 400, "limit must be a number");
			const who = [...r.personas.personas.keys(), ...r.personas.errors.keys(), r.house.owner.id];
			const seen = new Set<string>();
			const all = readAll(r.house, who);
			// A message the owner passed on lives twice, his copy and the delivery: the feed keeps the delivery and says he passed it on.
			const passed = new Map(all.filter((x) => x.to === r.house.owner.id && x.passed_on).map((x) => [x.id, x.passed_on]));
			const messagesIn = all
				.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)))
				.map((x) => (x.to !== r.house.owner.id && passed.has(x.id) ? { ...x, passed_on: passed.get(x.id) } : x))
				// Schedule fires are the house's own bookkeeping; the persona's inbox still shows them. A skill's receipt is its skill item below.
				.filter((x) => !(x.from === "bots" && (x.kind === "schedule" || x.kind === "reflect" || x.kind === "ui-action" || x.receipt?.startsWith("skill_")))) as Record<string, unknown>[];
			// A persona's own change, with the Undo of its receipt (src/receipts.ts) while it is kept.
			const skills = readChanges(r.house);
			const receipts = receiptStates(r.house, [...skills.filter((c) => c.by === c.persona).map((c) => c.id), ...messagesIn.flatMap((x) => (typeof x.receipt === "string" ? [x.receipt] : []))]);
			for (const x of messagesIn) if (typeof x.receipt === "string") x.receipt_undo = receipts.get(x.receipt) ?? null;
			// Skill and memory changes, as items in the same stream: "ops updated its skill digest" with the diff.
			const items = [...messagesIn, ...skills.map((c): Record<string, unknown> => ({ ...skillItem(c), undo: receipts.get(c.id) ?? null })), ...readMemoryChanges(r.house, { records: FEED_MEMORY_RECORDS, bytes: FEED_MEMORY_BYTES, cap: FEED_MEMORY_BYTES }).map(memoryItem), ...readToolChanges(r.house).map((c) => toolsItem(c, r.toolLabel(c.tool))), ...grantItems(r.house, r.now()), ...keptNoteItems(r.house)]
				.sort((a, b) => (Date.parse(String(b.created)) || 0) - (Date.parse(String(a.created)) || 0) || (String(a.id) < String(b.id) ? 1 : -1))
				.slice(0, limit);
			linkRuns(r.house.runsDir(), items, r.now(), r.house.owner.id);
			return json(res, 200, { messages: items });
		}

		if (method === "POST" && route === "/api/messages") {
			const body = await readJson(req);
			const to = String(body?.to ?? "");
			const text = typeof body?.text === "string" ? body.text : "";
			const thread = body?.thread === undefined || body?.thread === null ? undefined : String(body.thread);
			if (!PERSONA.test(to) || to === r.house.owner.id) return error(res, 400, "to must be a persona id");
			if (thread !== undefined && !TOKEN.test(thread)) return error(res, 400, "bad thread id");
			if (!text.trim() || Buffer.byteLength(text) > 32 * 1024) return error(res, 400, "text must be 1 byte to 32 KB");
			const policy = r.houses.delivery;
			const delivery = policy ? policy(to, body?.mode) : body?.mode === undefined ? "current" : null;
			if (delivery !== "current" && delivery !== "next") return error(res, 400, "Unsupported delivery option.");
			const loadError = r.personas.errors.get(to);
			if (!r.personas.personas.has(to) && loadError === undefined) return error(res, 404, `no persona ${to}`);
			let attachments: string[];
			try {
				attachments = checkAttachments(r.house, body?.attachments);
			} catch (err) {
				return error(res, 400, (err as Error).message);
			}
			const id = ulid();
			const meta: Meta = { id, from: r.house.owner.id, to, thread: thread ?? id, hop: 0, created: new Date().toISOString(), kind: "message" };
			if (attachments.length) meta.attachments = attachments;
			const { path: p, steered } = await r.deliverOwnerMessage(meta, `${text}\n`, loadError === undefined ? delivery : "hold");
			const out: Record<string, unknown> = messageJson({ meta, body: `${text}\n`, path: p }, false);
			if (steered || (policy && steered !== undefined)) out.steered = steered;
			if (loadError !== undefined) out.warning = `${to} has an error in persona.md: ${loadError}; the message waits until it loads`;
			return json(res, 201, out);
		}

		// The cast report: idle, failing, overlapping and overloaded personas, computed from the records now. Writes nothing.
		if (method === "GET" && route === "/api/cast") {
			const now = r.now();
			return json(res, 200, { at: new Date(now).toISOString(), personas: castReport(r.house, r.personas.personas, now).map((row) => ({ ...row, asked: r.house.exists(ADMIN, castMessageId(row.persona, now)) })) });
		}
		// POST /api/cast/ask {persona}: the owner asks the admin to look at a flagged persona; one message from bots per persona and week.
		if (method === "POST" && route === "/api/cast/ask") {
			const body = (await readJson(req)) ?? {};
			if (typeof body.persona !== "string" || !PERSONA.test(body.persona)) return error(res, 400, "persona must be a persona id");
			const out = r.askAdminAboutCast(body.persona);
			return json(res, out.status, out.body);
		}

		// The weekly scorecards (runs/outcomes.jsonl), newest week first, each held line joined to its review run.
		if (method === "GET" && route === "/api/outcomes") {
			const p = url.searchParams.get("persona");
			if (p !== null && !PERSONA.test(p)) return error(res, 400, "bad persona id");
			const w = url.searchParams.get("weeks");
			if (w !== null && !/^\d{1,3}$/.test(w)) return error(res, 400, "weeks must be a number");
			const weeks = Math.min(Math.max(Number(w ?? 8), 1), 104);
			const lines = readOutcomes(r.house, { records: 5000 }).filter((o) => p === null || o.persona === p);
			const keep = [...new Set(lines.map((o) => o.week))].sort().reverse().slice(0, weeks);
			const days = new Map<string, RunRecord[]>();
			const around = (at: number) => [-1, 0, 1].flatMap((d) => {
				const date = localDate(addLocalDays(at, d));
				if (!days.has(date)) days.set(date, readDay(r.house.runsDir(), date));
				return days.get(date)!;
			});
			// The record the line names, read straight from its day; the scan of three days is the fallback for a rerun's other id.
			const directReview = (o: { held: boolean; persona: string; at: string; review_run?: string }) => {
				if (!o.held || !o.review_run) return undefined;
				for (const d of [0, 1, -1]) {
					const run = readRecord(r.house.runsDir(), localDate(addLocalDays(Date.parse(o.at), d)), o.review_run);
					if (run && run.persona === o.persona && run.triggers.includes("reflect")) return run;
				}
				return undefined;
			};
			const grouped = keep.map((week) => ({
				week,
				at: new Date(stampTime(week)).toISOString(),
				lines: lines
					.filter((o) => o.week === week)
					.sort((a, b) => (a.persona < b.persona ? -1 : a.persona > b.persona ? 1 : 0))
					.map((o) => {
						const run = directReview(o) ?? reviewRunIn(around(Date.parse(o.at)), o);
						return { ...o, review: run ? { run: run.id, date: localDate(Date.parse(run.started)), status: run.status, reflect: run.reflect ?? null } : null };
					}),
			}));
			return json(res, 200, { weeks: grouped });
		}

		// The owner's verdict on a persona's reply: good is logged; wrong is logged and sent to the persona as feedback.
		if (method === "GET" && route === "/api/feedback") {
			const p = url.searchParams.get("persona");
			if (p !== null && !PERSONA.test(p)) return error(res, 400, "bad persona id");
			return json(res, 200, { feedback: readFeedback(r.house, p ?? undefined) });
		}
		if (method === "POST" && route === "/api/feedback") {
			const body = (await readJson(req)) ?? {};
			const who = String(body.persona ?? "");
			const id = String(body.message ?? "");
			const verdict = body.verdict;
			const note = typeof body.note === "string" ? body.note.trim() : "";
			if (verdict !== "good" && verdict !== "wrong") return error(res, 400, "verdict must be good or wrong");
			if (!PERSONA.test(who) || who === r.house.owner.id) return error(res, 400, "persona must be a persona id");
			if (!TOKEN.test(id)) return error(res, 400, "bad message id");
			if (Buffer.byteLength(note) > MAX_NOTE) return error(res, 400, `the note is over ${MAX_NOTE} bytes`);
			if (!r.personas.personas.has(who)) return error(res, 404, `no persona ${who}`);
			const reply = readAll(r.house, [r.house.owner.id]).find((x) => x.id === id && x.from === who);
			if (!reply) return error(res, 404, `no message ${id} from ${who} to ${r.house.owner.id}`);
			const at = new Date(r.now()).toISOString();
			// The run that wrote the reply, found now while its record is at hand: the scorecard counts a Not right against it.
			const sentAt = Date.parse(reply.created);
			const sentIn = Number.isNaN(sentAt) ? undefined : liveRun(readAround(r.house.runsDir(), sentAt), who, sentAt);
			const line = { at, persona: who, message: id, thread: reply.thread, verdict, excerpt: excerpt(reply.body, 300), ...(sentIn ? { run: sentIn.id } : {}), reply_at: reply.created } as const;
			if (verdict === "good") {
				if (readFeedback(r.house, who).some((f) => f.message === id && f.verdict === "good")) return json(res, 200, { ok: true, verdict, already: true });
				appendFeedback(r.house, line);
				r.bus.emitBots("feedback.added", who, null, { message: id, verdict });
				return json(res, 201, { ok: true, verdict });
			}
			const fid = ulid();
			const meta: Meta = { id: fid, from: r.house.owner.id, to: who, thread: reply.thread, hop: 0, created: at, kind: "feedback" };
			const text = feedbackBody(reply, note || undefined, r.house.owner);
			const p = r.deliver(meta, text, { trigger: "alex" });
			appendFeedback(r.house, { ...line, ...(note ? { note } : {}), feedback: fid });
			r.bus.emitBots("feedback.added", who, null, { message: id, verdict });
			return json(res, 201, { ok: true, verdict, message: messageJson({ meta, body: text, path: p }, false) });
		}

		// A notice or a failed run's notice, read by its Dismiss on Home.
		if (method === "POST" && (m = /^\/api\/messages\/([^/]+)\/done$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!TOKEN.test(id)) return error(res, 400, "bad message id");
			const p = path.join(r.house.inbox(r.house.owner.id), `${id}.md`);
			if (!fs.existsSync(p)) return error(res, 404, `no unread message ${id}`);
			r.house.moveToDone({ meta: { id } as Message["meta"], body: "", path: p });
			r.bus.emitBots("messages.read", null, null, { count: 1 });
			return json(res, 200, { ok: true, id });
		}

		// A message the hop limit turned around goes on to the persona it was meant for, as it was sent, at hop 0.
		if (method === "POST" && (m = /^\/api\/messages\/([^/]+)\/pass$/.exec(route))) {
			const id = decodeURIComponent(m[1]);
			if (!TOKEN.test(id)) return error(res, 400, "bad message id");
			const out = r.passOn(id);
			return json(res, out.status, out.body);
		}

		if (method === "GET" && route === "/api/search") {
			const q = (url.searchParams.get("q") ?? "").trim();
			if (!q || q.length > 500) return error(res, 400, "q must be 1 to 500 characters");
			const limit = limitOf(url, 30);
			if (limit === undefined) return error(res, 400, "limit must be a number");
			// The owner sees every source of every persona.
			const hits = await r.recall.find(q, r.house.owner.id, { limit: Math.min(limit, 100) });
			return json(res, 200, { query: q, hits: hits.map(({ source, label, snippet, link, score }) => ({ source, label, snippet, link, score: Math.round(score * 100) / 100 })) });
		}
		return MISS;
	}

	return { handle };
}
