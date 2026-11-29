// The shell, main.js, run in node: its render(), its hashchange, keydown and pagehide handlers, the token gate. The page's other modules are the real ones;
// main.js is imported afresh into a fake document, and its handlers are driven the way the browser drives them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uiCss, uiFile } from "./ui-source.ts";
import { event, findAll, fire, loadMain, mod, pageText, persona, pluginMod, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const everything = { weeks: [], personas: [], runs: [], messages: [], approvals: [], tasks: [], sessions: [], feedback: [], skills: [], archived: [], running: [], pending: [], connections: [], invalid: {} };

/** The shell in a fake page, with a token set (so it draws the page, not the gate). */
async function shell(t: Parameters<typeof startPage>[0], token = "t") {
	const started = await startPage(t);
	const root = started.page.mountRoot();
	const main = await loadMain();
	const net = await mod("net");
	const { S } = await mod("state");
	net.setToken(token);
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.status = { running: [], pending: [], model: "ok" };
	const late = await mod("late");
	return { ...started, root, main, net, S, late, draw: (...a: unknown[]) => late.rerender(...a), text: () => pageText(root) };
}

test("a render keeps the sidebar where it was scrolled", async (t) => {
	const s = await shell(t);
	s.page.location.hash = "#/p/ops";
	s.draw();
	const before = s.root.querySelector(".side .pane")!;
	assert.ok(before, "the sidebar is drawn");
	before.scrollTop = 321;
	s.draw();
	const after = s.root.querySelector(".side .pane")!;
	assert.notEqual(after, before, "a render rebuilds the sidebar");
	assert.equal(after.scrollTop, 321, "its position is read before the rebuild and put back after");
});

test("the page keeps focus on the same id after a rebuild, and a focus asked for wins over it", async (t) => {
	const s = await shell(t);
	const setup = await mod("setup");
	s.S.setup = { ops: { session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: null, tools: { hash: "h", always: [], by_admin: [], rows: [
		{ tool: "shell", label: "Shell", line: "l", on: false, can: true, warnings: ["shell runs commands"], notes: [], confirm: true },
		{ tool: "oc", label: "Web", line: "l", on: false, can: true, warnings: [], notes: [], confirm: false }] } } };
	s.S.connInfo = { local: true, invalid: {} };
	s.page.location.hash = "#/p/ops/setup/tools";
	s.draw();
	const sw = (id: string) => s.root.querySelector("#tool-sw-" + id)!;
	const old = sw("oc");
	old.focus();
	s.draw();
	assert.notEqual(sw("oc"), old, "a render rebuilds the switch");
	assert.equal(s.page.document.activeElement, sw("oc"), "the id that had the focus has it again, on the new node");
	// A focus asked for by the page (the confirmation a tool switch opens) goes first.
	sw("oc").focus();
	fire(sw("shell"), "click");
	assert.equal((s.page.document.activeElement as Any).attrs.id, "tool-q-shell", "the question of the confirmation, not the element that had the focus");
	assert.equal((await mod("late")).takeFocusNext(), null, "the render took the id that was asked for");
	// A focus asked for on an element the render no longer draws costs nothing: the element that had the focus keeps it.
	(await mod("late")).focusOnRender("gone-away");
	s.draw();
	assert.equal((s.page.document.activeElement as Any).attrs.id, "tool-q-shell", "the focus did not fall to the body");
});

test("the Escape handler of the shell asks the Setup page first, then the plugin page on screen", async (t) => {
	const s = await shell(t);
	const setup = await mod("setup");
	s.draw();
	const keydown = (e: Any = {}) => s.page.document.dispatchEvent(event("keydown", null, { key: "Escape", ...e }));
	// A Setup confirm is open: the key closes it and goes no further.
	s.page.location.hash = "#/p/ops/setup";
	setup.resetForTest({ confirmNew: "ops" });
	keydown();
	assert.equal(setup.escapeSetup(), false, "Escape closed the Setup confirm");
	assert.equal(s.page.location.hash, "#/p/ops/setup");
	const src = uiFile("js/main.js");
	assert.match(src, /document\.addEventListener\("keydown", e => \{\n {2}if \(e\.key === "Escape" && closeDialog\(\)\) return;\n {2}if \(e\.key === "Escape" && menuOpen\) \{ setMenu\(false\); return; \}\n {2}if \(e\.key === "Escape" && escapeSetup\(\)\) return;\n {2}if \(e\.key === "Escape" && !e\.defaultPrevented && pluginEscape\(route\(\)\)\) return;/, "the dialog closes first, then the menu, then the Setup line, then the plugin page's own (the Board's open task)");
});

test("hashchange leaves the Setup page's state, then looks at the token: leaving a persona clears the delete confirmation; a delete in flight keeps it", async (t) => {
	const s = await shell(t, "");
	const setup = await mod("setup");
	s.S.setup = { ops: { session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: { allowed: true, why: "", loses: {} } } };
	s.S.connInfo = { local: true, invalid: {} };
	s.page.location.hash = "#/p/ops/setup";
	const dialog = () => findAll(setup.setupView("ops"), (n) => n.attrs.class === "tk-modal").length;
	setup.resetForTest({ delDraft: { id: "ops", text: "ops", busy: false, err: "" } });
	assert.equal(dialog(), 1);
	await s.page.go("#/");
	assert.equal(dialog(), 0, "the typed confirm text is gone, with no token to look at yet");
	s.page.location.hash = "#/p/ops/setup";
	setup.resetForTest({ delDraft: { id: "ops", text: "ops", busy: true, err: "" } });
	await s.page.go("#/");
	s.page.location.hash = "#/p/ops/setup";
	assert.equal(dialog(), 1, "kept while the delete runs");
});

test("hashchange: the Approvals flash and note are cleared when he leaves Approvals, and kept on it; leaving the chat drops the kept pictures, home's notices stay and its passes are forgotten", async (t) => {
	const s = await shell(t);
	const { media } = await mod("files");
	const { passedHere } = await mod("messages");
	const home = await mod("home");
	s.page.on("GET", /^\/api\//, () => everything);
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	s.S.flash = "x"; s.S.note = "y";
	await s.page.go("#/approvals");
	assert.deepEqual([s.S.flash, s.S.note], ["x", "y"], "kept on Approvals");
	media.set("m|a.png", {});
	passedHere.add("p1");
	await s.page.go("#/feed");
	assert.deepEqual([s.S.flash, s.S.note], ["", ""], "cleared on leaving Approvals");
	assert.equal(media.size, 0, "the kept nodes go when he leaves the chat");
	assert.equal(passedHere.size, 0, "a pass shown on home goes when he leaves it");
	// A notice home showed stays unread when he leaves: only its Dismiss reads it.
	s.S.messages = [{ id: "deploy", from: "bots", to: "alex", done: false, body: "Deployed", created: "2026-11-13T10:00:00" }];
	s.page.location.hash = "#/";
	home.homeView();
	s.page.calls.length = 0;
	await s.page.go("#/runs");
	assert.ok(!s.page.calls.some((c) => /\/done$/.test(c.path)), "leaving home reads nothing");
	assert.equal(s.S.messages[0].done, false, "the notice is still unread");
});

test("hashchange loads what each page shows: Setup loads setup, skills and the apps; Apps loads the apps and leaves its fields emptied", async (t) => {
	const s = await shell(t);
	const { secretFields } = await mod("conn");
	s.page.on("GET", /^\/api\//, () => everything);
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	s.page.on("GET", "/api/about", () => ({ text: "", hash: "h", max: 4000 }));
	s.page.on("GET", "/api/personas/ops/setup", () => ({ session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: null }));
	await s.page.go("#/p/ops/setup");
	const paths = s.page.calls.map((c) => c.path);
	for (const p of ["/api/personas/ops/setup", "/api/personas/ops/skills", "/api/connections"]) assert.ok(paths.includes(p), p);
	s.page.calls.length = 0;
	await s.page.go("#/settings/apps");
	assert.ok(s.page.calls.some((c) => c.path === "/api/connections"));
	secretFields.set("gh.secret", { value: "typed" });
	await s.page.go("#/settings/apps");
	assert.equal(secretFields.size, 1, "a change of address that stays on Apps keeps what is typed");
	await s.page.go("#/settings/about");
	assert.equal(secretFields.size, 0, "leaving Apps empties every field");
	await s.page.window.dispatch("pagehide");
});

test("closing the tab empties every secret field, and Forget token empties them too", async (t) => {
	const s = await shell(t);
	const { secretFields } = await mod("conn");
	const { forget } = await mod("events");
	secretFields.set("gh.secret", { value: "typed" });
	await s.page.window.dispatch("pagehide");
	assert.equal(secretFields.size, 0);
	const field = { value: "typed" };
	secretFields.set("gh.secret", field);
	s.page.storage.set("bots.token", "t");
	forget();
	assert.equal(field.value, "", "emptied");
	assert.equal(s.net.token, "");
	assert.equal(s.page.storage.has("bots.token"), false, "and the browser forgets the token");
});

test("a refused gate shows the message and has no token, instead of the empty app; the prompt says to paste the token on the computer bots runs on", async (t) => {
	const s = await shell(t, "");
	const gate = () => s.root.querySelector(".gate")!;
	s.draw();
	assert.ok(gate(), "no token: the gate");
	assert.match(pageText(gate()), /On the computer bots runs on, type\s+bots open\s+in Terminal to sign in, or paste the token from\s+~\/\.config\/bots\/token\s*\. This browser keeps it\./);
	assert.doesNotMatch(uiFile("js/main.js"), /on the Studio/);
	const submit = async (value: string) => {
		const input = gate().querySelector("input")!;
		input.value = value;
		await fire(findAll(gate(), (n) => n.tag === "button")[0], "click");
	};
	s.page.on("GET", "/api/personas", () => ({ status: 503, json: { error: "503 down" } }));
	await submit("tok");
	assert.equal(s.net.token, "", "token cleared");
	assert.match(pageText(gate()), /503 down/, "the gate is drawn with the message");
	assert.ok(!s.page.calls.some((c) => c.path === "/api/events"), "no stream");
	s.page.on("GET", /^\/api\//, () => everything);
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	s.page.on("GET", "/api/events", () => new Promise(() => {}));
	await submit("tok");
	await settle(5);
	assert.equal(s.net.token, "tok");
	assert.equal(s.page.storage.get("bots.token"), "tok");
	assert.equal(s.page.calls.filter((c) => c.path === "/api/events").length, 1, "the stream starts");
});

test("the shell draws the page for the route: Review and Apps are Settings tabs drawn from their modules, and a model that is not answering is said in words", async (t) => {
	const s = await shell(t);
	s.page.location.hash = "#/";
	s.draw();
	const links = findAll(s.root.querySelector(".side")!, (n) => n.tag === "a").map((a) => [a.attrs.href, pageText(a).trim()]);
	assert.ok(links.some(([h, l]) => h === "#/settings" && l === "Settings"), "the Settings link");
	assert.ok(!links.some(([h]) => h === "#/settings/connections"), "no link to the old address");
	s.S.review = [];
	s.page.location.hash = "#/settings/review";
	s.draw();
	assert.match(s.text(), /Nothing yet: a line is written for each persona/, "the Review view");
	s.S.connInfo = { store: "", invalid: {}, local: true, version: "v1", writable: true, file: "f" };
	s.page.location.hash = "#/settings/apps";
	s.draw();
	assert.match(s.text(), /The services the bots use with your credentials/, "the Apps view");
	// The foot and the health line say when no model is configured, when it is not ready and when it is unreachable, with one verb for the pause.
	const health = (st: object) => { s.S.status = { running: [], pending: [], ...st }; s.page.location.hash = "#/p/ops"; s.draw(); return { foot: pageText(s.root.querySelector(".foot")!), line: s.root.querySelector(".health .line")?.textContent, why: s.root.querySelector(".health .why")?.textContent }; };
	const none = health({ model: "unreachable", model_configured: false, model_error: "no model configured: choose one in Settings, Model (or add a model block to bots.yaml), then restart bots" });
	assert.ok(none.foot.includes("No model configured"));
	assert.equal(none.line, "No model configured · runs wait");
	assert.equal(none.why, "Choose one in Settings, Model (or add a model block to bots.yaml), then restart bots", "the why line does not say it twice");
	assert.equal(health({ model: "unreachable", model_configured: true, model_error: "the model's server does not list the configured model: check model.id in bots.yaml, then restart bots" }).line, "Model not ready · runs wait");
	assert.ok(health({ model: "unreachable", model_configured: true, model_error: "no model key: ~/.config/bots/k is missing or empty" }).foot.includes("Model not ready"));
	assert.ok(health({ model: "unreachable", model_configured: true, model_error: "the model's server refused the key (401)" }).foot.includes("Model not ready"));
	assert.equal(health({ model: "unreachable", model_configured: true, model_error: "the model's server is unreachable: ECONNREFUSED" }).line, "Model unreachable · runs wait");
	const src = (await import("./ui-source.ts")).uiSource();
	assert.ok(!src.includes("runs paused") && !src.includes("Runs are paused"), "one verb: runs wait");
	assert.ok(!src.includes("model_config."), "nothing reads the model's host from the status");
});

test("the foot names the model from the token-gated route, not the provider label, and keeps its host in the hover of a link to the Model tab", async (t) => {
	const s = await shell(t);
	s.page.on("GET", /^\/api\//, () => everything);
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	s.page.on("POST", "/api/personas/ops/read", () => ({}));   // the chat the foot is drawn beside marks itself read
	const foot = (model: object) => {
		s.S.model = model; s.S.status = { running: [], pending: [], model: "ok" }; s.page.location.hash = "#/p/ops"; s.draw();
		const a = findAll(s.root.querySelector(".foot")!, (n) => n.tag === "a")[0];
		return { text: pageText(s.root.querySelector(".foot")!), href: a.attrs.href, title: a.attrs.title };
	};
	const local = foot({ id: "qwen3:30b", provider: "house", base_url: "http://127.0.0.1:11434/v1" });
	assert.ok(local.text.includes("Model ready") && local.text.includes("qwen3:30b"), local.text);
	assert.ok(!local.text.includes("127.0.0.1"), "no address in the foot's words");
	assert.equal(local.href, "#/settings/model");
	assert.match(local.title, /^qwen3:30b on 127\.0\.0\.1:11434/, "the address is one hover away");
	assert.match(foot({ id: "m", provider: "omlx", base_url: "https://openrouter.ai/api/v1" }).title, /^m on openrouter\.ai/);
	const bare = foot({ id: "m", provider: "omlx", base_url: "nonsense" });
	assert.ok(bare.text.includes("m") && !bare.title.includes("nonsense") && !bare.text.includes("omlx"), "no host to show: the id alone");
	// The model comes from the token-gated route, read on a full load.
	const { load } = await mod("data");
	s.page.calls.length = 0;
	await load();
	assert.ok(s.page.calls.some((c) => c.path === "/api/model"), "the model comes from the token-gated route, not the open status");
});

test("a secret field keeps the focus and its caret across a render", async (t) => {
	const s = await shell(t);
	const apps = await mod("apps");
	s.S.connInfo = { store: "", invalid: {}, local: true, version: "v1", writable: true, file: "f" };
	s.page.location.hash = "#/settings/apps";
	s.S.connections = [];
	apps.openForm();
	s.draw();
	const field = () => s.root.querySelector('[data-key="secret:new.secret"]')!;
	assert.ok(field(), "the add form has its secret field");
	field().focus();
	field().selectionStart = 2; field().selectionEnd = 4;
	field().value = "abcdef";
	s.draw();
	assert.equal(s.page.document.activeElement, field(), "the same field, kept across the render, has the focus");
	assert.deepEqual([field().selectionStart, field().selectionEnd], [2, 4], "with its selection");
});

// soon() samples the bottom after its loads, not before; the chat's entry does not force the bottom a second time.
test("soon() samples the bottom after its loads, not before; the persona entry does not force the bottom a second time", async (t) => {
	const s = await shell(t);
	const { soon } = await mod("data");
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	const run = async (scrollUpDuringLoad: boolean) => {
		const doc = s.page.document.documentElement;
		doc.scrollHeight = 800; s.page.window.scrollY = 0;
		s.page.on("GET", /^\/api\//, () => { if (scrollUpDuringLoad) doc.scrollHeight = 5000; return everything; });
		s.page.location.hash = "#/p/ops";
		s.page.window.scrolled.length = 0;
		soon("status");
		await s.timers.run();
		await settle(5);
		return s.page.window.scrolled.at(-1);
	};
	assert.deepEqual(await run(true), [0, 0], "scrolled up during the load: the page stays where it was, no jump to the end");
	assert.deepEqual(await run(false), [0, 800], "at the end: it stays at the end");
	// The hashchange into a chat jumps to the bottom once, then keeps the place if he scrolled up while it loaded.
	const doc = s.page.document.documentElement;
	doc.scrollHeight = 800; s.page.window.scrollY = 0; s.page.window.scrolled.length = 0;
	s.page.on("GET", /^\/api\//, () => { doc.scrollHeight = 5000; return everything; });
	await s.page.go("#/p/ops");
	assert.ok(s.page.window.scrolled.some((x: number[]) => x[1] === 800), "the first jump to the bottom happens at the entry");
	assert.ok(!s.page.window.scrolled.some((x: number[]) => x[1] === 5000), "and the second render does not force it again");
	assert.deepEqual(s.page.window.scrolled.at(-1), [0, 800], "it keeps the place he was at, which is no longer the end");
});

test("a persona waiting for an unreachable model says so in one phrase, and its chat names the model's state", async (t) => {
	const s = await shell(t);
	const status = await mod("status");
	s.S.status = { running: [], pending: ["p"], model: "unreachable", model_configured: true, model_error: "the model's server refused the key (401): fix the key file or the account, then restart bots" };
	assert.equal(status.stateOf({ id: "p", pending: true }).text, "waiting for the model");
	s.S.personas = [persona({ id: "p", pending: true })];
	s.page.location.hash = "#/p/p";
	s.draw();
	const text = pageText(s.root.querySelector(".working")!);
	assert.match(text, /is waiting for the model \(model not ready\)\./);
	assert.ok(!/answers again|runs wait/.test(text), "no stuttering phrase");
});

test("hashchange leaving a Setup page closes the New session confirm and the skill delete confirm, and drops the tool switches of the personas it left", async (t) => {
	const s = await shell(t, "");
	const setup = await mod("setup");
	s.S.personas = [persona({ id: "ops" }), persona({ id: "other" })];
	s.S.connInfo = { local: true, invalid: {} };
	const open = () => { s.page.location.hash = "#/p/ops/setup"; };
	// Each confirm alone: Escape on a Setup page with one open returns true, so a second press that returns false shows it was closed by leaving.
	for (const init of [{ confirmNew: "ops" }, { confirmSkill: "ops/x" }]) {
		open();
		setup.resetForTest(init);
		await s.page.go("#/");
		open();
		assert.equal(setup.escapeSetup(), false, `${Object.keys(init)[0]} was still open after leaving Setup`);
	}
	// Tool switches: only the persona on the page being moved to is kept.
	open();
	setup.resetForTest();
	setup.toolUi["ops/shell"] = { confirm: true };
	setup.toolUi["other/oc"] = { confirm: true };
	await s.page.go("#/p/other/setup");
	assert.deepEqual(Object.keys(setup.toolUi), ["other/oc"], "moving to another persona's Setup drops the one left");
	await s.page.go("#/");
	assert.deepEqual(Object.keys(setup.toolUi), [], "leaving Setup drops them all");
});

test("the shell sends a held surface press when the tab goes away: pagehide calls sfFlush", async (t) => {
	const s = await shell(t);
	// The held press itself is tested in ui-surface.test.ts; here the shell's wiring: its pagehide listeners include one that flushes.
	assert.match(uiFile("js/main.js"), /window\.addEventListener\("pagehide", sfFlush\);/);
	assert.ok((s.page.window.listeners.pagehide ?? []).length >= 2, "clearSecretFields and sfFlush both listen");
});

test("the shell sends a held surface press when the tab goes to the background: visibilitychange to hidden calls sfFlush, visible does not", async (t) => {
	const s = await shell(t);
	assert.match(uiFile("js/main.js"), /document\.addEventListener\("visibilitychange"/);
	const { checkChoice, expandChoice } = await import("../src/surface.ts");
	const { LEGACY_OWNER } = await import("../src/owner.ts");
	const spec = checkChoice({ question: "Which day?", options: ["Tuesday", "Wednesday"] }, LEGACY_OWNER) as any;
	const SID = "s_01JDZK8Q2M0000000000000000";
	const v = { id: SID, persona: "ops", kind: "choice", rev: 1, state: "open", title: "t", created: "2026-11-21T18:00:00.000Z", expires: "2026-11-28T18:00:00.000Z", origin: { trusted: true, tainted: false, browsed: false }, a2ui: expandChoice(spec, SID), actions: [] };
	const m = { id: "01JDZK8Q2N0000000000000000", from: "ops", to: "alex", thread: "01JDZK8Q2N0000000000000000", hop: 1, created: "2026-11-21T18:00:02.000Z", kind: "question", surface: SID, body: "fb", done: false, surface_view: v };
	s.page.on("POST", `/api/surfaces/${SID}/action`, () => ({ ok: true }));
	s.page.on("GET", /^\/api\//, () => everything);
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	const { surfaceView } = await mod("surface");
	const root = surfaceView(m, "ops");
	await fire(findAll(root, (n) => n.tag === "button" && pageText(n).trim() === "Wednesday")[0], "click");
	const posts = () => s.page.calls.filter((c) => c.method === "POST");
	assert.equal(posts().length, 0, "held");
	const doc = s.page.document as Any;
	doc.hidden = false;
	doc.dispatchEvent(event("visibilitychange", doc));
	await settle(5);
	assert.equal(posts().length, 0, "becoming visible sends nothing");
	doc.hidden = true;
	doc.dispatchEvent(event("visibilitychange", doc));
	await settle(5);
	assert.equal(posts().length, 1, "going to the background sends it at once");
	assert.equal(posts()[0].keepalive, true);
});

test("the shell tells a plugin's page when the tab is hidden and when it is back on that page, and not on another page", async (t) => {
	const s = await shell(t);
	const doc = s.page.document as Any;
	const voice = await pluginMod("voice", "voice.js");
	voice.resetForTest();
	t.after(() => voice.resetForTest());
	(await mod("plugins")).setImporter(async () => voice);
	s.S.pages = [{ plugin: "voice", id: "talk", label: "Voice", module: "voice.js", styles: [] }];
	let checks = 0;
	s.page.on("GET", "/api/plugins/voice/status?check=1", () => (checks++, { configured: true, persona: { id: "scout", name: "Scout" }, busy: false, waiting: 1 }));
	await s.page.go("#/plugin/voice/talk");
	await settle(6);
	assert.equal(checks, 1, "opening the page loads it");
	doc.hidden = true;
	doc.dispatchEvent(event("visibilitychange", doc));
	doc.hidden = false;
	doc.dispatchEvent(event("visibilitychange", doc));
	await settle(6);
	assert.equal(checks, 2, "back on the page: it reads its check again");
	assert.equal(voice.V.check.waiting, 1);
	s.page.location.hash = "#/";
	doc.hidden = true;
	doc.dispatchEvent(event("visibilitychange", doc));
	doc.hidden = false;
	doc.dispatchEvent(event("visibilitychange", doc));
	await settle(6);
	assert.equal(checks, 2, "on another page nothing is asked");
});

test("the rail always has Approvals, with a count only while something waits on you", async (t) => {
	const s = await shell(t);
	const approvalsLink = () => findAll(s.root.querySelector(".side")!, (n) => n.tag === "a" && n.attrs.href === "#/approvals")[0];
	s.S.approvals = [];
	s.page.location.hash = "#/";
	s.draw();
	assert.equal(pageText(approvalsLink()).trim(), "Approvals", "nothing to approve: the link, with no count");
	s.S.approvals = [{ kind: "browser", state: "done", id: "b1", persona: "ops" }];
	s.draw();
	assert.equal(pageText(approvalsLink()).trim(), "Approvals", "a finished browser card does not count");
	s.S.approvals = [{ kind: "script", id: "s1", persona: "ops" }];
	s.draw();
	assert.match(pageText(approvalsLink()), /Approvals\s+1/, "one waits: the link with its count");
	s.S.approvals = [];
	s.page.location.hash = "#/approvals";
	s.draw();
	assert.equal(approvalsLink().attrs.class, "on", "marked while its page is open");
});

test("the model banner is one link to the Model tab, is not drawn on that tab, and takes the column of the page under it", async (t) => {
	const s = await shell(t);
	s.S.status = { running: [], pending: [], model: "unreachable", model_configured: true, model_error: "the model's server is unreachable: ECONNREFUSED" };
	const banner = (hash: string) => { s.page.location.hash = hash; s.draw(); return s.root.querySelector(".health"); };
	const home = banner("#/")!;
	assert.equal(home.attrs.class, "health at-home", "home's column is its needs list, narrower than the page");
	const links = findAll(home, (n) => n.tag === "a");
	assert.deepEqual(links.map((a) => a.attrs.href), ["#/settings/model"], "the whole banner is the one link");
	assert.match(pageText(links[0]), /Model unreachable · runs wait[\s\S]*ECONNREFUSED[\s\S]*Model settings/);
	assert.equal(banner("#/p/ops")!.attrs.class, "health");
	assert.equal(banner("#/settings/model"), null, "the Model tab's State row says it already");
	assert.ok(banner("#/settings"), "the other Settings tabs keep it");
	assert.match(uiCss(), /\.health\.at-home \{ max-width: 728px; \}/, "680px of needs plus the page's 24px sides");
	assert.match(uiCss(), /\.health\.at-wide \{ max-width: none; \}/, "a plugin page that asks for the whole column (the Board) gets it");
});

test("Run now and Retry are off while the model does not answer, and say why on hover", async (t) => {
	const s = await shell(t);
	s.S.runs = [{ id: "R1", persona: "ops", status: "failed", triggers: ["alex"], consumed: [], started: "2026-11-24T10:00:00" }];
	const buttons = () => {
		s.page.location.hash = "#/p/ops"; s.draw();
		const pick = (label: string) => findAll(s.root, (n) => n.tag === "button" && pageText(n).trim() === label)[0];
		return { run: pick("Run now"), retry: pick("Retry") };
	};
	const up = buttons();
	assert.equal(!!up.run.attrs.disabled, false, "the model answers: Run now works");
	assert.equal(!!up.retry.attrs.disabled, false);
	s.S.status = { running: [], pending: [], model: "unreachable", model_configured: true, model_error: "the model's server is unreachable: ECONNREFUSED" };
	const down = buttons();
	for (const b of [down.run, down.retry]) {
		assert.equal(b.attrs.disabled, true);
		assert.match(b.attrs.title, /^Runs wait for the model, which is not answering\./);
	}
});

test("avatar hues: stable per id, the starter house's three far apart, none in the muddy olive band, and spread round the wheel", async (t) => {
	await startPage(t);
	const { hue } = await mod("people");
	assert.equal(hue("admin"), hue("admin"), "the same id, the same hue");
	const gap = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
	const [a, b, e] = ["admin", "builder", "example"].map((id) => hue(id) as number);
	assert.ok(Math.min(gap(a, b), gap(a, e), gap(b, e)) >= 60, `admin ${a}, builder ${b}, example ${e}`);
	const many = Array.from({ length: 600 }, (_, i) => hue("persona-" + i) as number);
	assert.ok(many.every((h) => Number.isInteger(h) && h >= 0 && h < 360 && !(h > 40 && h < 100)), "no olive or mustard");
	const sixths = [0, 1, 2, 3, 4, 5].map((k) => many.filter((h) => h >= k * 60 && h < (k + 1) * 60).length);
	for (const [k, n] of sixths.entries()) if (k !== 1) assert.ok(n > 600 / 6 / 2, `each sixth of the wheel outside the olive band gets its share: ${sixths}`);
	assert.notEqual(hue("ops"), hue("opt"), "ids one letter apart do not share a hue");
});

test("on a phone the tab bar stays in a bot's chat, with the composer on top of it, so every place stays one tap away", () => {
	const css = uiFile("css/mobile.css");
	assert.doesNotMatch(css, /\.v-persona \.rail\s*\{[^}]*display:\s*none/, "the tab bar is not hidden in a chat");
	assert.match(css, /\.composer-dock\s*\{[^}]*bottom:\s*calc\(var\(--tabbar\)/, "the composer sits above it");
});

test("on a phone the menu button opens the pane as a drawer where the place has one; a new place, the scrim or Escape closes it", async (t) => {
	const s = await shell(t);
	const menu = () => s.root.querySelector(".top .menu-btn");
	const open = () => /\bmenu-open\b/.test(String(s.root.querySelector("#app")!.attrs.class));
	for (const [hash, has] of [["#/", false], ["#/board", false], ["#/bots", false], ["#/p/ops", true], ["#/feed", true], ["#/settings", true]] as const) {
		s.page.location.hash = hash;
		s.draw();
		assert.equal(!!menu(), has, `${hash} ${has ? "has" : "has no"} menu button`);
	}
	fire(menu(), "click");
	assert.ok(open(), "the button opens the drawer");
	assert.equal(menu()!.attrs["aria-expanded"], "true");
	assert.ok(s.root.querySelector(".scrim"), "over a scrim");
	fire(s.root.querySelector(".scrim"), "click");
	assert.ok(!open() && !s.root.querySelector(".scrim"), "the scrim closes it");
	fire(menu(), "click");
	s.page.document.dispatchEvent(event("keydown", null, { key: "Escape" }));
	assert.ok(!open(), "Escape closes it");
	fire(menu(), "click");
	s.page.on("GET", /^\/api\//, () => everything);
	s.page.on("POST", /^\/api\//, () => ({ ok: true }));
	await s.page.go("#/p/ops");
	assert.ok(!open(), "going to a new place closes it");
});

test("at desktop width the page scrolls in its sheet, not the window", async (t) => {
	const s = await shell(t);
	s.page.window.getComputedStyle = (el: Any) => ({ overflowY: el.attrs.class === "col" ? "auto" : "visible" });
	s.page.location.hash = "#/runs";
	s.draw();
	s.root.querySelector("#app .col")!.scrollTop = 420;
	s.page.window.scrolled.length = 0;
	s.draw();
	assert.equal(s.root.querySelector("#app .col")!.scrollTop, 420, "a render puts the sheet back where it was");
	assert.equal(s.page.window.scrolled.length, 0, "and leaves the window alone");
	const { scrollPage, pageY } = await mod("router");
	scrollPage(0);
	assert.equal(pageY(), 0);
});

test("after an update the page knows its code is old: a page on screen offers Reload, one in the background with nothing typed reloads by itself", async (t) => {
	const s = await shell(t);
	const { noteBuild } = await mod("data");
	const { draft } = await mod("state");
	const { picked } = await mod("composer");
	let reloads = 0;
	(s.page.location as Any).reload = () => { reloads++; };
	const doc = s.page.document as Any;
	s.page.location.hash = "#/";
	noteBuild("aaaa");
	noteBuild("aaaa");
	s.draw();
	assert.equal(s.S.stale, false, "the same build after a restart is the same page code");
	assert.equal(s.root.querySelector(".health.update"), null);
	noteBuild(undefined);
	assert.equal(s.S.stale, false, "a status with no build (an older bots) changes nothing");
	noteBuild("bbbb");
	assert.equal(s.S.stale, true);
	s.draw();
	const banner = s.root.querySelector(".health.update")!;
	assert.ok(banner, "a page on screen says it was updated");
	assert.match(pageText(banner), /bots was updated/);
	assert.equal(reloads, 0, "and does not reload under the owner's eyes");
	fire(findAll(banner, (n) => n.tag === "button")[0], "click");
	assert.equal(reloads, 1, "Reload reloads");
	// In the background: text in a draft, or a file picked for a composer, keeps the page as it is.
	draft["ops"] = "half a message";
	doc.hidden = true;
	doc.dispatchEvent(event("visibilitychange", doc));
	assert.equal(reloads, 1, "typed text is never lost to a reload");
	draft["ops"] = "";
	picked["ops"] = [{ name: "a.png" }];
	doc.dispatchEvent(event("visibilitychange", doc));
	assert.equal(reloads, 1, "nor a picked file");
	picked["ops"] = [];
	doc.dispatchEvent(event("visibilitychange", doc));
	assert.equal(reloads, 2, "a page in the background with nothing to lose reloads itself");
});
