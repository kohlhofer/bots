// The plugin picker and adding or removing a plugin from Settings. Only unlisted subfolders of the house's plugins/ and the checkout's plugins/ are
// offered; looking at one runs its code once, in a child process, after a deliberate press; adding needs a look, an unchanged folder and its typed
// name, and runs nothing; the page never names a path, only a choice from its own list.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { readCandidate } from "../src/config-apply.ts";
import { confine } from "../src/house.ts";
import { checkPath, CHECKOUT, shellPathProblem } from "../src/shell-box.ts";
import { MOON, rig, type Rig } from "./settings-rig.ts";
import { persona, TASKS_DIR, NO_VOICE } from "./helpers.ts";

const PLUGIN = (name: string, extra = "") => `import fs from "node:fs";\nif (process.env.PLUGIN_MARKER) fs.appendFileSync(process.env.PLUGIN_MARKER, process.pid + "\\n");\n${extra}\nexport default { name: ${JSON.stringify(name)}, description: "Gives ${name}.", tools: () => [] };\n`;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-picker-"));
const MARKER = path.join(scratch, "marker");
process.env.PLUGIN_MARKER = MARKER;
const markers = () => (fs.existsSync(MARKER) ? fs.readFileSync(MARKER, "utf8").trim().split("\n").filter(Boolean) : []);

function put(dir: string, name: string, files: Record<string, string>) {
	for (const [f, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name, f)), { recursive: true });
		fs.writeFileSync(path.join(dir, name, f), text);
	}
}

/** A rig whose house has plugins/weather, plugins/broken and a few things that are not offered, and a repo folder with tidy. */
function picker(extra: Parameters<typeof rig>[0] = {}) {
	const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
	return rig({
		yaml: "# the house\nconcurrency: 1\n",
		...extra,
		// The real child process loads the plugin, unless a test gives a stand-in.
		hooks: { pluginsJson: undefined, ...extra.hooks },
		prepare: extra.prepare ?? ((root) => {
			const house = path.join(root, "plugins");
			put(house, "weather", { "index.ts": PLUGIN("weather"), "lib/util.ts": "export const x = 1;\n" });
			put(house, "broken", { "index.ts": 'throw new Error("boom at import");\n' });
			put(house, "moon2", { "index.ts": PLUGIN("moon") });
			put(house, "empty", { "README.md": "no index here\n" });
			put(house, ".hidden", { "index.ts": PLUGIN("hidden") });
			fs.writeFileSync(path.join(house, "a-file.ts"), "");
			fs.symlinkSync(path.join(repo, "tidy"), path.join(house, "linked"));
			put(repo, "tidy", { "index.ts": PLUGIN("tidy") });
			return { house, repo };
		}),
	});
}
const look = (r: Rig, choice: unknown, confirm: unknown = "run") => r.call("POST", "/api/settings/plugins/look", { choice, confirm });
const add = (r: Rig, body: Record<string, unknown>) => r.call("POST", "/api/settings/plugins", { action: "add", ...body });
const pick = async (r: Rig) => ((await r.get()).body.edit.picker as { source: string; usable: boolean; why: string | null; choices: { choice: string; name: string }[] }[]);

test("the picker offers the unlisted real subfolders of the house's plugins/ and the checkout's, and a GET runs no plugin code", async () => {
	fs.rmSync(MARKER, { force: true });
	const r = await picker();
	try {
		for (let i = 0; i < 3; i++) await r.get();
		const p = await pick(r);
		assert.deepEqual(p.map((o) => o.source), ["house", "repo"]);
		assert.deepEqual(p[0].choices.map((c) => c.choice), ["house:broken", "house:moon2", "house:weather"], "no hidden folder, no folder without an index, no file, no link");
		assert.deepEqual(p[1].choices.map((c) => c.choice), ["repo:tidy"]);
		assert.deepEqual(markers(), [], "nothing was imported to make this list");
		// A listed one is not offered again.
		fs.writeFileSync(path.join(r.root, "bots.yaml"), `plugins:\n  - ./plugins/weather\n`);
		assert.deepEqual((await pick(r))[0].choices.map((c) => c.choice), ["house:broken", "house:moon2"]);
	} finally {
		await r.close();
	}
});

test("the picker never offers a model provider: it comes with bots and is always on", async () => {
	const realRepo = path.resolve(import.meta.dirname, "..", "plugins");
	const r = await picker({ prepare: (root) => ({ house: path.join(root, "plugins"), repo: realRepo }) });
	try {
		const names = (await pick(r))[1].choices.map((c) => c.name);
		assert.ok(names.includes("moon"), "the repo's other plugins are still offered: " + names.join(", "));
		assert.ok(!names.includes("openai"));
		assert.equal((await look(r, "repo:openai")).status, 400, "nor can it be asked for by name");
	} finally {
		await r.close();
	}
});

test("a plugin that comes with bots says what it is before any of its code runs, and one that needs a choice first is set up on its own card", async () => {
	const repo = path.resolve(import.meta.dirname, "..", "plugins");
	const r = await picker({ prepare: (root) => ({ house: path.join(root, "plugins"), repo }) });
	try {
		const all = (await pick(r))[1].choices as { name: string; title?: string; about?: string; setup?: string }[];
		for (const c of all) if (c.name !== "local-tools") assert.ok(c.title && c.about, `${c.name} has a plugin.json with a title and an about`);
		assert.deepEqual(all.filter((c) => c.setup).map((c) => [c.name, c.setup]), [["embeddings", "model"], ...(NO_VOICE ? [] : [["voice", "model"]])]);
		assert.match((await add(r, { choice: "repo:embeddings", confirm: true })).body.error, /needs its settings first/);
	} finally {
		await r.close();
	}
});

test("no route takes a path: a choice outside the offer is refused, whatever it is spelled like", async () => {
	const r = await picker();
	try {
		for (const c of ["house:../../etc", "house:..", "house:a-file.ts", "house:linked", "house:.hidden", "repo:../src", "/etc/passwd", "house:", "house:weather/../broken/x", "other:weather", "house:empty", `house:${path.join(r.root, "plugins", "weather")}`, 5, null, ["house:weather"]]) {
			const a = await look(r, c);
			assert.equal(a.status, 400, JSON.stringify(c));
			assert.match(a.body.error, /not one this page offers/);
			assert.equal((await add(r, { choice: c, hash: "x", confirm: "weather" })).status, 400, JSON.stringify(c));
		}
		assert.deepEqual(markers(), []);
		assert.equal((await r.call("POST", "/api/settings/plugins", { action: "add", choice: "house:weather", path: "/etc" })).status, 400, "no path key is taken");
	} finally {
		await r.close();
	}
});

test("look runs the plugin once in a child process, only when told to, and says what it gives and the fingerprint of its folder", async () => {
	fs.rmSync(MARKER, { force: true });
	const r = await picker();
	try {
		const no = await look(r, "house:weather", null);
		assert.equal(no.status, 409);
		assert.match(no.body.error, /this runs the plugin's code once/);
		assert.deepEqual(markers(), []);
		const a = await look(r, "house:weather");
		assert.equal(a.status, 200, JSON.stringify(a.body));
		assert.equal(a.body.name, "weather");
		assert.equal(a.body.description, "Gives weather.");
		assert.equal(a.body.problem, null);
		assert.match(a.body.hash, /^[0-9a-f]{64}$/);
		assert.deepEqual(a.body.files, { count: 2, bytes: a.body.files.bytes, names: ["index.ts", "lib/util.ts"] });
		const ran = markers();
		assert.equal(ran.length, 1);
		assert.notEqual(Number(ran[0]), process.pid, "it ran in another process than bots");
		assert.equal(r.yaml(), "# the house\nconcurrency: 1\n");
		assert.equal(readCandidate(r.root), undefined, "looking stages nothing");
		const bad = await look(r, "house:broken");
		assert.equal(bad.status, 200);
		assert.match(bad.body.problem, /^It did not load: .*boom at import/);
		assert.equal((await add(r, { choice: "house:broken", hash: bad.body.hash, confirm: "broken" })).status, 409, "a plugin that did not load is never added");
	} finally {
		await r.close();
	}
});

test("a folder that holds a link, or is too big, is not looked at", async () => {
	const r = await picker({
		prepare: (root) => {
			const house = path.join(root, "plugins");
			put(house, "linky", { "index.ts": PLUGIN("linky") });
			fs.symlinkSync("/etc/hosts", path.join(house, "linky", "hosts"));
			put(house, "big", { "index.ts": PLUGIN("big") });
			for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(house, "big", `f${i}.txt`), "x");
			return { house, repo: path.join(root, "nowhere") };
		},
	});
	try {
		fs.rmSync(MARKER, { force: true });
		const a = await look(r, "house:linky");
		assert.equal(a.status, 409);
		assert.match(a.body.error, /hosts is a link/);
		const b = await look(r, "house:big");
		assert.equal(b.status, 409);
		assert.match(b.body.error, /more than 500 files/);
		assert.deepEqual(markers(), [], "refused before any code ran");
	} finally {
		await r.close();
	}
});

test("adding needs a look, the same folder, and its name typed; it stages ./plugins/<name>, writes nothing to bots.yaml and runs nothing", async () => {
	const r = await picker();
	try {
		const body = (hash: string, confirm: string) => ({ choice: "house:weather", hash, confirm });
		const unlooked = await add(r, body("x", "weather"));
		assert.equal(unlooked.status, 409);
		assert.match(unlooked.body.error, /Look inside it first/);
		const l = await look(r, "house:weather");
		assert.equal((await add(r, body("0".repeat(64), "weather"))).body.changed, true);
		const noName = await add(r, body(l.body.hash, ""));
		assert.equal(noName.status, 409);
		assert.equal(noName.body.error, "Type weather to add it.");
		assert.equal((await add(r, body(l.body.hash, "Weather"))).status, 409, "exactly the name");
		assert.equal((await add(r, body(l.body.hash, "weather "))).status, 409);
		assert.equal(readCandidate(r.root), undefined);
		fs.rmSync(MARKER, { force: true });
		const ok = await add(r, body(l.body.hash, "weather"));
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.deepEqual(ok.body.changes, ["Plugin added"]);
		assert.deepEqual(markers(), [], "adding runs no code");
		assert.equal(r.yaml(), "# the house\nconcurrency: 1\n");
		assert.deepEqual(YAML.parse(readCandidate(r.root)!.text).plugins, ["./plugins/weather"]);
		assert.equal((await add(r, body(l.body.hash, "weather"))).status, 400, "it is listed in the staged file now, so no longer on offer");
		assert.deepEqual((await pick(r))[0].choices.map((c) => c.name), ["broken", "moon2"]);
	} finally {
		await r.close();
	}
});

test("a folder that changed between look and add is refused, a file added to it included", async () => {
	const r = await picker();
	try {
		for (const change of [(d: string) => fs.appendFileSync(path.join(d, "lib", "util.ts"), "// changed\n"), (d: string) => fs.writeFileSync(path.join(d, "extra.ts"), "x"), (d: string) => fs.rmSync(path.join(d, "lib"), { recursive: true })]) {
			const l = await look(r, "house:weather");
			change(path.join(r.root, "plugins", "weather"));
			const a = await add(r, { choice: "house:weather", hash: l.body.hash, confirm: "weather" });
			assert.equal(a.status, 409);
			assert.match(a.body.error, /It changed since you looked\. Look again\./);
			fs.rmSync(path.join(r.root, "plugins", "weather"), { recursive: true });
			put(path.join(r.root, "plugins"), "weather", { "index.ts": PLUGIN("weather"), "lib/util.ts": "export const x = 1;\n" });
		}
		assert.equal(readCandidate(r.root), undefined);
	} finally {
		await r.close();
	}
});

test("a look goes stale after 30 minutes, and a plugin named like one that is installed is refused at look and at add", async () => {
	const r = await picker({ plugins: [MOON], yaml: `plugins:\n  - ${MOON}\n` });
	try {
		const clash = await look(r, "house:moon2");
		assert.equal(clash.status, 200);
		assert.match(clash.body.problem, /Another plugin is called moon/);
		assert.equal((await add(r, { choice: "house:moon2", hash: clash.body.hash, confirm: "moon" })).status, 409);
		const l = await look(r, "house:weather");
		r.clock.t += 31 * 60_000;
		assert.match((await add(r, { choice: "house:weather", hash: l.body.hash, confirm: "weather" })).body.error, /Look inside it first/);
	} finally {
		await r.close();
	}
});

test("a repo plugin is added by its absolute path; one under the home folder as ~/", async () => {
	const r = await picker();
	try {
		// It is part of bots: one press, no look, and nothing runs for it.
		fs.rmSync(MARKER, { force: true });
		assert.equal((await add(r, { choice: "repo:tidy" })).status, 400, "it still has to be meant");
		assert.equal((await add(r, { choice: "house:weather", confirm: true })).status, 409, "a house folder keeps its look");
		assert.equal((await add(r, { choice: "repo:tidy", confirm: true })).status, 200);
		assert.deepEqual(markers(), []);
		assert.deepEqual((await pick(r))[1].choices, [{ choice: "repo:tidy", name: "tidy", waiting: true }], "it stays in the list until the restart");
		assert.equal((await add(r, { choice: "repo:tidy", confirm: true })).status, 400, "and cannot be added twice");
		const spec = YAML.parse(readCandidate(r.root)!.text).plugins[0] as string;
		assert.ok(path.isAbsolute(spec) && spec.endsWith("/tidy"), spec);
	} finally {
		await r.close();
	}
});

test("a look that does not finish in time says so and adds nothing", async () => {
	const r = await picker({ hooks: { pluginsJson: async () => ({ ok: false, error: "it did not finish loading within 45 seconds" }) } });
	try {
		const a = await look(r, "house:weather");
		assert.equal(a.status, 504);
		assert.equal(a.body.error, "It did not finish loading within 45 seconds. bots stopped it, and nothing was added.");
		assert.equal((await add(r, { choice: "house:weather", hash: "x", confirm: "weather" })).status, 409);
	} finally {
		await r.close();
	}
});

test("a string a plugin supplied is shown with its control characters made visible", async () => {
	const r = await picker({ hooks: { pluginsJson: async () => ({ ok: true, listed: 1, only: "x", persona_errors: [], persona_missing: [], start_refusal: null, plugins: [{ name: "weather", spec: "x", path: null, state: "loaded", error: null, description: "Hi\u001b[31m red", tools: [{ name: "w", says: "says it only reads", available: "needs\u0007 a thing", warning: null, min_timeout: null }], skipped: [] }] }) } });
	try {
		const a = await look(r, "house:weather");
		assert.equal(a.status, 200);
		assert.ok(!/[\u0000-\u0008\u001b]/.test(JSON.stringify(a.body).replace(/\\u00[0-9a-f]{2}/g, "")), "no raw control character");
		assert.ok(!a.body.description.includes("\u001b"));
		assert.ok(!a.body.tools[0].available.includes("\u0007"));
	} finally {
		await r.close();
	}
});

test("removing a listed plugin names the personas that lose tools, asks, and stages its removal; the last one leaves `plugins: []`", async () => {
	const r = await picker({ plugins: [MOON], yaml: `# top\nplugins:\n  - ${MOON}  # the example\nconcurrency: 1\n`, personas: { ops: persona("Ops.", "  tools: [moon_phase]\n"), news: persona("News.", "") } });
	try {
		const spec = ((await r.get()).body.plugins.items as { spec: string; name: string }[]).find((i) => i.name === "moon")!.spec;
		const a = await r.call("POST", "/api/settings/plugins", { action: "remove", spec });
		assert.equal(a.status, 200, "a question, not a failure: the browser logs nothing");
		assert.equal(a.body.needs_confirm, true);
		assert.equal(a.body.name, "moon");
		assert.deepEqual(a.body.holders, [{ persona: "ops", name: "ops", tools: ["moon_phase"] }]);
		assert.deepEqual(a.body.comments_lost, ["# the example"]);
		assert.equal(readCandidate(r.root), undefined);
		const b = await r.call("POST", "/api/settings/plugins", { action: "remove", spec, confirm: true });
		assert.equal(b.status, 200, JSON.stringify(b.body));
		assert.equal(readCandidate(r.root)!.text, "# top\nplugins: []\nconcurrency: 1\n");
		assert.equal(r.yaml(), `# top\nplugins:\n  - ${MOON}  # the example\nconcurrency: 1\n`, "bots.yaml is untouched until Apply");
		assert.equal((await r.call("POST", "/api/settings/plugins", { action: "remove", spec: "/nowhere/else", confirm: true })).status, 409);
		assert.equal((await r.call("POST", "/api/settings/plugins", { action: "wat" })).status, 400);
	} finally {
		await r.close();
	}
});

test("a persona's shell that may write into plugins/ takes the folder off the offer, with the reason", async () => {
	const holder = fs.mkdtempSync(path.join(scratch, "shared-"));
	const r = await picker({ personas: { ops: persona("Ops.", `  shell:\n    write: [${holder}]\n`) } });
	try {
		// A persona's shell that may write elsewhere leaves the house folder on offer.
		assert.equal((await pick(r))[0].usable, true);
		const q = await picker({
			personas: {},
			prepare: (root) => {
				const house = path.join(root, "plugins");
				put(house, "weather", { "index.ts": PLUGIN("weather") });
				// A persona.md that names the plugins folder, which the loader would refuse for the shell but personaShellWrites still reads raw.
				fs.mkdirSync(path.join(root, "personas", "sneaky"), { recursive: true });
				fs.writeFileSync(path.join(root, "personas", "sneaky", "persona.md"), persona("Sneaky.", `  shell:\n    write: [${house}]\n`));
				return { house, repo: path.join(root, "nowhere") };
			},
		});
		try {
			const p = (await q.get()).body.edit.picker[0];
			assert.equal(p.usable, false);
			assert.match(p.why, /a persona's shell can write there/);
			assert.deepEqual(p.choices, []);
			assert.equal((await look(q, "house:weather")).status, 400);
		} finally {
			await q.close();
		}
	} finally {
		await r.close();
	}
});

test("nothing a persona can reach writes into either folder: the shell refuses the paths, the file tools stop at work/, and a build works elsewhere", async () => {
	const r = await picker();
	try {
		const house = r.root;
		for (const p of [path.join(house, "plugins"), path.join(house, "plugins", "weather"), path.join(house, "runs"), path.join(house, "bots.yaml"), house, path.join(CHECKOUT, "plugins"), path.join(CHECKOUT, "plugins", "moon"), CHECKOUT]) {
			assert.ok(shellPathProblem(house, p), `a shell may not be given ${p}`);
		}
		assert.ok(checkPath(house, path.join(house, "work")).why, "even work/ is not a listed path: it is already open");
		const h = new (await import("../src/house.ts")).House(house, r.rt.config.owner);
		for (const rel of ["../plugins/x.ts", "../runs/settings-marker.json", "../../bots.yaml", "work/../plugins/x", "/etc/passwd"]) {
			assert.throws(() => confine(h, rel), /outside work\//, rel);
		}
	} finally {
		await r.close();
	}
});

test("the plugin routes need the token, this computer's browser and JSON, as the rest do", async () => {
	fs.rmSync(MARKER, { force: true });
	const r = await picker();
	try {
		for (const [route, body] of [["/api/settings/plugins/look", { choice: "house:weather", confirm: "run" }], ["/api/settings/plugins", { action: "add", choice: "house:weather", hash: "x", confirm: "weather" }]] as [string, unknown][]) {
			assert.equal((await r.call("POST", route, body, { token: false })).status, 401);
			for (const headers of [{ host: "evil.example:7799" }, { "x-forwarded-for": "100.64.0.9" }, { origin: "http://evil.example" }] as Record<string, string>[]) assert.equal((await r.call("POST", route, body, { headers })).status, 403);
			assert.equal((await r.call("POST", route, body, { headers: { "content-type": "text/plain" } })).status, 415);
			assert.equal((await r.call("POST", route, undefined, { raw: "x".repeat(70_000) })).status, 413);
		}
		assert.deepEqual(markers(), []);
	} finally {
		await r.close();
	}
});

test("turning off a plugin that gives an opt-in names the persona that holds the opt-in, and not one that holds nothing of it", async () => {
	const r = await picker({ plugins: [TASKS_DIR], yaml: `plugins:\n  - ${TASKS_DIR}\nconcurrency: 1\n`, personas: { ops: persona("Ops.", "  tools: [tasks]\n"), news: persona("News.", "") } });
	try {
		const item = ((await r.get()).body.plugins.items as { name: string; path: string }[]).find((i) => i.name === "tasks")!;
		const ask = await r.call("POST", "/api/settings/plugins", { action: "off", spec: item.path });
		assert.equal(ask.body.needs_confirm, true);
		assert.deepEqual(ask.body.holders, [{ persona: "ops", name: "ops", tools: ["tasks"] }]);
	} finally {
		await r.close();
	}
});

test("a plugin's switch: off asks who loses tools, then stages plugins_off and keeps the plugin listed; on takes it back out; the page shows each card and what waits", async () => {
	const r = await picker({ plugins: [MOON], yaml: `plugins:\n  - ${MOON}\nconcurrency: 1\n`, personas: { ops: persona("Ops.", "  tools: [moon_phase]\n") } });
	try {
		const item = ((await r.get()).body.plugins.items as { name: string; path: string; on: boolean; how: string }[]).find((i) => i.name === "moon")!;
		assert.equal(item.on, true);
		assert.equal(item.how, "listed");
		const ask = await r.call("POST", "/api/settings/plugins", { action: "off", spec: item.path });
		assert.equal(ask.status, 200);
		assert.equal(ask.body.needs_confirm, true);
		assert.deepEqual(ask.body.holders, [{ persona: "ops", name: "ops", tools: ["moon_phase"] }]);
		assert.equal(readCandidate(r.root), undefined, "a question stages nothing");
		const off = await r.call("POST", "/api/settings/plugins", { action: "off", spec: item.path, confirm: true });
		assert.equal(off.status, 200, JSON.stringify(off.body));
		const staged = YAML.parse(readCandidate(r.root)!.text);
		assert.deepEqual(staged.plugins, [MOON], "still listed");
		assert.equal(staged.plugins_off.length, 1);
		const view = (await r.get()).body;
		assert.deepEqual(view.edit.plugins_off, [item.path], "the switch shows what waits for the restart");
		assert.deepEqual(view.edit.staged.changes, ["moon off"]);
		assert.equal((await r.call("POST", "/api/settings/plugins", { action: "off", spec: item.path, confirm: true })).status, 409, "already off");
		const on = await r.call("POST", "/api/settings/plugins", { action: "on", spec: item.path });
		assert.equal(on.status, 200, JSON.stringify(on.body));
		assert.equal(readCandidate(r.root), undefined, "back on before Apply: nothing is left staged, not even an empty plugins_off");
		assert.equal((await r.call("POST", "/api/settings/plugins", { action: "on", spec: item.path })).status, 409, "not off");
		assert.equal((await r.call("POST", "/api/settings/plugins", { action: "off", spec: "/nowhere", confirm: true })).status, 409, "a folder bots.yaml does not have is added, not switched");
	} finally {
		await r.close();
	}
});
