// A persona's Setup page, its tool switches, its Escape handling and the activity items about it: the real modules over a fake document and a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { between, uiCss, uiFile } from "./ui-source.ts";
import { event, findAll, fire, mod, pageText, persona, settle, startPage } from "./ui-dom.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const wrap = (x: unknown) => ({ tag: "wrap", attrs: {} as Record<string, Any>, kids: ([] as unknown[]).concat(x).filter(Boolean) as Any[] });
const setupOf = (over: Record<string, unknown> = {}) => ({ session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: null, ...over });

async function setupPage(t: Parameters<typeof startPage>[0], over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) {
	const started = await startPage(t);
	const { S } = await mod("state");
	const { setupView } = await mod("setup");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona(p)];
	S.setup = { ops: setupOf(over) };
	S.connInfo = { local: true, invalid: {} };
	// The page has tabs (#/p/ops/setup/<tab>): a view draws the one asked for, Overview by default.
	const at = (tab = "overview") => { started.page.location.hash = "#/p/ops/setup" + (tab === "overview" ? "" : "/" + tab); };
	return { ...started, S, setupView, at, view: (tab = "overview") => { at(tab); return setupView("ops"); } };
}

test("Setup: the page of a persona that holds an app renders, with the app's row", async (t) => {
	const { S, view } = await setupPage(t, {
		connections: [{ connection: "gh", operation: "list", write: false }, { connection: "gh", operation: "post", write: true }],
		tools: { hash: "h", always: [], by_admin: [{ group: "connections", tools: ["connection_call"] }], rows: [{ tool: "oc", label: "Web reading", line: "Searches the web and reads pages as text", on: true, can: true, warnings: [], notes: [], confirm: false }] },
	});
	S.connections = [{ name: "gh", type: "api", auth: "bearer", status: "not_set", slots: [{ slot: "secret", set: false }], host: "api.example.com", held_by: [] }];
	const v = view("tools");
	const text = pageText(v);
	assert.match(text, /Connection\s+gh/);
	assert.match(text, /Web reading[\s\S]*Searches the web and reads pages as text/, "the tools section renders with the page");
	assert.match(text, /Set by .*Apps are given by .* on a card you approve, so they have no switch here\./);
	assert.match(text, /Not set/, "its state in the Apps words");
	assert.match(text, /Reads: list/);
	assert.match(text, /Asks you first: post/);
	assert.ok(findAll(v, (n) => n.tag === "a" && n.attrs.href === "#/settings/apps" && pageText(n).trim() === "MCP & APIs").length >= 1, "the Setup page links to the tab that lists the app");
});

test("Setup: one row per held connection with the Apps words, its reads and asks-first operations, Connect only where consent can start, and no window opened", async (t) => {
	const { S, view } = await setupPage(t, { connections: [{ connection: "cal", operation: "list", write: false }, { connection: "broken", operation: "x", write: false }] });
	S.connections = [{ name: "cal", type: "api", auth: "oauth2_code", status: "needs_connect", connect: "home", slots: [], host: "h", held_by: [] }];
	S.connInfo = { local: false, invalid: { broken: "bad definition" } };
	const away = pageText(view("tools"));
	assert.match(away, /Invalid: bad definition/, "an invalid definition shows its reason");
	assert.match(away, /Connect from the computer bots runs on/, "no Connect for a sign-in that must come back to this computer");
	assert.equal(findAll(view("tools"), (n) => n.tag === "button" && pageText(n).trim() === "Connect").length, 0);
	S.connInfo = { local: true, invalid: {} };
	assert.equal(findAll(view("tools"), (n) => n.tag === "button" && pageText(n).trim() === "Connect").length, 1, "Connect where consent can start");
	S.connInfo = { local: false, here: true, invalid: {} };
	assert.equal(findAll(view("tools"), (n) => n.tag === "button" && pageText(n).trim() === "Connect").length, 1, "and on the owner's tailnet device, where the sign-in comes back to the page's own address");
	S.connections = [{ ...S.connections[0], connect: "studio" }];
	assert.equal(findAll(view("tools"), (n) => n.tag === "button" && pageText(n).trim() === "Connect").length, 0, "a redirect the definition pins to this computer still needs this computer");
	const src = (await import("./ui-source.ts")).uiSource();
	assert.doesNotMatch(src, /window\.open\(/);
	assert.ok(!src.includes('x.connection + "/" + x.operation'), "the per-operation rows are gone");
});

test("Setup: a persona that holds the browser gets one row, Ready or Not ready with the sentence; one that does not gets none", async (t) => {
	const { S, setupView, at } = await setupPage(t, {}, { bots: { tools: ["browser"], runs_per_hour: 6, turns: 20, timeout_secs: 600, workers: null } });
	at("tools");
	const render = (browser: unknown) => { S.setup = { ops: setupOf(browser ? { browser } : {}) }; return setupView("ops"); };
	const ready = render({ state: "ready" });
	assert.match(pageText(ready), /Browser\s+Ready/);
	assert.equal(findAll(ready, (n) => n.attrs.class === "tone-ok" && n.kids.some((k: Any) => k.text === "Ready")).length, 1, "a state colour the page already has");
	const not = pageText(render({ state: "not_ready", why: "Run `container system start` in Terminal." }));
	assert.match(not, /Browser\s+Not ready/);
	assert.ok(not.includes("Run `container system start` in Terminal."));
	assert.match(pageText(render({ state: "checking" })), /Browser\s+Checking/);
	assert.doesNotMatch(pageText(render(undefined)), /Browser/);
	// A ready browser says which model checks the steps that could send or change something, and what it reads.
	const checked = pageText(render({ state: "ready", check: { model: "Thinklite-27B", level: "xhigh" } }));
	assert.ok(checked.includes("Steps that could send or change something are checked by Thinklite-27B (thinking xhigh), the model every persona uses. It reads your words, the persona.md and the step as the browser read it: the control's label, the form's fields and where it goes, never the rest of the page."), checked);
	assert.ok(!pageText(render({ state: "not_ready", why: "x", check: { model: "m", level: "l" } })).includes("are checked by"), "not while the browser is not ready");
});

test("Setup: the MCP tools are one closed disclosure per server, with the counts in its summary, not a row per tool", async (t) => {
	const { view } = await setupPage(t, { mcp: [
		{ entry: "gh/list_issues", gated: false }, { entry: "gh/post_comment", gated: true },
		{ entry: "gh/search_*", gated: false, matches: [{ tool: "search_code", gated: false }] },
		{ entry: "notes/read", gated: false },
	] });
	const v = view("tools");
	const blocks = findAll(v, (n) => n.tag === "details" && /^MCP tools: /.test(pageText(n.kids[0])));
	assert.deepEqual(blocks.map((b) => pageText(b.kids[0]).replace(/\s+/g, " ").trim()), ["MCP tools: gh 2 tools · 1 read only, 1 ask you first · 1 pattern", "MCP tools: notes 1 tool · read only"], "one disclosure per server, the counts in its summary");
	assert.deepEqual(blocks.map((b) => !!b.open), [false, false], "closed until opened");
	const gh = pageText(blocks[0]);
	assert.match(gh, /search_\*\s+Any tool the server adds later asks you first, unless you started the run\. Matches now:\s+search_code: reads only/, "a pattern keeps its own row with what it matches");
	assert.doesNotMatch(pageText(v), /MCP tool\s+list_issues/, "the row per tool is gone");
});

// ---- the tool switches on a persona's Setup page ----
const SHELL_SENTENCE = "shell runs commands as you inside these limits: writes work/ only; reads in your home folder only those folders, its own folder and your git settings; reaches no network; gets no environment variables besides HOME, PATH and TMPDIR. What it writes in those folders runs later outside the sandbox if you or a launch agent runs it from there, and any shell can start your existing launch agents with launchctl kickstart";
const toolRows = (): Any[] => [
	{ tool: "oc", label: "Web reading", line: "Searches the web and reads pages as text", on: false, can: true, warnings: [], notes: [], confirm: false },
	{ tool: "shell", label: "Shell", line: "Runs commands on this Mac in a sandbox", on: false, can: true, warnings: [SHELL_SENTENCE], notes: ["2 cards for Ops on Approvals will have to be asked for again."], confirm: true },
	{ tool: "browser", label: "Browser", line: "Uses public web pages in a throwaway container", on: false, can: false, why: "It keeps one conversation from run to run, and the browser needs a fresh start every run.", warnings: [], notes: [], confirm: false },
	{ tool: "tasks", label: "Tasks", line: "Makes and works on tasks on the Board", on: true, can: false, why: "Finish, reassign or cancel its 2 open tasks on the Board first.", warnings: [], notes: [], confirm: false },
	{ tool: "build", label: "Code changes", line: "Asks for a change", on: true, can: true, warnings: [], notes: ["A build of Ops that is queued fails with a notice to you; one that is running finishes."], confirm: true },
];

/** The tools section of Ops's page over a fake server: the tools POST is recorded in `posts`, a setup read answers with what S holds, and each can be replaced. */
async function toolPage(t: Parameters<typeof startPage>[0], over: { post?: (body: Any) => unknown; setup?: () => unknown } = {}) {
	const started = await startPage(t);
	const { page } = started;
	const { S } = await mod("state");
	const setup = await mod("setup");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ id: "admin", name: "Admin" }), persona()];
	S.setup = { ops: { mcp_deferred: false, tools: { hash: "h".repeat(64), always: [], rows: toolRows(), by_admin: [{ group: "helpers", tools: ["bots_spawn"] }, { group: "connections", tools: ["connection_call"] }] } } };
	const posts: { path: string; body: Any }[] = [];
	let setupReads = 0;
	page.on("POST", "/api/personas/ops/tools", (c) => { posts.push({ path: c.path, body: c.body }); return over.post ? over.post(c.body) : { ok: true }; });
	page.on("GET", "/api/personas/ops/setup", () => { setupReads++; return over.setup ? over.setup() : S.setup.ops; });
	page.on("GET", "/api/personas", () => ({ personas: S.personas }));
	const view = () => (setup.toolsSection("ops", S.personas, S.setup.ops) as Any[]).flat(Infinity).filter(Boolean) as Any[];
	const switches = () => view().flatMap((n) => findAll(n, (x) => x.tag === "input" && x.attrs.type === "checkbox"));
	const click = (row: Any) => fire(findAll(setup.toolRow("ops", row), (n) => n.tag === "input")[0], "click");
	return { ...started, S, setup, posts, reads: () => setupReads, view, switches, text: () => view().map(pageText).join("\n"), row: (r: Any) => setup.toolRow("ops", r), click };
}

test("Setup tools: one native switch per tool, named by its label and described by its line, the disabled ones with their reason, fixed and Admin's rows beside", async (t) => {
	const p = await toolPage(t);
	const sw = p.switches();
	assert.deepEqual(sw.map((n) => n.attrs.id), ["tool-sw-oc", "tool-sw-shell", "tool-sw-browser", "tool-sw-tasks", "tool-sw-build"]);
	for (const n of sw) assert.deepEqual([n.attrs.role, n.attrs.switch], ["switch", true], "a native checkbox that is a switch");
	const oc = sw[0];
	assert.deepEqual([oc.attrs["aria-labelledby"], oc.attrs["aria-describedby"], oc.checked, oc.disabled], ["tool-k-oc", "tool-d-oc", false, false]);
	const ocRow = p.view()[1];
	const labelled = findAll(ocRow, (n) => n.attrs.id === "tool-k-oc");
	assert.equal(labelled.length, 1);
	assert.equal(pageText(labelled[0]).trim(), "Web reading");
	assert.equal(findAll(ocRow, (n) => n.attrs.id === "tool-d-oc").map(pageText)[0].trim(), "Searches the web and reads pages as text");
	const browser = sw[2];
	assert.equal(browser.attrs.disabled, true);
	assert.equal(browser.attrs["aria-describedby"], "tool-d-browser tool-w-browser", "the reason is part of its description");
	assert.match(p.text(), /It keeps one conversation from run to run, and the browser needs a fresh start every run\./);
	assert.match(p.text(), /Finish, reassign or cancel its 2 open tasks on the Board first\./);
	assert.equal(sw[3].attrs.checked, true, "on shows as on");
	assert.match(p.text(), /Always on\s+Messages, memory, recall/);
	assert.match(p.text(), /Set by Admin\s+Helpers and apps are given by Admin on a card you approve, so they have no switch here\./);
	assert.equal(findAll(p.view()[p.view().length - 1], (n) => n.tag === "a" && n.attrs.href === "#/p/admin").map(pageText)[0].trim(), "Ask Admin");
});

test("Setup tools: a plugin's tool says which plugin it comes from and what that plugin declares, and a tool nothing gives is a plain row", async (t) => {
	const p = await toolPage(t);
	p.S.setup.ops.tools.rows.push(
		{ tool: "moon_phase", label: "Moon", line: "Says the moon's phase on a date", on: true, can: true, plugin: { name: "moon", effect: "read", taints: false }, warnings: [], notes: [], confirm: false },
		{ tool: "undeclared_tool", label: "undeclared_tool", line: "Echoes", on: false, can: true, plugin: { name: "undeclared", effect: "write", taints: true }, warnings: [], notes: [], confirm: false },
		{ tool: "gone_tool", label: "gone_tool", line: "No plugin in bots.yaml gives it, so it is not offered", on: true, can: true, missing: true, warnings: [], notes: [], confirm: false },
	);
	const text = p.text();
	assert.match(text, /Moon\s+On\s+Says the moon's phase on a date\s+moon_phase\s*From the plugin moon · says it only reads/);
	assert.match(text, /From the plugin undeclared · acts outside the house · brings in outside text/);
	assert.match(text, /gone_tool\s+On\s+No plugin in bots.yaml gives it, so it is not offered\s+gone_tool\n/);
	assert.doesNotMatch(text, /From the plugin gone/);
	assert.doesNotMatch(text, /From the plugin[^\n]*Web reading/, "a core tool has no plugin line");
});

test("Setup tools: a tool with nothing to read is sent at once, the switch disabled and the row saying Turning on… while it goes, then the sentence of success", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const p = await toolPage(t, { post: async () => { await gate; return { ok: true }; } });
	const oc = p.row(toolRows()[0]);
	const e = event("click", oc, {});
	const done = fire(findAll(oc, (n) => n.tag === "input")[0], "click", e);
	assert.ok(e.defaultPrevented, "the click does not flip the switch itself");
	assert.deepEqual(p.posts, [{ path: "/api/personas/ops/tools", body: { tool: "oc", on: true, hash: "h".repeat(64) } }]);
	const during = p.row(toolRows()[0]);
	assert.equal(findAll(during, (n) => n.tag === "input")[0].attrs["aria-disabled"], "true");
	assert.match(pageText(during), /Turning on…/);
	release();
	await done;
	await settle(5);
	assert.match(pageText(p.row(toolRows()[0])), /Web reading is on for Ops from its next run\./);
	assert.ok(p.rec.renders.length >= 2, "rendered while it went and after");
});

test("Setup tools: a tool with a sentence opens the confirmation with the server's sentences verbatim, and only its button sends, with confirm", async (t) => {
	const p = await toolPage(t);
	const shell = toolRows()[1];
	p.click(shell);
	assert.deepEqual(p.posts, [], "nothing is sent by the click");
	assert.equal((await mod("late")).takeFocusNext(), "tool-q-shell", "focus moves to the confirmation's question");
	const row = p.row(shell);
	const box = findAll(row, (n) => n.attrs.class === "confirm")[0];
	assert.equal(box.attrs.role, "group");
	assert.equal(box.attrs["aria-label"], "Turn on Shell");
	const shown = findAll(box, (n) => n.tag === "p" && pageText(n).replace(/\s+/g, " ").trim() === SHELL_SENTENCE + ".");
	assert.equal(shown.length, 1, "the server's words, with the closing period the page adds");
	assert.equal(shown[0].attrs.class, undefined, "a warning is in the main colour, not muted");
	assert.deepEqual(findAll(shown[0], (n) => n.attrs.class === "mono").map((n) => pageText(n).trim()), ["shell"], "the tool's id is the mono word");
	const note = findAll(box, (n) => n.tag === "p" && pageText(n).includes("2 cards for Ops on Approvals will have to be asked for again."))[0];
	assert.equal(note.attrs.class, "muted", "a note stays muted");
	assert.ok(pageText(note).trim().endsWith("again."), "it already ends in a period, so none is added twice");
	const odd = { ...shell, warnings: ["gives Ops's shell the secret X: every command it runs can read it", "Ops can then ask for more!"], notes: [] };
	p.setup.toolUi["ops/shell"].confirm = false;
	p.click(odd);
	const texts = findAll(p.row(odd), (n) => n.attrs.class === "confirm")[0].kids.filter((k: Any) => k.tag === "p").map((k: Any) => pageText(k).trim());
	assert.deepEqual(texts.slice(1), ["Gives Ops's shell the secret X: every command it runs can read it.", "Ops can then ask for more!"], "upper-cased at the start, a period only where there is none");
	assert.match(uiCss(), /\.set-row \.tool-body \.confirm p \{ max-width: 560px; \}/);
	assert.match(pageText(box), /Turn on Shell for Ops\?/);
	const buttons = findAll(box, (n) => n.tag === "button");
	assert.deepEqual(buttons.map((b) => pageText(b).trim()), ["Turn on Shell", "Cancel"]);
	assert.match(String(buttons[0].attrs.class), /primary/);
	// Cancel gives focus back to the switch, and sends nothing.
	fire(buttons[1], "click");
	assert.equal((await mod("late")).takeFocusNext(), "tool-sw-shell");
	assert.deepEqual(p.posts, []);
	(await mod("late")).takeFocusNext();
	p.click(shell);
	await fire(findAll(findAll(p.row(shell), (n) => n.attrs.class === "confirm")[0], (n) => n.tag === "button")[0], "click");
	assert.deepEqual(p.posts, [{ path: "/api/personas/ops/tools", body: { tool: "shell", on: true, hash: "h".repeat(64), confirm: true } }]);
	assert.equal((await mod("late")).takeFocusNext(), "tool-sw-shell", "and back on the switch after the answer");
});

test("Setup tools: turning off a tool that has notes asks first; the success line for build says what happens to a queued and a running build", async (t) => {
	const p = await toolPage(t);
	const build = toolRows()[4];
	p.click(build);
	assert.deepEqual(p.posts, []);
	const box = findAll(p.row(build), (n) => n.attrs.class === "confirm")[0];
	assert.equal(box.attrs["aria-label"], "Turn off Code changes");
	assert.ok(pageText(box).includes("A build of Ops that is queued fails with a notice to you; one that is running finishes."));
	await fire(findAll(box, (n) => n.tag === "button")[0], "click");
	assert.equal((p.posts as Any[])[0].body.on, false);
	assert.match(pageText(p.row(build)), /Code changes is off for Ops\. A run going now can no longer call it\. A build that is queued fails with a notice; one that is running finishes\./);
});

test("Setup tools: a refusal shows the server's sentence in the row, once, and the setup is read again", async (t) => {
	const p = await toolPage(t, { post: () => ({ status: 409, json: { error: "Ops's setup changed while this page was open. The switches now show what it holds; try again." } }) });
	await p.setup.toolSend("ops", toolRows()[0], true, false);
	assert.equal(p.reads(), 1, "refetched");
	assert.notEqual(p.view()[0].attrs.class, "error-line", "no line at the section's top");
	const row = p.row(toolRows()[0]);
	const alerts = findAll(row, (n) => n.attrs.role === "alert");
	assert.equal(alerts.length, 1);
	assert.equal(pageText(alerts[0]).trim(), "Ops's setup changed while this page was open. The switches now show what it holds; try again.");
	assert.equal(findAll(row, (n) => n.tag === "input")[0].disabled, false, "the switch is usable again");
});

test("Setup tools: when Bots does not answer, the row recovers from Turning off… and says it cannot tell, once, with no raw fetch error", async (t) => {
	const p = await toolPage(t, { post: () => { throw new TypeError("Failed to fetch"); }, setup: () => { throw new TypeError("Failed to fetch"); } });
	await p.setup.toolSend("ops", toolRows()[0], true, false);
	const row = p.row(toolRows()[0]);
	const text = pageText(row);
	assert.doesNotMatch(text, /Turning/);
	assert.doesNotMatch(text, /Failed to fetch/);
	assert.equal(findAll(row, (n) => n.tag === "input")[0].disabled, false);
	assert.equal(text.split("Bots did not answer, so this page cannot tell whether Web reading changed. Reload the page to see.").length - 1, 1);
	assert.doesNotMatch(p.text().replace(text, ""), /Bots did not answer/, "and nowhere else on the page");
	assert.ok(p.rec.renders.length >= 2);
});

test("Setup tools: a 409 that carries sentences opens the row's confirmation after the reload, with no error line", async (t) => {
	const p = await toolPage(t, { post: () => ({ status: 409, json: { error: "Turning on Web reading needs your confirmation.", warnings: ["oc reads any public web page"], notes: [] } }) });
	await p.setup.toolSend("ops", toolRows()[0], true, false);
	const row = p.row({ ...toolRows()[0], warnings: ["oc reads any public web page"], confirm: true });
	assert.equal(findAll(row, (n) => n.attrs.class === "confirm").length, 1, "the panel is open");
	assert.equal(findAll(row, (n) => n.attrs.role === "alert").length, 0);
});

test("Setup tools: the label and the state with its line are labels of the switch, the confirmation and its buttons are not inside any", async (t) => {
	const p = await toolPage(t);
	const shell = toolRows()[1];
	p.click(shell);
	const row = p.row(shell);
	const labels = findAll(row, (n) => n.tag === "label");
	assert.equal(labels.length, 2);
	for (const l of labels) assert.equal(l.attrs.for, "tool-sw-shell");
	const key = labels.find((l) => l.attrs.class === "k")!;
	assert.equal(key.attrs.id, "tool-k-shell");
	assert.equal(pageText(key).trim(), "Shell");
	assert.ok(pageText(labels[1]).includes("Runs commands on this Mac in a sandbox") && pageText(labels[1]).includes("Off"));
	for (const l of labels) assert.equal(findAll(l, (n) => n.tag === "button" || n.attrs.class === "confirm" || n.attrs.class === "muted mono").length, 0, "nothing else toggles it");
	assert.ok(findAll(row, (n) => n.attrs.class === "confirm").length === 1);
	const css = between(uiCss(), ".set-row .tool-v {", ".copy {");
	// The checkbox is drawn as a switch the same in every browser: a track with a knob, green and the knob at the end when on, dimmed when it cannot change.
	assert.match(css, /\.set-row \.tool-v input\[type=checkbox\] \{[^}]*appearance: none[^}]*width: 44px; height: 26px/);
	assert.match(css, /input\[type=checkbox\]::before \{[^}]*border-radius: 50%/, "the knob");
	assert.match(css, /input\[type=checkbox\]:checked \{ background: var\(--ok\); \}/, "on is the green of on, in both schemes");
	assert.match(css, /input\[type=checkbox\]:checked::before \{ transform: translateX\(18px\); \}/, "and the knob moves, so on is not told by colour alone");
	assert.match(css, /input\[type=checkbox\]:disabled \{ opacity: \.45;/);
	assert.match(css, /input\[type=checkbox\]:focus-visible \{ outline: 2px solid var\(--focus\)/, "a keyboard focus ring");
	assert.match(css, /\.tool-body \.confirm \{[^}]*border-bottom: 0/);
	assert.match(uiCss(), /\.set-row \.acts a\.link[^{]*\{ color: var\(--fg\); \}/, "the Ask Admin link is in the main colour like the other row links");
});

test("Setup tools: one change at a time per persona, held until its reload is done, and the next POST carries the reloaded hash", async (t) => {
	let releasePost!: () => void;
	const postGate = new Promise<void>((r) => { releasePost = r; });
	let releaseLoad!: () => void;
	const loadGate = new Promise<void>((r) => { releaseLoad = r; });
	let posted = 0;
	let hold = null as { S: Any } | null;
	const p = await toolPage(t, {
		post: async () => { if (++posted === 1) await postGate; return { ok: true }; },
		setup: async () => { await loadGate; hold!.S.setup.ops.tools.hash = "n".repeat(64); return hold!.S.setup.ops; },
	});
	hold = p;
	const first = { ...toolRows()[0], tool: "check", label: "Mac checks" };
	const second = { ...toolRows()[0], tool: "kb_search", label: "Knowledge search" };
	p.click(first);
	assert.equal(p.posts.length, 1);
	const sw = findAll(p.row(second), (n) => n.tag === "input")[0];
	assert.equal(sw.attrs["aria-disabled"], "true", "the other switches say they wait");
	assert.notEqual(sw.attrs.disabled, true, "and stay in the tab order");
	p.click(second);
	releasePost();
	await settle(5);
	assert.equal(p.posts.length, 1, "the answer is in but the reload is not: still nothing sent");
	p.click(second);
	assert.equal(p.posts.length, 1);
	releaseLoad();
	await settle(5);
	p.click(second);
	await settle(5);
	assert.equal(p.posts.length, 2);
	assert.equal(p.posts[1].body.hash, "n".repeat(64), "carries the hash of the reload");
});

test("Setup tools: an open panel is named, described and controlled, and leaves with the state it was opened for", async (t) => {
	const p = await toolPage(t);
	const shell = toolRows()[1];
	p.click(shell);
	const row = p.row(shell);
	const sw = findAll(row, (n) => n.tag === "input")[0];
	const box = findAll(row, (n) => n.attrs.class === "confirm")[0];
	assert.equal(sw.attrs["aria-expanded"], "true");
	assert.equal(sw.attrs["aria-controls"], box.attrs.id);
	const q = findAll(box, (n) => n.attrs.id === "tool-q-shell")[0];
	assert.equal(q.attrs.tabindex, "-1");
	const ids = String(box.attrs["aria-describedby"]).split(" ");
	assert.equal(ids.length, 2, "the warning and the note");
	for (const id of ids) assert.equal(findAll(box, (n) => n.attrs.id === id).length, 1);
	const closed = findAll(p.row({ ...shell, on: true }), (n) => n.attrs.class === "confirm");
	assert.equal(closed.length, 0, "the row flipped under the panel: it is gone");
	assert.equal(findAll(p.row(shell), (n) => n.tag === "input")[0].attrs["aria-expanded"], "true");
});

test("Setup tools: Admin's page has no switch and says its tools are fixed; a persona whose setup cannot be read says why", async (t) => {
	const p = await toolPage(t);
	const S = p.S.setup;
	S.ops.tools = { hash: null, always: [], rows: [], by_admin: [], fixed_note: "Admin's tools are fixed: it reads the personas and proposes changes for you to approve." };
	assert.equal(p.switches().length, 0);
	assert.match(p.text(), /Tools\s+Admin's tools are fixed: it reads the personas and proposes changes for you to approve\./);
	S.ops.tools = { hash: null, always: [], rows: [], by_admin: [], blocked: "Ops's setup does not load now: unknown key nope. Ask Admin." };
	assert.equal(p.switches().length, 0);
	assert.match(p.text(), /Ops's setup does not load now/);
});

test("Setup: the page note says the tools are turned on and off here, and the tools section is wired in with the old row as the fallback", async (t) => {
	const { S, view } = await setupPage(t, { mcp_deferred: true });
	assert.match(pageText(view()), /Its schedule, limits, instructions and tools are changed here, and the session and skill actions work here too; for anything else, ask admin\./);
	assert.match(pageText(view("tools")), /Tools\s+Memory, skills, files and messages\s+Finds its MCP tools with a search/, "no tools block from the server: the old row");
	S.setup.ops.tools = { hash: "h", always: [], by_admin: [], rows: toolRows() };
	assert.ok(findAll(view("tools"), (n) => n.attrs.id === "tool-sw-oc").length === 1, "with the block, the switches");
	const setupSrc = uiFile("js/setup.js");
	const code = between(setupSrc, "const TOOL_GROUP", "// Full view, like a task");
	assert.ok(!/Studio|Alex/.test(code), "wording for any owner");
	assert.ok(!/<h[1-6]|"h[1-6]"/.test(code), "no heading of its own inside What it can use");
	assert.ok(!/\w\.attrs\b/.test(code), "the page reads no node internals: only the test's fake elements have .attrs");
	assert.match(uiCss(), /\.set-row \.tool-v input\[type=checkbox\]:checked \{ background: var\(--ok\); \}/, "an On switch is told from Off by colour in both schemes, not by the text colour");
});

test("Setup: a tool that is on and cannot run on this computer says so under its row, only when the row carries the reason", async (t) => {
	const p = await toolPage(t);
	const row = toolRows()[3];
	assert.doesNotMatch(pageText(p.row({ ...row, can: true })), /cannot run here/);
	assert.match(pageText(p.row({ ...row, can: true, unavailable: "no container runtime" })), /On, but it cannot run here: no container runtime/);
});

test("the token has one setter: nothing else in the page assigns it", async () => {
	const { uiParts } = await import("./ui-source.ts");
	const script = uiParts().js.map(uiFile).join("\n").replace("function setToken(v) { token = v; }", "").replace('let token = "";', "");
	assert.deepEqual(script.match(/(?<![\w.$])token\s*=(?!=)/g) ?? [], []);
	assert.ok(uiFile("js/net.js").includes("function setToken(v) { token = v; }"));
});

test("Setup: leaving the page's confirms, danger zone and skills behave as the page promises", async (t) => {
	const { page, S, view, rec } = await setupPage(t, {
		delete: { allowed: true, why: "", loses: {} },
		skills: [{ name: "digest", summary: "s", state: "active", reads: 1, last_read: null, body: "b" }, { name: "old", summary: "o", state: "archived", reads: 0, last_read: null }],
		session: "continuous",
	}, { session: { mode: "continuous", conv: 1, tokens: 100, window: 1000, compact_at: 800 } });
	S.skills.ops = S.setup.ops.skills;
	const v = view();
	const text = pageText(v);
	assert.doesNotMatch(text, /Details/, "no Details panel");
	assert.ok(text.includes("Compact now") && text.includes("New session"), "Overview's Now card carries the session actions");
	assert.ok(!text.includes("When it runs") && !text.includes("Skill: digest"), "the schedules and the skills are tabs of their own");
	assert.match(pageText(view("schedule")), /When it runs/);
	// Restore on an archived skill, Delete (with its confirm) on an active one.
	const press = (label: string) => findAll(view("knowledge"), (n) => n.tag === "button" && pageText(n).trim() === label)[0];
	page.on("POST", /\/skills\/old\/restore$/, () => ({ ok: true }));
	page.on("DELETE", /\/skills\/digest$/, () => ({ ok: true }));
	await fire(press("Restore"), "click", event("click", press("Restore"), {}));
	assert.ok(page.calls.some((c) => c.path === "/api/personas/ops/skills/old/restore"), "skills keep Restore");
	fire(press("Delete"), "click");
	assert.equal(findAll(view("knowledge"), (n) => n.attrs.class === "confirm").length, 1, "Delete asks first");
	await fire(press("Delete skill"), "click", event("click", press("Delete skill"), {}));
	assert.ok(page.calls.some((c) => c.method === "DELETE" && c.path === "/api/personas/ops/skills/digest"), "skills keep Delete");
	assert.ok(rec.renders.length >= 1);
	// An archived skill's text is fetched when its block opens.
	page.on("GET", "/api/personas/ops/skills/old", () => ({ body: "archived text" }));
	const block = findAll(view("knowledge"), (n) => n.tag === "details" && /Skill: old/.test(pageText(n.kids[0])))[0];
	block.attrs.open = true;
	await fire(block, "toggle", event("toggle", block, {}));
	await settle(3);
	assert.ok(page.calls.some((c) => c.path === "/api/personas/ops/skills/old"), "an archived skill's text is fetched when its block opens");
});

test("the setup page has a danger zone that is only offered when the API allows it, and the dialog needs the id typed", async (t) => {
	const { page, S, view } = await setupPage(t, { delete: { allowed: true, why: "", loses: {} } });
	const has = (v: Any) => findAll(v, (n) => n.attrs.class === "set-danger").length;
	assert.equal(has(view()), 1);
	S.setup.ops.delete = { allowed: false, why: "Ops is running now" };
	assert.match(pageText(view()), /Ops is running now\./, "a running persona says why");
	S.setup.ops.delete = { allowed: false, why: "It is the admin" };
	assert.equal(has(view()), 0, "no danger zone for a persona the runtime refuses, the admin among them");
	S.setup.ops.delete = { allowed: true, why: "", loses: {} };
	fire(findAll(view(), (n) => n.tag === "button" && /^Delete Ops/.test(pageText(n).trim()))[0], "click");
	const dialog = () => findAll(view(), (n) => n.attrs.class === "tk-modal")[0];
	assert.ok(dialog(), "the dialog opens");
	const go = () => findAll(dialog(), (n) => n.tag === "button" && pageText(n).trim() === "Delete Ops")[0];
	assert.equal(go().disabled, true, "the button waits for the typed id");
	fire(findAll(dialog(), (n) => n.tag === "input")[0], "input", event("input", null, { target: { value: "ops" } }));
	assert.equal(go().disabled, false);
	for (const p of ["/api/status", "/api/approvals", "/api/runs?date=" + (await mod("time")).today(), "/api/messages?limit=500"]) page.on("GET", p, () => ({ running: [], pending: [], approvals: [], runs: [], messages: [] }));
	page.on("GET", "/api/personas", () => ({ personas: [] }));
	page.on("DELETE", "/api/personas/ops", () => ({ ok: true }));
	page.on("GET", "/api/personas/ops/setup", () => ({}));   // the refresh while the hash is still on the Setup page
	await fire(go(), "click");
	const del = page.calls.find((c) => c.method === "DELETE")!;
	assert.deepEqual(del.body, { confirm: "ops" }, "the call carries the id as confirm");
	assert.equal(page.location.hash, "#/", "after success, home");
});

test("Setup: the corrections record is one read-only disclosure after the skills, with the persona's verdicts attributed, bots' marks plain and no buttons; none says so", async (t) => {
	const { S, setupView, at: atTab } = await setupPage(t);
	atTab("knowledge");
	const at = "2026-11-12T10:00:00.000Z";
	const problems = [
		{ id: "p1", text: "The digest left out weekend items", at, model: "m1", state: "came back", quiet: null, attempts: [
			{ id: "p1.1", n: 1, at, run: "R", model: "m1", change: { tool: "bots_skill_save", skill: "digest", action: "updated" }, why: "Step 1 skipped the weekend folder", expect: "Monday has Saturday and Sunday", outcomes: [{ at, result: "helped", by: "ops", seen: "Looked fine", model: "m1" }, { at, result: "came back", by: "bots", seen: "x", model: "m1" }] },
			{ id: "p1.2", n: 2, at, run: "R", model: "m2", change: { tool: "bots_remember", line: "Weekend feeds are in work/feeds/weekend" }, why: "It moved", expect: "Weekend items appear", outcomes: [{ at, result: "later not right", by: "bots", seen: "s", model: "m2" }] },
		] },
		{ id: "p2", text: "Replies were long", at, model: "m2", state: "waiting", quiet: at, attempts: [{ id: "p2.1", n: 1, at, run: "R", model: "m2", change: { tool: "bots_skill_save", skill: "short", action: "created" }, why: "w", expect: "e", outcomes: [{ at, result: "did not help", by: "ops", seen: "Still long", model: "m2" }] },
			{ id: "p2.2", n: 2, at, run: "R", model: "m2", change: { tool: "bots_remember", line: "short" }, why: "w", expect: "e", outcomes: [] }] },
	];
	const render = (list: unknown) => { S.setup = { ops: setupOf({ model: "m2", problems: list }) }; return setupView("ops"); };
	const view = render(problems);
	const t2 = pageText(view);
	assert.match(t2, /Corrections\s+2 recorded: 1 came back, 1 no sign since/);
	assert.match(t2, /The digest left out weekend items\s+p1/);
	assert.match(t2, /Came back/);
	assert.match(t2, /Changed skill digest · under m1/, "the model shows when it is not the current one");
	assert.match(t2, /Added a memory line: Weekend feeds are in work\/feeds\/weekend(?! · under)/, "and not when it is");
	assert.match(t2, /Why: Step 1 skipped the weekend folder/);
	assert.match(t2, /Expected: Monday has Saturday and Sunday/);
	assert.match(t2, /it says: helped — Looked fine/);
	assert.match(t2, /came back \(its fix for a later Not right named this problem\)/);
	assert.equal(t2.match(/No outcome yet/g)?.length, 1, "only the attempt with nothing of any kind; an evidence line stands alone");
	assert.match(t2, /Nov 12 · a later reply that used this skill was marked Not right \(not counted: it may be about something else\)/);
	assert.match(t2, /No sign of it since Nov 12/);
	assert.match(t2, /it says: did not help — Still long/);
	assert.equal(findAll(view, (n) => n.tag === "details" && pageText(n.kids[0]).startsWith("Corrections")).length, 1, "one disclosure for the whole record");
	const record = findAll(view, (n) => n.attrs.class === "problems")[0];
	assert.equal(findAll(record, (n) => n.tag === "button" || n.tag === "details").length, 0, "no buttons and no box inside the box");
	assert.match(pageText(render([])), /Corrections\s+None recorded yet\.\s+When it fixes something you marked Not right, it records what went wrong/);
	assert.match(pageText(render(undefined)), /Corrections\s+None recorded yet/, "a setup from an older server");
});

// Escape on a Setup page: what the handler's old clauses did, now one function beside the state it closes.
async function escapePage(t: Parameters<typeof startPage>[0], view: string, init: { confirmNew?: string; confirmSkill?: string; delDraft?: { id: string; text: string; busy: boolean; err: string } } = {}) {
	const started = await startPage(t);
	const { S } = await mod("state");
	const setup = await mod("setup");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.setup = { ops: setupOf({ delete: { allowed: true, why: "", loses: {} } }) };
	S.connInfo = { local: true, invalid: {} };
	started.page.location.hash = view === "setup" ? "#/p/ops/setup" : "#/";
	setup.resetForTest(init);
	const dialog = () => findAll(setup.setupView("ops"), (n) => n.attrs.class === "tk-modal").length;
	return { ...started, setup, dialog, press: () => setup.escapeSetup() };
}

test("Escape on a Setup page closes an open session or skill confirm and says so", async (t) => {
	const a = await escapePage(t, "setup", { confirmNew: "ops" });
	assert.equal(a.press(), true);
	assert.equal(a.rec.renders.length, 1);
	assert.equal(a.press(), false, "the confirm is closed");
	const b = await escapePage(t, "setup", { confirmSkill: "ops/x" });
	assert.equal(b.press(), true);
	assert.equal(b.press(), false);
});

test("Escape on a Setup page closes a tool switch's confirm and puts the focus back on the switch", async (t) => {
	const a = await escapePage(t, "setup");
	a.setup.toolUi["ops/shell"] = { confirm: true };
	a.setup.toolUi["other/oc"] = { confirm: true };
	assert.equal(a.press(), true);
	assert.equal(a.setup.toolUi["ops/shell"].confirm, false);
	assert.equal(a.setup.toolUi["other/oc"].confirm, true, "only the persona on screen");
	assert.equal((await mod("late")).takeFocusNext(), "tool-sw-shell");
});

test("Escape closes a delete dialog that is not busy, and leaves one with a request in flight", async (t) => {
	const a = await escapePage(t, "home", { delDraft: { id: "ops", text: "", busy: false, err: "" } });
	assert.equal(a.dialog(), 1, "the dialog is up");
	assert.equal(a.press(), true);
	assert.equal(a.dialog(), 0);
	const b = await escapePage(t, "setup", { delDraft: { id: "ops", text: "", busy: true, err: "" } });
	assert.equal(b.press(), false);
	assert.equal(b.dialog(), 1, "a delete in flight stays");
	assert.equal(b.rec.renders.length, 0);
	assert.equal((await escapePage(t, "setup")).press(), false, "nothing open: the key is not taken");
});

test("Escape closes one thing at a time: a session confirm before a tool confirm, and confirms before a delete dialog", async (t) => {
	const a = await escapePage(t, "setup", { confirmNew: "ops" });
	a.setup.toolUi["ops/shell"] = { confirm: true };
	assert.equal(a.press(), true);
	assert.equal(a.setup.toolUi["ops/shell"].confirm, true, "the tool confirm is left for the next Escape");
	assert.equal(a.press(), true);
	assert.equal(a.setup.toolUi["ops/shell"].confirm, false);
	const b = await escapePage(t, "setup", { confirmSkill: "ops/x", delDraft: { id: "ops", text: "", busy: false, err: "" } });
	assert.equal(b.press(), true);
	assert.equal(b.dialog(), 1, "the delete dialog stays while a confirm was closed");
	assert.equal(b.press(), true);
	assert.equal(b.dialog(), 0);
});

test("Activity: a tool the owner turned on or off is an item that says so, with the label and the id", async (t) => {
	const { page, timers, S } = await (async () => { const s = await startPage(t); return { ...s, S: (await mod("state")).S }; })();
	const { feedView } = await mod("feed");
	const { onEvent } = await mod("events");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	S.feed = [
		{ id: "tools_1", kind: "tools", persona: "ops", tool: "oc", label: "Web reading", action: "on", created: "2026-11-17T10:00:00Z" },
		{ kind: "tools", persona: "ops", tool: "shell", label: "Shell", action: "off" },
	];
	const text = pageText(feedView());
	assert.match(text, /You turned on Web reading \(\s*oc\s*\) for\s+Ops/);
	assert.match(text, /You turned off Shell/);
	// The feed refreshes on the event that follows a write, and the setup on a problem change.
	page.on("GET", /^\/api\//, () => ({ messages: [], personas: [], running: [], pending: [], skills: [], archived: [] }));
	page.on("POST", /^\/api\/personas\/ops\/read$/, () => ({ ok: true }));
	page.location.hash = "#/feed";
	onEvent({ source: "bots", type: "personas.changed" });
	await timers.run();
	assert.ok(page.calls.some((c) => c.path === "/api/feed"), "the feed refreshes on the event that follows a write");
	page.calls.length = 0;
	page.location.hash = "#/p/ops/setup";
	onEvent({ source: "bots", type: "problem.changed" });
	await timers.run();
	assert.ok(page.calls.some((c) => c.path === "/api/personas/ops/skills"), "the page reloads the setup and skills on problem.changed, as for a skill");
	page.calls.length = 0;
	page.location.hash = "#/p/ops";
	onEvent({ source: "bots", type: "problem.changed" });
	await timers.run();
	assert.ok(!page.calls.some((c) => c.path.includes("/skills")), "the chat page does not load skills");
	void wrap;
});

test("Details is gone: the persona's bar links to Setup, which carries Now, the session actions and the skill actions", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { personaView } = await mod("chat");
	const { uiSource } = await import("./ui-source.ts");
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona()];
	const view = personaView("ops");
	const links = findAll(view.bar, (n) => n.tag === "a" && n.attrs.href === "#/p/ops/setup");
	assert.deepEqual(links.map((l) => pageText(l).trim()), ["Setup"], "the bar links to Setup");
	assert.doesNotMatch(uiSource(), /barOpen|bar-panel|"Details"/, "no Details panel left");
	// The chat page does not load the skills: only the Setup page does.
	assert.doesNotMatch(uiFile("js/chat.js"), /loadSkills/);
});

test("Setup: its tabs are addresses, an unknown one is Overview, and the tab row marks the one open", async (t) => {
	const { page, view } = await setupPage(t, {}, { schedules: [], schedule_errors: ["bad cron"] });
	const { route } = await mod("router");
	for (const tab of ["schedule", "tools", "knowledge"]) {
		page.location.hash = "#/p/ops/setup/" + tab;
		assert.deepEqual(route(), { view: "setup", id: "ops", tab });
	}
	page.location.hash = "#/p/ops/setup/nowhere";
	assert.deepEqual(route(), { view: "setup", id: "ops", tab: "overview" });
	const tabs = findAll(view("tools"), (n) => n.tag === "a" && /\bset-tab\b/.test(String(n.attrs.class ?? "")));
	assert.deepEqual(tabs.map((a) => [a.attrs.href, pageText(a).trim()]), [["#/p/ops/setup", "Overview"], ["#/p/ops/setup/schedule", "Schedule"], ["#/p/ops/setup/tools", "Tools"], ["#/p/ops/setup/knowledge", "Knowledge"]]);
	assert.deepEqual(tabs.map((a) => a.attrs["aria-current"] ?? null), [null, null, "page", null]);
	assert.equal(findAll(tabs[1], (n) => n.attrs["aria-label"] === "not firing").length, 1, "a schedule that does not fire marks its tab");
});

// ---- the Setup page's own forms: schedule, limits, instructions ----
const EDIT = { hash: "e".repeat(64), schedule: ["45 6 * * *"], runs_per_hour: null, turns: 30, timeout: "25m", session: "fresh", instructions: "You are Ops.\n", defaults: { runs_per_hour: 15, turns: 40, timeout_secs: 900 } };

async function editPage(t: Parameters<typeof startPage>[0], edit: Record<string, unknown> = EDIT, post: (body: Any) => unknown = () => ({ ok: true })) {
	const p = await setupPage(t, { edit, instructions: "You are Ops." }, { bots: { tools: [], runs_per_hour: 15, turns: 30, timeout_secs: 1500, workers: null } });
	const posts: Any[] = [];
	p.page.on("POST", "/api/personas/ops/settings", (c) => { posts.push(c.body); return post(c.body); });
	p.page.on("GET", "/api/personas/ops/setup", () => p.S.setup.ops);
	p.page.on("GET", "/api/personas", () => ({ personas: p.S.personas }));
	const button = (v: Any, label: string) => findAll(v, (n) => n.tag === "button" && (pageText(n).trim() === label || n.attrs["aria-label"] === label))[0];
	return { ...p, posts, button };
}

test("Setup edit: limits open in place with the file's values and the house defaults as hints; only what changed is sent, with the hash", async (t) => {
	const p = await editPage(t);
	const { editUi, saveEdit } = await mod("setup");
	fire(p.button(p.view(), "Edit limits"), "click");
	assert.deepEqual(editUi.ops.form, { runs_per_hour: "", turns: "30", timeout: "25m", session: "fresh" });
	const form = pageText(p.view());
	assert.match(form, /The house uses 15\./);
	assert.match(form, /Like 90s, 25m or 2h\. The house uses 15 minutes\./);
	editUi.ops.form.turns = "60";
	editUi.ops.form.session = "continuous";
	await saveEdit("ops");
	await settle(5);
	assert.deepEqual(p.posts, [{ hash: "e".repeat(64), set: { turns: 60, session: "continuous" } }]);
	assert.equal(editUi.ops.open, "", "the form closes on success");
	assert.match(pageText(p.view()), /Saved\. It applies from Ops’s next run\./);
});

test("Setup edit: a bad value is said in the form and nothing is sent; nothing changed closes the form without a request", async (t) => {
	const p = await editPage(t);
	const { editUi, openEdit, saveEdit, editChanges } = await mod("setup");
	openEdit("ops", "limits");
	editUi.ops.form.timeout = "25 minutes";
	await saveEdit("ops");
	assert.match(pageText(p.view()), /The longest run is a number and a unit: 90s, 25m or 2h\./);
	editUi.ops.form.timeout = "25m";
	editUi.ops.form.turns = "0";
	assert.equal(editChanges(EDIT, "limits", editUi.ops.form), "Tool rounds must be a whole number of 1 or more.");
	editUi.ops.form.turns = "30";
	await saveEdit("ops");
	assert.deepEqual(p.posts, [], "nothing changed, nothing sent");
	assert.equal(editUi.ops.open, "");
	assert.equal(editChanges(EDIT, "instructions", { instructions: "  \n" }), "The instructions cannot be empty: they are what it is told it is.");
});

test("Setup edit: the schedule is one cron line per line, blank lines dropped; empty sends an empty list", async (t) => {
	const p = await editPage(t);
	const { editUi, openEdit, saveEdit } = await mod("setup");
	assert.ok(p.button(p.view("schedule"), "Edit when it runs"), "the When it runs card has Edit");
	openEdit("ops", "schedule");
	assert.equal(editUi.ops.form.schedule, "45 6 * * *");
	editUi.ops.form.schedule = "45 6 * * *\n\n  0   9 * * 1-5 \n";
	await saveEdit("ops");
	openEdit("ops", "schedule");
	editUi.ops.form.schedule = "";
	await saveEdit("ops");
	assert.deepEqual(p.posts.map((b: Any) => b.set), [{ schedule: ["45 6 * * *", "0 9 * * 1-5"] }, { schedule: [] }]);
});

test("Setup edit: instructions are edited in a text box and the server's refusal is shown in the form, which stays open", async (t) => {
	const p = await editPage(t, EDIT, () => ({ status: 409, json: { error: "Ops's setup changed while this page was open. The page now shows what it holds; try again." } }));
	const { editUi, saveEdit } = await mod("setup");
	fire(p.button(p.view("knowledge"), "Edit instructions"), "click");
	assert.equal(findAll(p.view("knowledge"), (n) => n.tag === "textarea" && n.attrs.id === "setup-edit-instructions").length, 1);
	editUi.ops.form.instructions = "You are Ops. Be brief.";
	await saveEdit("ops");
	await settle(5);
	assert.deepEqual(p.posts.at(-1), { hash: "e".repeat(64), set: { instructions: "You are Ops. Be brief." } });
	assert.equal(editUi.ops.open, "instructions", "a refusal keeps the text");
	assert.match(pageText(p.view("knowledge")), /changed while this page was open/);
});

test("Setup edit: no Edit for a persona the server marks blocked (Admin), and its reason is the page's note", async (t) => {
	const p = await editPage(t, { ...EDIT, hash: null, blocked: "Admin's setup is changed by hand in its persona.md, since it is the one that approves changes." });
	const v = p.view();
	assert.equal(p.button(v, "Edit limits"), undefined);
	assert.equal(p.button(p.view("knowledge"), "Edit instructions"), undefined);
	assert.match(pageText(v), /Admin's setup is changed by hand in its persona\.md/);
});

test("Setup tools: a tool a long conversation keeps off offers Start each run fresh, which saves the conversation setting and reads the setup back", async (t) => {
	const p = await toolPage(t);
	const why = "It keeps one conversation from run to run, and the browser needs a fresh start every run, so a page cannot stay in its conversation. Ask Admin to make it start each run fresh first.";
	const browser = { ...toolRows()[2], why };
	const sent: Any[] = [];
	p.page.on("POST", "/api/personas/ops/settings", (c) => { sent.push(c.body); return { ok: true }; });
	// Without the persona.md hash the page cannot save it: the server's sentence stays whole, and no button.
	assert.equal(p.setup.canGoFresh("ops", browser), false);
	assert.match(pageText(p.row(browser)), /Ask Admin to make it start each run fresh first\./);
	p.S.setup.ops.edit = { hash: "e".repeat(64), session: "continuous", schedule: [], instructions: "x" };
	assert.equal(p.setup.canGoFresh("ops", browser), true);
	const row = p.row(browser);
	assert.doesNotMatch(pageText(row), /Ask Admin/, "the button stands in for asking Admin");
	assert.match(pageText(row), /needs a fresh start every run, so a page cannot stay in its conversation\./);
	const go = findAll(row, (n) => n.tag === "button" && n.attrs.id === "tool-fresh-browser");
	assert.equal(go.length, 1);
	assert.equal(p.setup.canGoFresh("ops", { ...browser, why: "Finish its tasks first." }), false, "only for the conversation reason");
	assert.equal(p.setup.canGoFresh("ops", { ...browser, can: true }), false, "not on a switch that can change");
	fire(go[0], "click");
	await settle(6);
	assert.deepEqual(sent, [{ hash: "e".repeat(64), set: { session: "fresh" } }]);
	assert.ok(p.reads() >= 1, "the setup is read back");
	assert.match(pageText(p.row(browser)), /Ops now starts each run fresh, so Browser can be turned on\./);
	assert.equal((await mod("late")).takeFocusNext(), "tool-sw-browser", "the focus goes to the switch it opened");
});

test("Knowledge: a persona whose notes can be held has a Keep its notes switch that posts the flip; one whose notes never are has none", async (t) => {
	const { page, view, S } = await setupPage(t, { keep_notes: { applies: true, on: false } });
	let v = view("knowledge");
	assert.match(pageText(v), /Keep its notes[\s\S]*wait for you on Approvals/);
	page.on("POST", "/api/personas/ops/keep-notes", () => ({ on: true }));
	page.on("GET", "/api/personas/ops/setup", () => setupOf({ keep_notes: { applies: true, on: true } }));
	fire(findAll(v, (n) => n.attrs.id === "keep-notes-sw")[0], "click", { preventDefault() {} });
	for (let i = 0; i < 20 && !page.calls.some((c) => c.method === "POST"); i++) await settle();
	assert.deepEqual(page.calls.find((c) => c.method === "POST")!.body, { on: true });
	for (let i = 0; i < 20 && !(S.setup.ops as Any).keep_notes.on; i++) await settle();
	v = view("knowledge");
	assert.match(pageText(v), /Each one is in Activity, where Undo takes it out/);
	S.setup = { ops: setupOf({ keep_notes: { applies: false, on: false } }) };
	assert.doesNotMatch(pageText(view("knowledge")), /Keep its notes/);
});
