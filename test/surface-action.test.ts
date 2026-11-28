// POST /api/surfaces/:id/action and its siblings over a runtime on the faux provider: one answer, once, at the revision shown, written as a ui-action
// from bots to the persona that made the surface; everything else answers with the status the plan names and writes nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { connectionsOf } from "../src/connections.ts";
import { House, parse, ulid } from "../src/house.ts";
import { memoryStore } from "../src/keychain.ts";
import {
	actionBody,
	actionId,
	actionRecord,
	checkChoice,
	checkValues,
	checkForm,
	EXPIRE_MS,
	expandChoice,
	expandForm,
	fallbackText,
	readSurface,
	surfacePath,
	writeSurface,
	type ChoiceSpec,
	type FormSpec,
	type SurfaceFile,
} from "../src/surface.ts";
import { ALEX } from "./helpers.ts";
import type { RuntimeOptions } from "../src/runtime.ts";
import { listen } from "../src/web.ts";
import { delivered, makeHouse, openRuntime, persona, scanForSecrets, until } from "./helpers.ts";

const TOKEN = "t".repeat(64);
const SECRET = "surface-secret-0123456789-abcdef";
type Ctx = Parameters<FauxResponseFactory>[0];
const choice = checkChoice({ question: "Which day?", options: ["Tuesday", "Wednesday", "Friday"] }, ALEX) as ChoiceSpec;
const form = checkForm({ title: "Dinner on Friday", fields: [{ label: "Where", type: "choice", options: ["Le Bistro", "Chez Paul"], required: true }, { label: "Party size", type: "number", required: true }, { label: "Day", type: "date" }, { label: "Notes", type: "text" }], submit: "Book it" }, ALEX) as FormSpec;

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
}

/** A surface of `to`, written as the tool does: the file, then the message that shows it in the owner's inbox. */
function seed(house: House, spec: ChoiceSpec | FormSpec, o: { to?: string; sid?: string; now?: number; thread?: string; from?: string } = {}) {
	const now = o.now ?? Date.now();
	const sid = o.sid ?? `s_${ulid(now)}`;
	const to = o.to ?? "chief";
	const message = ulid(now);
	const created = new Date(now).toISOString();
	const file: SurfaceFile = {
		v: 1,
		id: sid,
		persona: to,
		kind: spec.kind,
		run: null,
		created,
		updated: created,
		rev: 1,
		title: spec.kind === "form" ? spec.title : spec.question.split("\n")[0],
		message,
		thread: o.thread ?? message,
		origin: { trusted: true, tainted: false, browsed: false },
		state: "open",
		expires: new Date(now + EXPIRE_MS).toISOString(),
		a2ui: spec.kind === "choice" ? expandChoice(spec, sid) : expandForm(spec, sid),
		fallback: fallbackText(spec, "Chief"),
		actions: [],
	};
	writeSurface(house, file);
	house.write({ id: message, from: o.from ?? to, to: house.owner.id, thread: file.thread, hop: 1, created, kind: "question", surface: sid }, file.fallback);
	return file;
}

async function setup(extra: Partial<RuntimeOptions> = {}, steps?: FauxResponseFactory[]) {
	const house = makeHouse({ chief: persona("Chief."), ops: persona("Ops.") });
	const seen: Ctx[] = [];
	const { rt, logs } = await openRuntime(house, steps ?? Array.from({ length: 6 }, () => (async (ctx: Ctx) => (seen.push(ctx), fauxAssistantMessage([fauxText("ok")]))) as FauxResponseFactory), extra);
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN);
	web.attach(rt);
	rt.start();
	const base = `http://127.0.0.1:${port}`;
	const call = (route: string, init: RequestInit & { token?: string | null; type?: string | null } = {}) =>
		fetch(base + route, { ...init, headers: { host: `127.0.0.1:${port}`, ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }), ...(init.type === null ? {} : { "content-type": init.type ?? "application/json" }) } });
	const post = (f: SurfaceFile, body: Record<string, unknown>) => call(`/api/surfaces/${f.id}/action`, { method: "POST", body: JSON.stringify(body) });
	const close = async () => {
		await rt.close();
		await web.close();
	};
	return { house, rt, web, call, post, seen, logs, close };
}
const json = async (r: Response) => (await r.json()) as Record<string, any>;
const actionFiles = (house: House, who = "chief") => delivered(house, who).filter((m) => m.meta.kind === "ui-action");

test("an answer to a question: 200, one ui-action from bots in the surface's thread, the surface answered at rev 2, and the persona woken with the frame", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, choice);
		const r = await t.post(f, { persona: "chief", rev: 1, component: "o2" });
		assert.equal(r.status, 200);
		assert.equal(r.headers.get("cache-control"), "no-store");
		const body = await json(r);
		assert.equal(body.ok, true);
		assert.equal(body.message, actionId(f.id));
		assert.equal(body.surface.state, "answered");
		assert.equal(body.surface.rev, 2);
		const [m] = actionFiles(t.house);
		assert.equal(m.meta.id, actionId(f.id));
		assert.deepEqual([m.meta.from, m.meta.to, m.meta.thread, m.meta.hop, m.meta.kind], ["bots", "chief", f.thread, 0, "ui-action"]);
		const ui = m.meta.ui as Record<string, any>;
		assert.deepEqual([ui.surface, ui.rev, ui.kind, ui.pressed, ui.component, ui.title], [f.id, 1, "choice", "Wednesday", "o2", "Which day?"]);
		assert.deepEqual([ui.question, ui.options], ["Which day?", ["Tuesday", "Wednesday", "Friday"]]);
		assert.deepEqual(ui.buttonIds, ["o1", "o2", "o3"], "each button's own id is in the record");
		assert.deepEqual(ui.a2ui.action, { name: "choose", surfaceId: f.id, sourceComponentId: "o2", timestamp: ui.a2ui.action.timestamp, context: {} });
		const stored = readSurface(t.house, "chief", f.id)!;
		assert.equal(stored.state, "answered");
		assert.equal(stored.rev, 2);
		assert.equal(stored.actions.length, 1);
		assert.deepEqual([stored.actions[0].component, stored.actions[0].pressed, stored.actions[0].message], ["o2", "Wednesday", actionId(f.id)]);
		await until(() => t.seen.length > 0, 10_000, "the persona's run");
		const input = JSON.stringify(t.seen[0].messages.findLast((x) => x.role === "user"));
				assert.match(input, /Alex answered the question with buttons you showed .* by pressing its button \\"o2\\"\./);
		assert.match(input, /> \{\\"question\\":\\"Which day\?\\",\\"buttons\\":\{\\"o1\\":\\"Tuesday\\",\\"o2\\":\\"Wednesday\\",\\"o3\\":\\"Friday\\"\}\}/);
		assert.ok(t.logs.some((l) => l.includes(`EVENT surface-answered chief ${f.id}`)));
	} finally {
		await t.close();
	}
});

test("an answer to a form carries what he typed and chose apart from the persona's words, and shows answered on the next read", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, form);
		const r = await t.post(f, { persona: "chief", rev: 1, component: "submit", values: { f1: ["2"], f2: "2", f3: "2026-12-24", f4: "window seat" } });
		assert.equal(r.status, 200);
		const [m] = actionFiles(t.house);
		const ui = m.meta.ui as Record<string, any>;
		assert.deepEqual(
			ui.fields.map((f: any) => [f.id, f.label, f.value]),
			[["f1", "Where", ["2"]], ["f2", "Party size", "2"], ["f3", "Day", "2026-12-24"], ["f4", "Notes", "window seat"]],
			"in form order, by input id",
		);
		assert.deepEqual(ui.hidden, {});
		assert.deepEqual(ui.a2ui.action.context, { f1: ["2"], f2: "2", f3: "2026-12-24", f4: "window seat" });
		assert.match(m.body, /^- "f4" \(text\): typed "window seat"$/m);
		// The messages list carries the view of a message that shows a surface; after reading it is answered, and the answer is not in the feed.
		const list = await json(await t.call("/api/messages"));
		const shown = list.messages.find((x: any) => x.surface === f.id);
		assert.equal(shown.surface_view.state, "answered");
		assert.equal(shown.surface_view.rev, 2);
		assert.deepEqual(shown.surface_view.actions[0].values, { f1: ["2"], f2: "2", f3: "2026-12-24", f4: "window seat" });
		const feed = await json(await t.call("/api/feed"));
		assert.ok(!feed.messages.some((x: any) => x.kind === "ui-action"), "the feed does not list answers");
		const one = await json(await t.call(`/api/surfaces/${f.id}?persona=chief`));
		assert.equal(one.state, "answered");
		assert.equal((await t.call(`/api/surfaces/${f.id}?persona=ops`)).status, 404);
		assert.equal((await t.call(`/api/surfaces/${f.id}`)).status, 400);
		assert.equal((await t.call("/api/surfaces/not-one?persona=chief")).status, 400);
	} finally {
		await t.close();
	}
});

test("a stale revision is 409 stale with the latest view and writes nothing", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, choice);
		for (const rev of [0, 2, "1", undefined]) {
			const r = await t.post(f, { persona: "chief", rev, component: "o1" });
			assert.equal(r.status, 409, String(rev));
			const b = await json(r);
			assert.equal(b.error, "stale");
			assert.equal(b.surface.rev, 1);
		}
		assert.equal(actionFiles(t.house).length, 0);
		assert.equal(readSurface(t.house, "chief", f.id)!.state, "open");
	} finally {
		await t.close();
	}
});

test("a double submit: the second is 409 answered, with one message and one answer", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, choice);
		const body = { persona: "chief", rev: 1, component: "o1" };
		const [a, b] = await Promise.all([t.post(f, body), t.post(f, body)]);
		assert.deepEqual([a.status, b.status].sort(), [200, 409]);
		const loser = await json(a.status === 409 ? a : b);
		assert.equal(loser.error, "answered");
		assert.equal((await t.post(f, { ...body, component: "o3" })).status, 409, "another button, same answer");
		assert.equal(actionFiles(t.house).length, 1);
		assert.equal(readSurface(t.house, "chief", f.id)!.actions[0].pressed, "Tuesday");
		assert.equal(t.logs.filter((l) => l.includes("EVENT surface-answered")).length, 1);
	} finally {
		await t.close();
	}
});

test("a crash between the message and the surface update: the next press finishes the surface from the message, never from the new values, and answers 409", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, form);
		// What the first attempt wrote before it died: the message, and the surface still open.
		const ui = { surface: f.id, rev: 1, kind: "form", title: f.title, message: f.message, component: "submit", pressed: "Book it", fields: [{ id: "f1", label: "Where", type: "choice", value: ["1"], options: [{ value: "1", label: "Le Bistro" }, { value: "2", label: "Chez Paul" }] }, { id: "f2", label: "Party size", type: "number", value: "2" }, { id: "f3", label: "Day", type: "date", value: "" }, { id: "f4", label: "Notes", type: "text", value: "" }], hidden: {} };
		t.house.write({ id: actionId(f.id), from: "bots", to: "chief", thread: f.thread, hop: 0, created: "2026-11-21T18:02:11.000Z", kind: "ui-action", ui } as never, "On your form.");
		const r = await t.post(f, { persona: "chief", rev: 1, component: "submit", values: { f1: ["2"], f2: "9", f4: "different" } });
		assert.equal(r.status, 409);
		const b = await json(r);
		assert.equal(b.error, "answered");
		assert.equal(b.surface.state, "answered");
		const stored = readSurface(t.house, "chief", f.id)!;
		assert.deepEqual(stored.actions[0].values, { f1: ["1"], f2: "2", f3: "", f4: "" }, "the first attempt's values");
		assert.equal(actionFiles(t.house).length, 1, "no second message");
	} finally {
		await t.close();
	}
});

test("a surface of another persona, a body that names the wrong one, a message that is not the file's, and a missing file are all 404", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, choice);
		const ok = { rev: 1, component: "o1" };
		assert.equal((await t.post(f, { ...ok, persona: "ops" })).status, 404, "the body names another persona");
		assert.equal((await t.post(f, { ...ok, persona: "nobody" })).status, 404);
		assert.equal((await t.post(f, { ...ok, persona: "../chief" })).status, 400);
		assert.equal((await t.post(f, { ...ok })).status, 400, "no persona");
		// The file moved into another persona's folder: its persona is not the folder's.
		fs.mkdirSync(path.dirname(surfacePath(t.house, "ops", f.id)), { recursive: true });
		fs.copyFileSync(surfacePath(t.house, "chief", f.id), surfacePath(t.house, "ops", f.id));
		assert.equal((await t.post(f, { ...ok, persona: "ops" })).status, 404);
		// The message that shows it was written by another persona, or names another surface, or is gone.
		const other = seed(t.house, choice, { from: "ops" });
		assert.equal((await t.post(other, { ...ok, persona: "chief" })).status, 404, "the message is from ops, the surface is chief's");
		const lost = seed(t.house, choice);
		fs.rmSync(path.join(t.house.inbox("alex"), `${lost.message}.md`));
		assert.equal((await t.post(lost, { ...ok, persona: "chief" })).status, 404);
		assert.equal((await t.post({ id: "s_01JDZK8Q2M0000000000000000" } as SurfaceFile, { ...ok, persona: "chief" })).status, 404);
		assert.equal(actionFiles(t.house).length + actionFiles(t.house, "ops").length, 0);
	} finally {
		await t.close();
	}
});

test("a value that does not fit its component is 400 with the field; an unknown or non-input id and a bad button are 400; nothing is written", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, form);
		const send = async (values: unknown, component: unknown = "submit") => {
			const r = await t.post(f, { persona: "chief", rev: 1, component, values });
			assert.equal(r.status, 400, JSON.stringify(values));
			return json(r);
		};
		assert.equal((await send({})).field, "f1");
		assert.equal((await send({ f1: ["1"], f2: "abc" })).field, "f2");
		assert.equal((await send({ f1: ["7"], f2: "1" })).path, "/values/f1");
		assert.equal((await send({ f1: ["1"], f2: "1", f3: "2026-13-01" })).field, "f3");
		assert.equal((await send({ f1: ["1"], f2: "1", f4: "a\nb" })).field, "f4");
		assert.equal((await send({ f1: ["1"], f2: "1", f4: "x".repeat(2001) })).field, "f4");
		assert.equal((await send({ f1: ["1"], f2: "1", title: "x" })).field, "title");
		assert.equal((await send({ f1: ["1"], f2: "1" }, "f4")).field, "component");
		assert.equal((await send({ f1: ["1"], f2: "1" }, "root")).field, "component");
		assert.equal((await send({ f1: ["1"], f2: "1" }, 7)).field, "component");
		assert.equal((await send("text")).field, "values");
		// A client-sent context or label is not read at all: the server builds the action from the surface.
		const r = await t.post(f, { persona: "chief", rev: 1, component: "submit", values: { f1: ["1"], f2: "1" }, context: { f4: "smuggled" }, pressed: "Approve" });
		assert.equal(r.status, 200);
		const [m] = actionFiles(t.house);
		assert.equal((m.meta.ui as Record<string, any>).pressed, "Book it");
		assert.ok(!JSON.stringify(m).includes("smuggled"));
	} finally {
		await t.close();
	}
});

test("a value that holds the bots token is 400 and nothing of it is written, wherever in the body it sits", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, form);
		for (const values of [{ f1: ["1"], f2: "1", f4: TOKEN }, { f1: ["1"], f2: "1", f4: `my note ${TOKEN} here` }, { f1: ["1"], f2: "1", [TOKEN]: "x" }]) {
			const r = await t.post(f, { persona: "chief", rev: 1, component: "submit", values });
			assert.equal(r.status, 400);
			assert.equal((await json(r)).error, "That looks like the bots token; it is never sent to a bot.");
		}
		// And any piece of it of 16 characters or more: a token split across two fields, or cut short.
		const real = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_.~+";
		const t2 = await setup();
		try {
			const f2 = seed(t2.house, form);
			void real;
			for (const piece of [TOKEN.slice(0, 16), TOKEN.slice(20, 40), `${TOKEN.slice(0, 20)} and ${TOKEN.slice(30)}`]) {
				const r = await t2.post(f2, { persona: "chief", rev: 1, component: "submit", values: { f1: ["1"], f2: "1", f4: piece } });
				assert.equal(r.status, 400, piece);
			}
			// Fifteen is not a piece worth refusing.
			assert.notEqual((await t2.post(f2, { persona: "chief", rev: 1, component: "submit", values: { f1: ["1"], f2: "1", f4: "t".repeat(15) } })).status, 400);
		} finally {
			await t2.close();
		}
		assert.equal(actionFiles(t.house).length, 0);
		assert.equal(readSurface(t.house, "chief", f.id)!.state, "open");
		assert.deepEqual(scanForSecrets([t.house.root], [TOKEN]), [], "no file of the house holds the token");
	} finally {
		await t.close();
	}
});

test("a value that matches a saved connection secret is replaced before it is written, and its label says so", async () => {
	const secrets = memoryStore({ "github.secret": SECRET });
	const def = { type: "api", description: "GitHub", base_url: "http://127.0.0.1:9/api", auth: { kind: "bearer" }, operations: { get: { method: "GET", path: "/x", read: true } } };
	const t = await setup({ connections: { config: connectionsOf({ github: def }), secrets } });
	try {
		await t.rt.broker.prepare("github");
		const f = seed(t.house, form);
		const r = await t.post(f, { persona: "chief", rev: 1, component: "submit", values: { f1: ["1"], f2: "1", f4: `use ${SECRET} for it` } });
		assert.equal(r.status, 200);
		const [m] = actionFiles(t.house);
		const ui = m.meta.ui as Record<string, any>;
		assert.equal(ui.fields.find((f: any) => f.id === "f4").value, "use [secret github] for it");
		assert.deepEqual(ui.masked, ["f4"]);
		assert.match(m.body, /looked like a saved secret/);
		assert.ok(!JSON.stringify(m).includes(SECRET));
		assert.ok(!fs.readFileSync(surfacePath(t.house, "chief", f.id), "utf8").includes(SECRET));
	} finally {
		await t.close();
	}
});

test("an expired surface is 410, a deleted persona's is 410 gone, one the owner wrote after is 409 closed, a newer one in the thread closes the older", async () => {
	const t = await setup();
	try {
		const old = seed(t.house, choice, { now: Date.now() - EXPIRE_MS - 5000 });
		const r1 = await t.post(old, { persona: "chief", rev: 1, component: "o1" });
		assert.equal(r1.status, 410);
		assert.equal((await json(r1)).error, "expired");
		const c = seed(t.house, choice);
		const reply = ulid(Date.now() + 1000);
		t.house.write({ id: reply, from: "alex", to: "chief", thread: c.thread, hop: 0, created: new Date(Date.now() + 1000).toISOString(), kind: "message" }, "never mind");
		const r2 = await t.post(c, { persona: "chief", rev: 1, component: "o1" });
		assert.equal(r2.status, 409);
		assert.equal((await json(r2)).error, "closed");
		// A reply typed in a thread of its own (the composer's) closes it as well.
		const typed = seed(t.house, choice, { to: "ops" });
		t.house.write({ id: ulid(Date.now() + 1500), from: "alex", to: "ops", thread: "a-thread-of-its-own", hop: 0, created: new Date(Date.now() + 1500).toISOString(), kind: "message" }, "yes, archive them");
		assert.equal((await json(await t.post(typed, { persona: "ops", rev: 1, component: "o1" }))).error, "closed");
		const a = seed(t.house, choice, { to: "ops" });
		const b = seed(t.house, choice, { to: "ops", thread: a.thread, now: Date.now() + 2000 });
		assert.equal((await t.post(a, { persona: "ops", rev: 1, component: "o1" })).status, 409, "the older is closed by the newer");
		assert.equal((await t.post(b, { persona: "ops", rev: 1, component: "o1" })).status, 200);
		const gone = seed(t.house, choice, { to: "ops" });
		fs.rmSync(path.join(t.house.personaDir("ops"), "persona.md"));
		await t.rt.close();
		const r3 = await t.post(gone, { persona: "ops", rev: 1, component: "o1" });
		assert.equal(r3.status, 410);
		assert.equal((await json(r3)).error, "gone");
	} finally {
		await t.web.close();
	}
});

test("the route's guards: JSON only, a body of at most 64 KB, a JSON object, the token, and the persona's own surface list", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, choice);
		const url = `/api/surfaces/${f.id}/action`;
		assert.equal((await t.call(url, { method: "POST", body: "x", type: "text/plain" })).status, 415);
		assert.equal((await t.call(url, { method: "POST", body: "x", type: null })).status, 415);
		assert.equal((await t.call(url, { method: "POST", body: "{nope" })).status, 400);
		assert.equal((await t.call(url, { method: "POST", body: "[1]" })).status, 400);
		assert.equal((await t.call(url, { method: "POST", body: JSON.stringify({ persona: "chief", rev: 1, component: "o1", values: { pad: "x".repeat(70_000) } }) })).status, 413);
		assert.equal((await t.call(url, { method: "POST", body: JSON.stringify({ persona: "chief", rev: 1, component: "o1" }), token: null })).status, 401);
		assert.equal((await t.call("/api/surfaces/not-an-id/action", { method: "POST", body: "{}" })).status, 400);
		assert.equal((await t.call(url, { method: "GET" })).status, 404, "the action is a POST only");
		const open = await json(await t.call("/api/surfaces"));
		assert.deepEqual(open.surfaces.map((s: any) => [s.id, s.persona, s.title]), [[f.id, "chief", "Which day?"]]);
		assert.deepEqual([open.surfaces[0].message, open.surfaces[0].origin], [f.message, f.origin], "the row links to its message and says what it was made after");
		assert.equal((await t.call("/api/surfaces", { token: null })).status, 401);
		assert.equal(actionFiles(t.house).length, 0);
	} finally {
		await t.close();
	}
});

test("the messages fold carries a view only when the file is the message's: the same persona, the same message, and a valid surface", async () => {
	const t = await setup();
	try {
		const good = seed(t.house, choice);
		const liar = seed(t.house, choice, { from: "ops", to: "chief" });
		const list = await json(await t.call("/api/messages"));
		const by = (sid: string) => list.messages.find((x: any) => x.surface === sid);
		assert.equal(by(good.id).surface_view.state, "open");
		assert.equal(by(liar.id).surface_view, undefined, "the message is from ops, the file is chief's");
		assert.equal(by(liar.id).body.startsWith("Which day?"), true, "the body stays as the fallback");
		// A file that no longer validates shows as its fallback.
		const raw = JSON.parse(fs.readFileSync(surfacePath(t.house, "chief", good.id), "utf8"));
		raw.a2ui.createSurface.components.push({ id: "m", component: "Modal" });
		fs.writeFileSync(surfacePath(t.house, "chief", good.id), JSON.stringify(raw));
		assert.equal(by(good.id) && (await json(await t.call("/api/messages"))).messages.find((x: any) => x.surface === good.id).surface_view, undefined);
		assert.equal((await t.call(`/api/surfaces/${good.id}?persona=chief`)).status, 404);
		assert.equal((await t.post(good, { persona: "chief", rev: 1, component: "o1" })).status, 404);
	} finally {
		await t.close();
	}
});

test("an answer is not read as his words anywhere: the woken run is untrusted whatever he typed, and the surface answers a persona that is paused", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, choice);
		assert.equal((await t.post(f, { persona: "chief", rev: 1, component: "o1" })).status, 200);
		await until(() => t.seen.length > 0, 10_000, "the run");
		await until(() => t.rt.active.size === 0, 10_000, "the slot");
		const text = JSON.stringify(t.seen[0].messages.findLast((x) => x.role === "user"));
		assert.match(text, /### From bots \(ui-action\)/);
		assert.ok(!/### From alex/.test(text));
		const m = parse(fs.readFileSync(path.join(t.house.inbox("chief"), "done", `${actionId(f.id)}.md`), "utf8"), "x", "alex");
		assert.equal(m.meta.from, "bots");
	} finally {
		await t.close();
	}
});

test("at start, a surface answered or expired more than 90 days ago is removed and logged, and a younger one stays", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const day = 24 * 3600_000;
	const old = seed(house, choice, { now: Date.now() - 100 * day });
	const young = seed(house, choice, { now: Date.now() - 10 * day });
	const fresh = seed(house, choice);
	const { rt, logs } = await openRuntime(house, []);
	rt.start();
	await until(() => logs.some((l) => l.includes("EVENT removed 1 old surfaces")), 10_000, "the prune");
	await rt.close();
	assert.ok(logs.some((l) => l.startsWith(`SWEEP surface removed chief/${old.id} (expired `)));
	assert.equal(readSurface(house, "chief", old.id), undefined);
	assert.ok(readSurface(house, "chief", young.id), "expired 3 days ago: kept until 90");
	assert.ok(readSurface(house, "chief", fresh.id));
});

test("at start, an open surface whose answer message was written before a crash is finished from that message, and one with none stays open", async () => {
	const house = makeHouse({ chief: persona("Chief."), ops: persona("Ops.") });
	const f = seed(house, form);
	const other = seed(house, choice, { to: "ops" });
	const r = checkValues(f, "submit", { f1: ["2"], f2: "2", f4: "window seat" });
	assert.ok(!("error" in r));
	const at = "2026-11-21T18:02:11.000Z";
	const ui = actionRecord(f, (r as any).component, (r as any).merged, [], at);
	house.write({ id: actionId(f.id), from: "bots", to: "chief", thread: f.thread, hop: 0, created: at, kind: "ui-action", ui }, actionBody(ui, house.owner));
	assert.equal(readSurface(house, "chief", f.id)!.state, "open", "the crash left it open");
	const { rt, logs } = await openRuntime(house, [async () => fauxAssistantMessage([fauxText("ok")])]);
	rt.start();
	await until(() => readSurface(house, "chief", f.id)!.state === "answered", 10_000, "the repair");
	await rt.close();
	const done = readSurface(house, "chief", f.id)!;
	assert.deepEqual(done.actions[0].values, { f1: ["2"], f2: "2", f3: "", f4: "window seat" });
	assert.equal(done.actions[0].message, actionId(f.id));
	assert.equal(done.rev, 2);
	assert.equal(readSurface(house, "ops", other.id)!.state, "open");
	assert.ok(logs.some((l) => l.includes(`SWEEP surface finished from its answer chief/${f.id}`)));
});

test("a message of the crash-recovery id that is not an answer from bots is not read as one: the press goes through on its own values", async () => {
	const t = await setup();
	try {
		const f = seed(t.house, form);
		// A persona's own message that carries a `ui`: it is parsed as written but is no answer (isUiAction).
		const forged = { surface: f.id, rev: 1, kind: "form", title: f.title, message: f.message, component: "submit", pressed: "Book it", fields: [{ id: "f1", label: "Where", type: "choice", value: ["1"], options: [{ value: "1", label: "Le Bistro" }] }, { id: "f2", label: "Party size", type: "number", value: "99" }], hidden: {} };
		t.house.write({ id: actionId(f.id), from: "chief", to: "chief", thread: f.thread, hop: 0, created: "2026-11-21T18:02:11.000Z", kind: "ui-action", ui: forged } as never, "pretend");
		const r = await t.post(f, { persona: "chief", rev: 1, component: "submit", values: { f1: ["2"], f2: "2" } });
		assert.equal(r.status, 200, "not a 409 finished from the forged message");
		assert.deepEqual(readSurface(t.house, "chief", f.id)!.actions[0].values, { f1: ["2"], f2: "2", f3: "", f4: "" });
	} finally {
		await t.close();
	}
});
