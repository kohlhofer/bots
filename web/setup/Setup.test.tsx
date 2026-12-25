// A persona's Setup page (moved from test/ui-setup.test.ts): its tabs, the tool switches, where its shell works, the apps it holds, its own forms,
// skills, corrections, the danger zone and Escape, over the real legacy controller and the React page, driven as the owner drives it.
import fs from "node:fs";
import { act } from "react";
import { expect, test } from "vitest";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";
import { persona, settle, startPage } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
/** A page source of this folder, read as text, for what cannot be a behaviour test. */
const source = (f: string) => fs.readFileSync(new URL("./" + f, import.meta.url), "utf8");
const setupOf = (over: Record<string, unknown> = {}) => ({ session: "fresh", connections: [], mcp: [], skills: [], instructions: "", memory: "", jobs: [], reflect: "off", delete: null, ...over });

/** Ops's Setup page: GET setup, skills and connections answer with what S holds, so a reload shows what the test put there. */
async function setupPage(over: Record<string, unknown> = {}, p: Record<string, unknown> = {}) {
	const s = await startPage();
	const S = s.S;
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ id: "admin", name: "Admin" }), persona(p)];
	S.setup = { ops: setupOf(over) };
	S.connInfo = { local: true, here: true, invalid: {} };
	S.connections = [];
	s.on("GET", "/api/personas/ops/setup", () => S.setup.ops);
	s.on("GET", "/api/personas/ops/skills", () => ({ skills: S.skills?.ops ?? S.setup.ops.skills ?? [], archived: [] }));
	s.on("GET", "/api/connections", () => ({ connections: S.connections, invalid: S.connInfo.invalid, local: S.connInfo.local, here: S.connInfo.here, version: "v1", writable: true }));
	s.on("GET", "/api/personas", () => ({ personas: S.personas, owner: S.owner }));
	const at = (tab = "overview") => s.at("#/p/ops/setup" + (tab === "overview" ? "" : "/" + tab));
	/** The page drawn at a tab, as the old view(tab) gave it. */
	const view = async (tab = "overview") => { at(tab); await s.draw(); return s.root; };
	const text = () => pageText(s.root);
	const button = (label: string, root: Node = s.root) => findAll(root, (n) => n.tag === "button" && (pageText(n).trim() === label || n.attrs["aria-label"] === label))[0];
	const focused = () => (document.activeElement as HTMLElement | null)?.id ?? "";
	const late = await s.mod("late");
	const escape = () => { let out = false; act(() => { out = late.escapePage(); }); return out; };
	return { ...s, S, at, view, text, button, focused, escape };
}

// ---- tabs, the browser, apps and MCP tools ----

test("Setup: the page of a persona that holds an app renders, with the app's row", async () => {
	const s = await setupPage({
		connections: [{ connection: "gh", operation: "list", write: false }, { connection: "gh", operation: "post", write: true }],
		tools: { hash: "h", always: [], by_admin: [{ group: "connections", tools: ["connection_call"] }], rows: [{ tool: "oc", label: "Web reading", line: "Searches the web and reads pages as text", on: true, can: true, warnings: [], notes: [], confirm: false }] },
	});
	s.S.connections = [{ name: "gh", type: "api", auth: "bearer", status: "not_set", slots: [{ slot: "secret", set: false }], host: "api.example.com", held_by: [] }];
	const v = await s.view("tools");
	const text = pageText(v);
	expect(text).toMatch(/Connection\s+gh/);
	expect(text).toMatch(/Web reading[\s\S]*Searches the web and reads pages as text/);
	expect(text).toMatch(/Set by .*Apps are given by .* on a card you approve, so they have no switch here\./);
	expect(text).toMatch(/Not set/);
	expect(text).toMatch(/Reads: list/);
	expect(text).toMatch(/Asks you first: post/);
	expect(findAll(v, (n) => n.tag === "a" && n.attrs.href === "#/settings/apps" && pageText(n).trim() === "MCP & APIs").length).toBeGreaterThanOrEqual(1);
});

test("Setup: one row per held connection with the Apps words, its reads and asks-first operations, Connect only where consent can start, and no window opened", async () => {
	const s = await setupPage({ connections: [{ connection: "cal", operation: "list", write: false }, { connection: "broken", operation: "x", write: false }] });
	s.S.connections = [{ name: "cal", type: "api", auth: "oauth2_code", status: "needs_connect", connect: "home", slots: [], host: "h", held_by: [] }];
	s.S.connInfo = { local: false, invalid: { broken: "bad definition" } };
	const connects = async () => findAll(await s.view("tools"), (n) => n.tag === "button" && pageText(n).trim() === "Connect").length;
	const away = pageText(await s.view("tools"));
	expect(away).toMatch(/Invalid: bad definition/);
	expect(away).toMatch(/Connect from the computer bots runs on/);
	expect(await connects()).toBe(0);
	s.S.connInfo = { local: true, invalid: {} };
	expect(await connects()).toBe(1);
	s.S.connInfo = { local: false, here: true, invalid: {} };
	expect(await connects(), "and on the owner's tailnet device").toBe(1);
	s.S.connections = [{ ...s.S.connections[0], connect: "studio" }];
	expect(await connects(), "a redirect the definition pins to this computer connects from the tailnet too, pasted back").toBe(1);
	s.S.connInfo = { local: false, here: false, invalid: {} };
	expect(await connects(), "but not from elsewhere").toBe(0);
	for (const f of ["Setup.tsx", "Tools.tsx", "../apps/Apps.tsx", "../apps/actions.ts"]) expect(source(f)).not.toMatch(/window\.open\(/);
});

test("Setup: a persona that holds the browser gets one row, Ready or Not ready with the sentence; one that does not gets none", async () => {
	const s = await setupPage({}, { bots: { tools: ["browser"], runs_per_hour: 6, turns: 20, timeout_secs: 600, workers: null } });
	const draw = async (browser: unknown) => { s.S.setup = { ops: setupOf(browser ? { browser } : {}) }; return s.view("tools"); };
	const ready = await draw({ state: "ready" });
	expect(pageText(ready)).toMatch(/Browser\s+Ready/);
	expect(findAll(ready, (n) => n.attrs.class === "tone-ok" && n.kids.some((k: Any) => k.text === "Ready")).length).toBe(1);
	const not = pageText(await draw({ state: "not_ready", why: "Run `container system start` in Terminal." }));
	expect(not).toMatch(/Browser\s+Not ready/);
	expect(not).toContain("Run `container system start` in Terminal.");
	expect(pageText(await draw({ state: "checking" }))).toMatch(/Browser\s+Checking/);
	expect(pageText(await draw(undefined))).not.toMatch(/Browser/);
	const checked = pageText(await draw({ state: "ready", check: { model: "Thinklite-27B", level: "xhigh" } }));
	expect(checked).toContain("Steps that could send or change something are checked by Thinklite-27B (thinking xhigh), the model every bot uses. It reads your words, the persona.md and the step as the browser read it: the control's label, the form's fields and where it goes, never the rest of the page.");
	expect(pageText(await draw({ state: "not_ready", why: "x", check: { model: "m", level: "l" } }))).not.toContain("are checked by");
});

test("Setup: the MCP tools are one closed disclosure per server, with the counts in its summary, not a row per tool", async () => {
	const s = await setupPage({ mcp: [
		{ entry: "gh/list_issues", gated: false }, { entry: "gh/post_comment", gated: true },
		{ entry: "gh/search_*", gated: false, matches: [{ tool: "search_code", gated: false }] },
		{ entry: "notes/read", gated: false },
	] });
	const v = await s.view("tools");
	const blocks = findAll(v, (n) => n.tag === "details" && /^MCP tools: /.test(pageText(n.kids[0])));
	expect(blocks.map((b) => pageText(b.kids[0]).replace(/\s+/g, " ").trim())).toEqual(["MCP tools: gh 2 tools · 1 read only, 1 ask you first · 1 pattern", "MCP tools: notes 1 tool · read only"]);
	expect(blocks.map((b) => !!b.open)).toEqual([false, false]);
	expect(pageText(blocks[0])).toMatch(/search_\*\s+Any tool the server adds later asks you first, unless you started the run\. Matches now:\s+search_code: reads only/);
	expect(pageText(v)).not.toMatch(/MCP tool\s+list_issues/);
});

test("Setup: its tabs are addresses, an unknown one is Overview, and the tab row marks the one open", async () => {
	const s = await setupPage({}, { schedules: [], schedule_errors: ["bad cron"] });
	const { route } = await s.mod("router");
	for (const tab of ["schedule", "tools", "knowledge"]) {
		s.at(tab);
		expect(route()).toEqual({ view: "setup", id: "ops", tab });
	}
	s.at("nowhere");
	expect(route()).toEqual({ view: "setup", id: "ops", tab: "overview" });
	const tabs = findAll(await s.view("tools"), (n) => n.tag === "a" && /\bset-tab\b/.test(String(n.attrs.class ?? "")));
	expect(tabs.map((a) => [a.attrs.href, pageText(a).trim()])).toEqual([["#/p/ops/setup", "Overview"], ["#/p/ops/setup/schedule", "Schedule"], ["#/p/ops/setup/tools", "Tools"], ["#/p/ops/setup/knowledge", "Knowledge"]]);
	expect(tabs.map((a) => a.attrs["aria-current"] ?? null)).toEqual([null, null, "page", null]);
	expect(findAll(tabs[1], (n) => n.attrs["aria-label"] === "not firing").length).toBe(1);
});

test("Setup: the page note says the tools are turned on and off here, and the tools section is wired in with the old row as the fallback", async () => {
	const s = await setupPage({ mcp_deferred: true });
	expect(pageText(await s.view())).toMatch(/Its schedule, limits, instructions, memory and tools are changed here, and the session and skill actions work here too; for anything else, ask Admin\./);
	expect(pageText(await s.view("tools"))).toMatch(/Tools\s+Memory, skills, files and messages\s+Finds its MCP tools with a search/);
	s.S.setup.ops.tools = { hash: "h", always: [], by_admin: [], rows: toolRows() };
	expect(findAll(await s.view("tools"), (n) => n.attrs.id === "tool-sw-oc").length).toBe(1);
	const tools = source("Tools.tsx");
	expect(tools).not.toMatch(/Studio|Alex/);
	expect(tools, "no heading of its own inside What it can use").not.toMatch(/<h[1-6]/);
});

// ---- the tool switches ----

const SHELL_SENTENCE = "shell runs commands as you inside these limits: writes work/ only; reads in your home folder only those folders, its own folder and your git settings; reaches no network; gets no environment variables besides HOME, PATH and TMPDIR. What it writes in those folders runs later outside the sandbox if you or a launch agent runs it from there, and any shell can start your existing launch agents with launchctl kickstart";
const toolRows = (): Any[] => [
	{ tool: "oc", label: "Web reading", line: "Searches the web and reads pages as text", on: false, can: true, warnings: [], notes: [], confirm: false },
	{ tool: "shell", label: "Shell", line: "Runs commands on this Mac in a sandbox", on: false, can: true, warnings: [SHELL_SENTENCE], notes: ["2 cards for Ops on Approvals will have to be asked for again."], confirm: true },
	{ tool: "browser", label: "Browser", line: "Uses public web pages in a throwaway container", on: false, can: false, why: "It keeps one conversation from run to run, and the browser needs a fresh start every run.", warnings: [], notes: [], confirm: false },
	{ tool: "tasks", label: "Tasks", line: "Makes and works on tasks on the Board", on: true, can: false, why: "Finish, reassign or cancel its 2 open tasks on the Board first.", warnings: [], notes: [], confirm: false },
	{ tool: "build", label: "Code changes", line: "Asks for a change", on: true, can: true, warnings: [], notes: ["A build of Ops that is queued fails with a notice to you; one that is running finishes."], confirm: true },
];

/** The Tools tab of Ops's page: the tools POST is recorded in `posts`, a setup read answers with what S holds, and each can be replaced. */
async function toolPage(over: { post?: (body: Any) => unknown; setup?: () => unknown } = {}) {
	const s = await setupPage({ tools: { hash: "h".repeat(64), always: [], rows: toolRows(), by_admin: [{ group: "helpers", tools: ["bots_spawn"] }, { group: "connections", tools: ["connection_call"] }] } });
	const posts: { path: string; body: Any }[] = [];
	let reads = 0;
	s.on("POST", "/api/personas/ops/tools", (c) => { posts.push({ path: c.path, body: c.body }); return over.post ? over.post(c.body) : { ok: true }; });
	s.on("GET", "/api/personas/ops/setup", () => { reads++; return over.setup ? over.setup() : s.S.setup.ops; });
	await s.view("tools");
	const sw = (tool: string) => document.getElementById("tool-sw-" + tool) as HTMLInputElement;
	const row = (tool: string) => sw(tool).closest(".set-row") as HTMLElement;
	const setRow = async (tool: string, patch: Record<string, unknown>) => {
		const rows = s.S.setup.ops.tools.rows as Any[];
		rows[rows.findIndex((r) => r.tool === tool)] = { ...rows.find((r) => r.tool === tool), ...patch };
		await s.draw();
	};
	const switches = () => [...s.root.querySelectorAll('.set-row input[type="checkbox"][role="switch"]')] as HTMLInputElement[];
	return { ...s, posts, reads: () => reads, sw, row, setRow, switches, click: (tool: string) => fire(sw(tool), "click"), section: () => s.root.querySelector('section[aria-label="Tools"]') as HTMLElement };
}

test("Setup tools: one native switch per tool, named by its label and described by its line, the disabled ones with their reason, fixed and Admin's rows beside", async () => {
	const p = await toolPage();
	const sw = p.switches();
	expect(sw.map((n) => n.id)).toEqual(["tool-sw-oc", "tool-sw-shell", "tool-sw-browser", "tool-sw-tasks", "tool-sw-build"]);
	for (const n of sw) { expect(n.getAttribute("role")).toBe("switch"); expect(n.hasAttribute("switch")).toBe(true); }
	const oc = sw[0];
	expect([oc.getAttribute("aria-labelledby"), oc.getAttribute("aria-describedby"), oc.checked, oc.disabled]).toEqual(["tool-k-oc", "tool-d-oc", false, false]);
	expect(document.getElementById("tool-k-oc")!.textContent!.trim()).toBe("Web reading");
	expect(document.getElementById("tool-d-oc")!.textContent!.trim()).toBe("Searches the web and reads pages as text");
	expect(sw[2].disabled).toBe(true);
	expect(sw[2].getAttribute("aria-describedby")).toBe("tool-d-browser tool-w-browser");
	const text = pageText(p.section());
	expect(text).toMatch(/It keeps one conversation from run to run, and the browser needs a fresh start every run\./);
	expect(text).toMatch(/Finish, reassign or cancel its 2 open tasks on the Board first\./);
	expect(sw[3].checked).toBe(true);
	expect(text).toMatch(/Always on\s+Messages, memory, recall/);
	expect(text).toMatch(/Set by Admin\s+Helpers and apps are given by Admin on a card you approve, so they have no switch here\./);
	expect(findAll(p.section(), (n) => n.tag === "a" && n.attrs.href === "#/p/admin").map((n) => pageText(n).trim())[0]).toBe("Ask Admin");
});

test("Setup tools: a plugin's tool says which plugin it comes from and what that plugin declares, and a tool nothing gives is a plain row", async () => {
	const p = await toolPage();
	p.S.setup.ops.tools.rows.push(
		{ tool: "moon_phase", label: "Moon", line: "Says the moon's phase on a date", on: true, can: true, plugin: { name: "moon", effect: "read", taints: false }, warnings: [], notes: [], confirm: false },
		{ tool: "undeclared_tool", label: "undeclared_tool", line: "Echoes", on: false, can: true, plugin: { name: "undeclared", effect: "write", taints: true }, warnings: [], notes: [], confirm: false },
		{ tool: "gone_tool", label: "gone_tool", line: "No plugin in bots.yaml gives it, so it is not offered", on: true, can: true, missing: true, warnings: [], notes: [], confirm: false },
	);
	await p.draw();
	expect(pageText(p.row("moon_phase"))).toMatch(/Moon\s+On\s+Says the moon's phase on a date\s+moon_phase\s*From the plugin moon · says it changes nothing outside the house/);
	expect(pageText(p.row("undeclared_tool"))).toMatch(/From the plugin undeclared · acts outside the house · brings in outside text/);
	expect(pageText(p.row("gone_tool"))).toMatch(/gone_tool\s+On\s+No plugin in bots.yaml gives it, so it is not offered\s+gone_tool\s*$/);
	expect(pageText(p.section())).not.toMatch(/From the plugin gone/);
	expect(pageText(p.row("oc"))).not.toMatch(/From the plugin/);
});

test("Setup tools: a tool with nothing to read is sent at once, the switch held and the row saying Turning on… while it goes, then the sentence of success", async () => {
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const p = await toolPage({ post: async () => { await gate; return { ok: true }; } });
	const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
	await act(async () => { p.sw("oc").dispatchEvent(ev); });
	// The click does not flip the switch itself (a browser puts a cancelled click's box back; jsdom does not, so the event is what is checked).
	expect(ev.defaultPrevented).toBe(true);
	expect(p.posts).toEqual([{ path: "/api/personas/ops/tools", body: { tool: "oc", on: true, hash: "h".repeat(64) } }]);
	expect(p.sw("oc").getAttribute("aria-disabled")).toBe("true");
	expect(pageText(p.row("oc"))).toMatch(/Turning on…/);
	release();
	await settle();
	expect(pageText(p.row("oc"))).toMatch(/Web reading is on for Ops from its next run\./);
});

test("Setup tools: a tool with a sentence opens the confirmation with the server's sentences verbatim, and only its button sends, with confirm", async () => {
	const p = await toolPage();
	await p.click("shell");
	expect(p.posts, "nothing is sent by the click").toEqual([]);
	expect(p.focused(), "focus moves to the confirmation's question").toBe("tool-q-shell");
	const box = p.row("shell").querySelector(".confirm")!;
	expect(box.getAttribute("role")).toBe("group");
	expect(box.getAttribute("aria-label")).toBe("Turn on Shell");
	const shown = [...box.querySelectorAll("p")].filter((n) => (n.textContent ?? "").replace(/\s+/g, " ").trim() === SHELL_SENTENCE + ".");
	expect(shown.length).toBe(1);
	expect(shown[0].className, "a warning is in the main colour, not muted").toBe("");
	expect([...shown[0].querySelectorAll(".mono")].map((n) => n.textContent)).toEqual(["shell"]);
	const note = [...box.querySelectorAll("p")].find((n) => (n.textContent ?? "").includes("2 cards for Ops on Approvals will have to be asked for again."))!;
	expect(note.className).toBe("muted");
	expect(note.textContent!.trim().endsWith("again.")).toBe(true);
	expect(pageText(box)).toMatch(/Turn on Shell for Ops\?/);
	const buttons = [...box.querySelectorAll("button")];
	expect(buttons.map((b) => b.textContent!.trim())).toEqual(["Turn on Shell", "Cancel"]);
	expect(buttons[0].className).toMatch(/primary/);
	// Cancel gives the focus back to the switch, and sends nothing.
	await fire(buttons[1], "click");
	expect(p.focused()).toBe("tool-sw-shell");
	expect(p.posts).toEqual([]);
	// The server's sentences, upper-cased at the start, a period only where there is none.
	await p.setRow("shell", { warnings: ["gives Ops's shell the secret X: every command it runs can read it", "Ops can then ask for more!"], notes: [] });
	await p.click("shell");
	const texts = [...p.row("shell").querySelector(".confirm")!.querySelectorAll("p")].map((k) => k.textContent!.trim());
	expect(texts.slice(1)).toEqual(["Gives Ops's shell the secret X: every command it runs can read it.", "Ops can then ask for more!"]);
	await fire(p.row("shell").querySelector(".confirm button")!, "click");
	expect(p.posts).toEqual([{ path: "/api/personas/ops/tools", body: { tool: "shell", on: true, hash: "h".repeat(64), confirm: true } }]);
	expect(p.focused(), "and back on the switch after the answer").toBe("tool-sw-shell");
});

test("Setup tools: turning off a tool that has notes asks first; the success line for build says what happens to a queued and a running build", async () => {
	const p = await toolPage();
	await p.click("build");
	expect(p.posts).toEqual([]);
	const box = p.row("build").querySelector(".confirm")!;
	expect(box.getAttribute("aria-label")).toBe("Turn off Code changes");
	expect(pageText(box)).toContain("A build of Ops that is queued fails with a notice to you; one that is running finishes.");
	await fire(box.querySelector("button")!, "click");
	expect(p.posts[0].body.on).toBe(false);
	expect(pageText(p.row("build"))).toMatch(/Code changes is off for Ops\. A run going now can no longer call it\. A build that is queued fails with a notice; one that is running finishes\./);
});

test("Setup tools: a refusal shows the server's sentence in the row, once, and the setup is read again", async () => {
	const p = await toolPage({ post: () => ({ status: 409, json: { error: "Ops's setup changed while this page was open. The switches now show what it holds; try again." } }) });
	await p.click("oc");
	expect(p.reads(), "the setup is read again").toBeGreaterThanOrEqual(1);
	const alerts = p.row("oc").querySelectorAll('[role="alert"]');
	expect(alerts.length).toBe(1);
	expect(alerts[0].textContent!.trim()).toBe("Ops's setup changed while this page was open. The switches now show what it holds; try again.");
	expect(p.sw("oc").disabled).toBe(false);
	expect(p.sw("oc").getAttribute("aria-disabled")).toBe(null);
	expect(p.section().firstElementChild!.className).not.toBe("error-line");
});

test("Setup tools: when Bots does not answer, the row recovers from Turning on… and says it cannot tell, once, with no raw fetch error", async () => {
	const p = await toolPage({ post: () => { throw new TypeError("Failed to fetch"); }, setup: () => { throw new TypeError("Failed to fetch"); } });
	await p.click("oc");
	const text = pageText(p.row("oc"));
	expect(text).not.toMatch(/Turning/);
	expect(text).not.toMatch(/Failed to fetch/);
	expect(p.sw("oc").disabled).toBe(false);
	expect(text.split("Bots did not answer, so this page cannot tell whether Web reading changed. Reload the page to see.").length - 1).toBe(1);
	expect(pageText(p.section()).replace(text, "")).not.toMatch(/Bots did not answer/);
});

test("Setup tools: a 409 that carries sentences opens the row's confirmation after the reload, with no error line", async () => {
	const p = await toolPage({ post: () => ({ status: 409, json: { error: "Turning on Web reading needs your confirmation.", warnings: ["oc reads any public web page"], notes: [] } }) });
	p.S.setup.ops.tools.rows[0] = { ...toolRows()[0], warnings: ["oc reads any public web page"], confirm: false };
	await p.click("oc");
	expect(p.row("oc").querySelectorAll(".confirm").length).toBe(1);
	expect(p.row("oc").querySelectorAll('[role="alert"]').length).toBe(0);
	expect(p.focused()).toBe("tool-q-oc");
});

test("Setup tools: the label and the state with its line are labels of the switch, the confirmation and its buttons are not inside any", async () => {
	const p = await toolPage();
	await p.click("shell");
	const row = p.row("shell");
	const labels = [...row.querySelectorAll("label")];
	expect(labels.length).toBe(2);
	for (const l of labels) expect(l.getAttribute("for")).toBe("tool-sw-shell");
	const key = labels.find((l) => l.className === "k")!;
	expect(key.id).toBe("tool-k-shell");
	expect(key.textContent!.trim()).toBe("Shell");
	expect(labels[1].textContent).toContain("Runs commands on this Mac in a sandbox");
	expect(labels[1].textContent).toContain("Off");
	for (const l of labels) expect(l.querySelectorAll("button, .confirm, .muted.mono").length).toBe(0);
	expect(row.querySelectorAll(".confirm").length).toBe(1);
});

test("Setup tools: one change at a time per persona, held until its reload is done, and the next POST carries the reloaded hash", async () => {
	let releasePost!: () => void;
	const postGate = new Promise<void>((r) => { releasePost = r; });
	let releaseLoad!: () => void;
	const loadGate = new Promise<void>((r) => { releaseLoad = r; });
	let posted = 0;
	let hold = null as Any;
	const p = await toolPage({
		post: async () => { if (++posted === 1) await postGate; return { ok: true }; },
		setup: async () => { await loadGate; hold.S.setup.ops.tools.hash = "n".repeat(64); return hold.S.setup.ops; },
	});
	hold = p;
	p.S.setup.ops.tools.rows.push({ ...toolRows()[0], tool: "check", label: "Mac checks" }, { ...toolRows()[0], tool: "kb_search", label: "Knowledge search" });
	await p.draw();
	await p.click("check");
	expect(p.posts.length).toBe(1);
	expect(p.sw("kb_search").getAttribute("aria-disabled"), "the other switches say they wait").toBe("true");
	expect(p.sw("kb_search").disabled, "and stay in the tab order").toBe(false);
	await p.click("kb_search");
	releasePost();
	await settle();
	expect(p.posts.length, "the answer is in but the reload is not: still nothing sent").toBe(1);
	await p.click("kb_search");
	expect(p.posts.length).toBe(1);
	releaseLoad();
	await settle();
	await p.click("kb_search");
	await settle();
	expect(p.posts.length).toBe(2);
	expect(p.posts[1].body.hash).toBe("n".repeat(64));
});

test("Setup tools: an open panel is named, described and controlled, and leaves with the state it was opened for", async () => {
	const p = await toolPage();
	await p.click("shell");
	const box = p.row("shell").querySelector(".confirm")!;
	expect(p.sw("shell").getAttribute("aria-expanded")).toBe("true");
	expect(p.sw("shell").getAttribute("aria-controls")).toBe(box.id);
	expect(document.getElementById("tool-q-shell")!.getAttribute("tabindex")).toBe("-1");
	const ids = String(box.getAttribute("aria-describedby")).split(" ");
	expect(ids.length).toBe(2);
	for (const id of ids) expect(box.querySelectorAll("#" + id).length).toBe(1);
	// The row flipped under the panel: it is gone.
	await p.setRow("shell", { on: true });
	expect(p.row("shell").querySelectorAll(".confirm").length).toBe(0);
	expect(p.sw("shell").getAttribute("aria-expanded")).toBe("false");
	// And back as it was opened for: the panel is there again.
	await p.setRow("shell", { on: false });
	expect(p.sw("shell").getAttribute("aria-expanded")).toBe("true");
});

test("Setup tools: Admin's page has no switch and says its tools are fixed; a persona whose setup cannot be read says why", async () => {
	const p = await toolPage();
	p.S.setup.ops.tools = { hash: null, always: [], rows: [], by_admin: [], fixed_note: "Admin's tools are fixed: it reads the personas and proposes changes for you to approve." };
	await p.draw();
	expect(p.switches().length).toBe(0);
	expect(pageText(p.section())).toMatch(/Tools\s+Admin's tools are fixed: it reads the personas and proposes changes for you to approve\./);
	p.S.setup.ops.tools = { hash: null, always: [], rows: [], by_admin: [], blocked: "Ops's setup does not load now: unknown key nope. Ask Admin." };
	await p.draw();
	expect(p.switches().length).toBe(0);
	expect(pageText(p.section())).toMatch(/Ops's setup does not load now/);
});

test("Setup: a tool that is on and cannot run on this computer says so under its row, only when the row carries the reason", async () => {
	const p = await toolPage();
	await p.setRow("tasks", { can: true });
	expect(pageText(p.row("tasks"))).not.toMatch(/cannot run here/);
	await p.setRow("tasks", { can: true, unavailable: "no container runtime" });
	expect(pageText(p.row("tasks"))).toMatch(/On, but it cannot run here: no container runtime/);
});

test("Setup tools: a tool a long conversation keeps off offers Start each run fresh, which saves the conversation setting and reads the setup back", async () => {
	const p = await toolPage();
	const { canGoFresh } = await import("./Tools.tsx");
	const why = "It keeps one conversation from run to run, and the browser needs a fresh start every run, so a page cannot stay in its conversation. Ask Admin to make it start each run fresh first.";
	await p.setRow("browser", { why });
	const browser = { ...toolRows()[2], why };
	const sent: Any[] = [];
	// The server then holds the persona fresh, so the browser can be turned on: the switch the focus goes back to is usable.
	p.on("POST", "/api/personas/ops/settings", (c) => { sent.push(c.body); p.S.setup.ops.edit.session = "fresh"; p.S.setup.ops.tools.rows[2] = { ...p.S.setup.ops.tools.rows[2], can: true, why: undefined }; return { ok: true }; });
	// Without the persona.md hash the page cannot save it: the server's sentence stays whole, and no button.
	expect(canGoFresh("ops", browser)).toBe(false);
	expect(pageText(p.row("browser"))).toMatch(/Ask Admin to make it start each run fresh first\./);
	p.S.setup.ops.edit = { hash: "e".repeat(64), session: "continuous", schedule: [], instructions: "x" };
	await p.draw();
	expect(canGoFresh("ops", browser)).toBe(true);
	expect(pageText(p.row("browser"))).not.toMatch(/Ask Admin/);
	expect(pageText(p.row("browser"))).toMatch(/needs a fresh start every run, so a page cannot stay in its conversation\./);
	expect(document.querySelectorAll("#tool-fresh-browser").length).toBe(1);
	expect(canGoFresh("ops", { ...browser, why: "Finish its tasks first." })).toBe(false);
	expect(canGoFresh("ops", { ...browser, can: true })).toBe(false);
	await fire(document.getElementById("tool-fresh-browser")!, "click");
	await settle();
	expect(sent).toEqual([{ hash: "e".repeat(64), set: { session: "fresh" } }]);
	expect(p.reads()).toBeGreaterThanOrEqual(1);
	expect(pageText(p.row("browser"))).toMatch(/Ops now starts each run fresh, so Browser can be turned on\./);
	expect(p.sw("browser").disabled).toBe(false);
	expect(p.focused(), "the focus goes to the switch it opened").toBe("tool-sw-browser");
});

// ---- where its shell works ----

const RUNS_ON = { value: "mac", hash: "r".repeat(64), offer: ["mac", "workspace", "container"], confirm: { mac: "Back on this Mac.", workspace: "A 20 GB folder, /ws.", container: "Its shell will see only work/." }, container: { state: "not_ready", why: "Run container system start.", startable: true } };

test("Where it works: a choice opens a confirmation with the server's sentence; only its button moves it, with the hash and confirm, and Escape closes it", async () => {
	const s = await setupPage({ runs_on: RUNS_ON });
	const posts: Any[] = [];
	s.on("POST", "/api/personas/ops/runs-on", (c) => { posts.push(c.body); return { ok: true }; });
	await s.view("tools");
	const sel = () => document.getElementById("runs-on-sel") as HTMLSelectElement;
	expect(pageText(s.root)).toMatch(/Container:\s*Not ready\s*:\s*Run container system start\./);
	expect(s.button("Start it")).toBeTruthy();
	await fire(sel(), "change", { target: { value: "workspace" } });
	expect(posts).toEqual([]);
	expect(s.focused()).toBe("runs-on-q");
	expect(pageText(s.root)).toMatch(/Run Ops’s shell in a workspace of its own\?\s+A 20 GB folder, \/ws\./);
	expect(s.escape()).toBe(true);
	expect(document.getElementById("runs-on-q")).toBe(null);
	expect(s.focused()).toBe("runs-on-sel");
	await fire(sel(), "change", { target: { value: "container" } });
	await fire(document.getElementById("runs-on-go")!, "click");
	expect(posts).toEqual([{ value: "container", hash: "r".repeat(64), confirm: true }]);
	expect(pageText(s.root)).toMatch(/Ops’s shell works in a container from its next command\./);
	expect(s.focused()).toBe("runs-on-sel");
});

// ---- the page's own forms ----

const EDIT = { hash: "e".repeat(64), schedule: ["45 6 * * *"], runs_per_hour: null, turns: 30, timeout: "25m", session: "fresh", instructions: "You are Ops.\n", defaults: { runs_per_hour: 15, turns: 40, timeout_secs: 900 } };

async function editPage(edit: Record<string, unknown> = EDIT, post: (body: Any) => unknown = () => ({ ok: true })) {
	const s = await setupPage({ edit, instructions: "You are Ops." }, { bots: { tools: [], runs_per_hour: 15, turns: 30, timeout_secs: 1500, workers: null } });
	const posts: Any[] = [];
	s.on("POST", "/api/personas/ops/settings", (c) => { posts.push(c.body); return post(c.body); });
	const field = (label: string) => findAll(s.root, (n) => (n.tag === "input" || n.tag === "select" || n.tag === "textarea") && n.attrs["aria-label"] === label)[0];
	const type = (label: string, value: string) => fire(field(label), "input", { target: { value } });
	return { ...s, posts, field, type, press: (label: string) => fire(s.button(label), "click") };
}

test("Setup edit: limits open in place with the file's values and the house defaults as hints; only what changed is sent, with the hash", async () => {
	const p = await editPage();
	await p.view();
	await p.press("Edit limits");
	expect(p.focused()).toBe("setup-edit-limits");
	expect(["Runs per hour", "Tool rounds per run", "Longest run", "Conversation"].map((l) => p.field(l).attrs.value)).toEqual(["", "30", "25m", "fresh"]);
	const form = pageText(p.root);
	expect(form).toMatch(/The house uses 15\./);
	expect(form).toMatch(/Like 90s, 25m or 2h\. The house uses 15 minutes\./);
	await p.type("Tool rounds per run", "60");
	await fire(p.field("Conversation"), "change", { target: { value: "continuous" } });
	await p.press("Save");
	await settle();
	expect(p.posts).toEqual([{ hash: "e".repeat(64), set: { turns: 60, session: "continuous" } }]);
	expect(p.field("Tool rounds per run"), "the form closes on success").toBe(undefined);
	expect(pageText(p.root)).toMatch(/Saved\. It applies from Ops’s next run\./);
});

test("Setup edit: a bad value is said in the form and nothing is sent; nothing changed closes the form without a request", async () => {
	const p = await editPage();
	const { editChanges } = await import("./Setup.tsx");
	await p.view();
	await p.press("Edit limits");
	await p.type("Longest run", "25 minutes");
	await p.press("Save");
	expect(pageText(p.root)).toMatch(/The longest run is a number and a unit: 90s, 25m or 2h\./);
	expect(editChanges(EDIT as Any, "limits", { runs_per_hour: "", turns: "0", timeout: "25m", daily_tokens: "", session: "fresh", model: "", schedule: "", instructions: "" })).toBe("Tool rounds must be a whole number of 1 or more.");
	await p.type("Longest run", "25m");
	await p.press("Save");
	expect(p.posts).toEqual([]);
	expect(p.field("Longest run")).toBe(undefined);
	expect(editChanges(EDIT as Any, "instructions", { instructions: "  \n" } as Any)).toBe("The instructions cannot be empty: they are what it is told it is.");
});

test("Setup edit: tokens a day sends a number, empty takes its own cap out, and a bad value is said", async () => {
	const { editChanges } = await import("./Setup.tsx");
	const form = { runs_per_hour: "", turns: "", timeout: "", daily_tokens: "", session: (EDIT as Any).session, model: "", schedule: "", instructions: "" };
	expect(editChanges(EDIT as Any, "limits", { ...form, daily_tokens: "2000000" })).toEqual({ daily_tokens: 2_000_000 });
	expect(editChanges({ ...(EDIT as Any), daily_tokens: 500 }, "limits", form)).toEqual({ daily_tokens: null });
	expect(editChanges({ ...(EDIT as Any), daily_tokens: 500 }, "limits", { ...form, daily_tokens: "500" })).toEqual({});
	expect(editChanges(EDIT as Any, "limits", { ...form, daily_tokens: "many" })).toMatch(/^Tokens a day must be a whole number/);
});

const MODELS = [{ name: "local", id: "qwen-27b", provider: "OpenAI-compatible server", default: true }, { name: "claude", id: "claude-sonnet-4-6", provider: "Anthropic (Claude)", default: false }];

test("Setup edit: with two models the Limits card names the one it runs on and the form picks another; empty is the house's default", async () => {
	const p = await editPage({ ...EDIT, model: null, models: MODELS });
	await p.view();
	expect(pageText(p.root)).toMatch(/The house’s default, local \(qwen-27b\)/);
	await p.press("Edit limits");
	expect(p.field("Model").attrs.value).toBe("");
	await fire(p.field("Model"), "change", { target: { value: "claude" } });
	await p.press("Save");
	await settle();
	expect(p.posts).toEqual([{ hash: "e".repeat(64), set: { model: "claude" } }]);
	const { editChanges } = await import("./Setup.tsx");
	const form = { runs_per_hour: "", turns: "", timeout: "25m", daily_tokens: "", session: "fresh", model: "", schedule: "", instructions: "" };
	expect(editChanges({ ...(EDIT as Any), model: "claude", models: MODELS }, "limits", form)).toEqual({ model: null });
});

test("Setup edit: a house with one model offers no choice and sends no model", async () => {
	const p = await editPage({ ...EDIT, model: null, models: MODELS.slice(0, 1) });
	await p.view();
	await p.press("Edit limits");
	expect(p.field("Model")).toBe(undefined);
	expect(pageText(p.root)).not.toMatch(/house’s default/);
});

test("Setup edit: the schedule is one cron line per line, blank lines dropped; empty sends an empty list", async () => {
	const p = await editPage();
	await p.view("schedule");
	expect(p.button("Edit when it runs")).toBeTruthy();
	await p.press("Edit when it runs");
	expect(p.field("Schedule, one cron line per line").attrs.value).toBe("45 6 * * *");
	await p.type("Schedule, one cron line per line", "45 6 * * *\n\n  0   9 * * 1-5 \n");
	await p.press("Save");
	await settle();
	await p.press("Edit when it runs");
	await p.type("Schedule, one cron line per line", "");
	await p.press("Save");
	await settle();
	expect(p.posts.map((b: Any) => b.set)).toEqual([{ schedule: ["45 6 * * *", "0 9 * * 1-5"] }, { schedule: [] }]);
});

test("Setup edit: instructions are edited in a text box and the server's refusal is shown in the form, which stays open", async () => {
	const p = await editPage(EDIT, () => ({ status: 409, json: { error: "Ops's setup changed while this page was open. The page now shows what it holds; try again." } }));
	await p.view("knowledge");
	await p.press("Edit instructions");
	expect(document.querySelectorAll("textarea#setup-edit-instructions").length).toBe(1);
	await p.type("Instructions", "You are Ops. Be brief.");
	await p.press("Save");
	await settle();
	expect(p.posts.at(-1)).toEqual({ hash: "e".repeat(64), set: { instructions: "You are Ops. Be brief." } });
	expect(p.field("Instructions").attrs.value, "a refusal keeps the text").toBe("You are Ops. Be brief.");
	expect(pageText(p.root)).toMatch(/changed while this page was open/);
});

test("Setup edit: no Edit for a persona the server marks blocked (Admin), and its reason is the page's note", async () => {
	const p = await editPage({ ...EDIT, hash: null, blocked: "Admin's setup is changed by hand in its persona.md, since it is the one that approves changes." });
	await p.view();
	expect(p.button("Edit limits")).toBe(undefined);
	expect(pageText(p.root)).toMatch(/Admin's setup is changed by hand in its persona\.md/);
	await p.view("knowledge");
	expect(p.button("Edit instructions")).toBe(undefined);
});

// ---- Knowledge: skills, corrections, keep its notes ----

test("Setup: the Overview's session actions, the tabs of their own, and the skills' Restore and Delete with its confirm", async () => {
	const s = await setupPage({
		delete: { allowed: true, why: "", loses: {} },
		skills: [{ name: "digest", summary: "s", state: "active", reads: 1, last_read: null, body: "b" }, { name: "old", summary: "o", state: "archived", reads: 0, last_read: null }],
		session: "continuous",
	}, { session: { mode: "continuous", conv: 1, tokens: 100, window: 1000, compact_at: 800 } });
	s.S.skills.ops = s.S.setup.ops.skills;
	const text = pageText(await s.view());
	expect(text).not.toMatch(/Details/);
	expect(text).toContain("Compact now");
	expect(text).toContain("New session");
	expect(text).not.toContain("When it runs");
	expect(text).not.toContain("Skill: digest");
	expect(pageText(await s.view("schedule"))).toMatch(/When it runs/);
	await s.view("knowledge");
	s.on("POST", /\/skills\/old\/restore$/, () => ({ ok: true }));
	s.on("DELETE", /\/skills\/digest$/, () => ({ ok: true }));
	await fire(s.button("Restore"), "click");
	expect(s.calls.some((c) => c.path === "/api/personas/ops/skills/old/restore")).toBe(true);
	await fire(s.button("Delete"), "click");
	expect(s.root.querySelectorAll(".confirm").length, "Delete asks first").toBe(1);
	await fire(s.button("Delete skill"), "click");
	expect(s.calls.some((c) => c.method === "DELETE" && c.path === "/api/personas/ops/skills/digest")).toBe(true);
	// An archived skill's text is fetched when its block opens.
	s.on("GET", "/api/personas/ops/skills/old", () => ({ body: "archived text" }));
	const block = findAll(s.root, (n) => n.tag === "details" && /Skill: old/.test(pageText(n.kids[0])))[0];
	await act(async () => { (block.el as HTMLDetailsElement).open = true; block.el.dispatchEvent(new Event("toggle")); });
	await settle();
	expect(s.calls.some((c) => c.path === "/api/personas/ops/skills/old")).toBe(true);
	expect(pageText(s.root)).toContain("archived text");
});

test("Setup: the corrections record is one read-only disclosure after the skills, with the persona's verdicts attributed, bots' marks plain and no buttons; none says so", async () => {
	const s = await setupPage();
	const at = "2026-11-12T10:00:00.000Z";
	const problems = [
		{ id: "p1", text: "The digest left out weekend items", at, model: "m1", state: "came back", quiet: null, attempts: [
			{ id: "p1.1", n: 1, at, run: "R", model: "m1", change: { tool: "bots_skill_save", skill: "digest", action: "updated" }, why: "Step 1 skipped the weekend folder", expect: "Monday has Saturday and Sunday", outcomes: [{ at, result: "helped", by: "ops", seen: "Looked fine", model: "m1" }, { at, result: "came back", by: "bots", seen: "x", model: "m1" }] },
			{ id: "p1.2", n: 2, at, run: "R", model: "m2", change: { tool: "bots_remember", line: "Weekend feeds are in work/feeds/weekend" }, why: "It moved", expect: "Weekend items appear", outcomes: [{ at, result: "later not right", by: "bots", seen: "s", model: "m2" }] },
		] },
		{ id: "p2", text: "Replies were long", at, model: "m2", state: "waiting", quiet: at, attempts: [{ id: "p2.1", n: 1, at, run: "R", model: "m2", change: { tool: "bots_skill_save", skill: "short", action: "created" }, why: "w", expect: "e", outcomes: [{ at, result: "did not help", by: "ops", seen: "Still long", model: "m2" }] },
			{ id: "p2.2", n: 2, at, run: "R", model: "m2", change: { tool: "bots_remember", line: "short" }, why: "w", expect: "e", outcomes: [] }] },
	];
	const draw = async (list: unknown) => { s.S.setup = { ops: setupOf({ model: "m2", problems: list }) }; return s.view("knowledge"); };
	const view = await draw(problems);
	const t2 = pageText(view);
	expect(t2).toMatch(/Corrections\s+2 recorded: 1 came back, 1 no sign since/);
	expect(t2).toMatch(/The digest left out weekend items\s+p1/);
	expect(t2).toMatch(/Came back/);
	expect(t2).toMatch(/Changed skill digest · under m1/);
	expect(t2).toMatch(/Added a memory line: Weekend feeds are in work\/feeds\/weekend(?! · under)/);
	expect(t2).toMatch(/Why: Step 1 skipped the weekend folder/);
	expect(t2).toMatch(/Expected: Monday has Saturday and Sunday/);
	expect(t2).toMatch(/it says: helped — Looked fine/);
	expect(t2).toMatch(/came back \(its fix for a later Not right named this problem\)/);
	expect(t2.match(/No outcome yet/g)?.length).toBe(1);
	expect(t2).toMatch(/Nov 12 · a later reply that used this skill was marked Not right \(not counted: it may be about something else\)/);
	expect(t2).toMatch(/No sign of it since Nov 12/);
	expect(t2).toMatch(/it says: did not help — Still long/);
	expect(findAll(view, (n) => n.tag === "details" && pageText(n.kids[0]).startsWith("Corrections")).length).toBe(1);
	const record = view.querySelector(".problems")!;
	expect(record.querySelectorAll("button, details").length).toBe(0);
	expect(pageText(await draw([]))).toMatch(/Corrections\s+None recorded yet\.\s+When it fixes something you marked Not right, it records what went wrong/);
	expect(pageText(await draw(undefined))).toMatch(/Corrections\s+None recorded yet/);
});

test("Knowledge: a persona whose notes can be held has a Keep its notes switch that posts the flip; one whose notes never are has none", async () => {
	const s = await setupPage({ keep_notes: { applies: true, on: false } });
	expect(pageText(await s.view("knowledge"))).toMatch(/Keep its notes[\s\S]*wait for you on Approvals/);
	s.on("POST", "/api/personas/ops/keep-notes", () => ({ on: true }));
	s.on("GET", "/api/personas/ops/setup", () => setupOf({ keep_notes: { applies: true, on: true } }));
	await fire(document.getElementById("keep-notes-sw")!, "click");
	await settle();
	expect(s.calls.find((c) => c.method === "POST")!.body).toEqual({ on: true });
	expect(pageText(s.root)).toMatch(/Each one is in Activity, where Undo takes it out/);
	s.S.setup = { ops: setupOf({ keep_notes: { applies: false, on: false } }) };
	expect(pageText(await s.view("knowledge"))).not.toMatch(/Keep its notes/);
});

// ---- the danger zone ----

test("the setup page has a danger zone that is only offered when the API allows it, and the dialog needs the id typed", async () => {
	const s = await setupPage({ delete: { allowed: true, why: "", loses: {} } });
	const has = () => s.root.querySelectorAll(".set-danger").length;
	await s.view();
	expect(has()).toBe(1);
	s.S.setup.ops.delete = { allowed: false, why: "Ops is running now" };
	expect(pageText(await s.view())).toMatch(/Ops is running now\./);
	s.S.setup.ops.delete = { allowed: false, why: "It is the admin" };
	await s.view();
	expect(has()).toBe(0);
	s.S.setup.ops.delete = { allowed: true, why: "", loses: {} };
	await s.view();
	await fire(findAll(s.root, (n) => n.tag === "button" && /^Delete Ops/.test(pageText(n).trim()))[0], "click");
	const dialog = () => s.root.querySelector(".tk-modal")!;
	expect(dialog()).toBeTruthy();
	const go = () => [...dialog().querySelectorAll("button")].find((b) => b.textContent!.trim() === "Delete Ops")!;
	expect(go().disabled).toBe(true);
	await fire(dialog().querySelector("input")!, "input", { target: { value: "ops" } });
	expect(go().disabled).toBe(false);
	s.on("DELETE", "/api/personas/ops", () => ({ ok: true }));
	await fire(go(), "click");
	await settle();
	expect(s.calls.find((c) => c.method === "DELETE")!.body).toEqual({ confirm: "ops" });
	expect(location.hash).toBe("#/");
});

// ---- Escape ----

test("Escape on a Setup page closes an open session or skill confirm and says so", async () => {
	const s = await setupPage({ skills: [{ name: "x", summary: "s", state: "active", reads: 0, last_read: null, body: "b" }] }, { session: { mode: "continuous", conv: 1, tokens: 100, window: 1000, compact_at: 800 } });
	await s.view();
	await fire(s.button("New session"), "click");
	expect(s.root.querySelectorAll(".confirm").length).toBe(1);
	expect(s.escape()).toBe(true);
	expect(s.root.querySelectorAll(".confirm").length).toBe(0);
	expect(s.escape(), "the confirm is closed").toBe(false);
	await s.view("knowledge");
	await fire(s.button("Delete"), "click");
	expect(s.escape()).toBe(true);
	expect(s.root.querySelectorAll(".confirm").length).toBe(0);
	expect(s.escape()).toBe(false);
});

test("Escape on a Setup page closes a tool switch's confirm and puts the focus back on the switch", async () => {
	const p = await toolPage();
	await p.click("shell");
	expect(p.focused()).toBe("tool-q-shell");
	expect(p.escape()).toBe(true);
	expect(p.row("shell").querySelectorAll(".confirm").length).toBe(0);
	await settle();
	expect(p.focused()).toBe("tool-sw-shell");
});

test("Escape closes a delete dialog that is not busy, and leaves one with a request in flight; with nothing open the key is not taken", async () => {
	const s = await setupPage({ delete: { allowed: true, why: "", loses: {} } });
	await s.view();
	expect(s.escape()).toBe(false);
	await fire(s.button("Delete Ops…"), "click");
	expect(s.root.querySelectorAll(".tk-modal").length).toBe(1);
	expect(s.escape()).toBe(true);
	expect(s.root.querySelectorAll(".tk-modal").length).toBe(0);
	await fire(s.button("Delete Ops…"), "click");
	await fire(s.root.querySelector(".tk-modal input")!, "input", { target: { value: "ops" } });
	s.on("DELETE", "/api/personas/ops", () => new Promise(() => {}));
	await fire([...s.root.querySelectorAll(".tk-modal button")].find((b) => b.textContent!.trim() === "Delete Ops")!, "click");
	expect(s.escape()).toBe(false);
	expect(s.root.querySelectorAll(".tk-modal").length, "a delete in flight stays").toBe(1);
});

test("Escape closes one thing at a time: a session confirm before a tool confirm, and confirms before a delete dialog", async () => {
	const p = await toolPage();
	p.S.setup.ops.skills = [{ name: "x", summary: "s", state: "active", reads: 0, last_read: null, body: "b" }];
	p.S.skills.ops = p.S.setup.ops.skills; // the page read its skills when it opened
	p.S.setup.ops.delete = { allowed: true, why: "", loses: {} };
	p.S.personas[1].session = { mode: "continuous", conv: 1, tokens: 100, window: 1000, compact_at: 800 };
	// A session confirm is the page's own and stays open on another tab; the tool confirm opened there is under it.
	await p.view();
	await fire(p.button("New session"), "click");
	await p.view("tools");
	await p.click("shell");
	expect(p.escape()).toBe(true);
	expect(p.row("shell").querySelectorAll(".confirm").length, "the tool confirm is left for the next Escape").toBe(1);
	expect(p.escape()).toBe(true);
	expect(p.row("shell").querySelectorAll(".confirm").length).toBe(0);
	await p.view();
	await fire(p.button("Delete Ops…"), "click");
	await p.view("knowledge");
	await fire(p.button("Delete"), "click");
	expect(p.escape()).toBe(true);
	expect(p.root.querySelectorAll(".tk-modal").length, "the delete dialog stays while a confirm was closed").toBe(1);
	expect(p.escape()).toBe(true);
	expect(p.root.querySelectorAll(".tk-modal").length).toBe(0);
});

test("a form, confirm or dialog open on one bot's Setup does not carry over to another's", async () => {
	const s = await setupPage({ delete: { allowed: true, why: "", loses: {} }, edit: EDIT });
	s.S.personas.push(persona({ id: "news", name: "News" }));
	s.S.setup.news = setupOf({ delete: { allowed: true, why: "", loses: {} }, edit: EDIT });
	s.on("GET", "/api/personas/news/setup", () => s.S.setup.news);
	await s.view();
	await fire(s.button("Edit limits"), "click");
	await fire(s.button("Delete Ops…"), "click");
	expect(s.root.querySelectorAll(".tk-modal").length).toBe(1);
	history.replaceState(null, "", "#/p/news/setup");
	await s.draw();
	expect(pageText(s.root.querySelector(".bar")!)).toMatch(/How News is set up/);
	expect(s.root.querySelectorAll(".tk-modal").length).toBe(0);
	expect(s.root.querySelectorAll(".set-edit").length).toBe(0);
});

// ---- moved from test/ui-main.test.ts and test/state2-ui.test.ts ----

test("a run that stopped partway reads so on Setup's last run, not finished", async () => {
	const s = await setupPage();
	const run = (extra: Record<string, unknown>) => ({ id: "A", persona: "ops", status: "succeeded", started: "2026-11-20T09:00:00", duration_ms: 1000, triggers: ["alex"], consumed: [], ...extra });
	s.S.runs = [run({ context_stopped: true })];
	expect(pageText(await s.view())).toMatch(/Last run\s*stopped partway \(context full\)/);
	s.S.runs = [run({})];
	expect(pageText(await s.view())).toMatch(/Last run\s*finished/);
});

test("the page keeps a switch's focus across a redraw on the same node, and a focus asked for wins over it", async () => {
	const p = await toolPage();
	const old = p.sw("oc");
	old.focus();
	await p.draw();
	expect(p.sw("oc"), "a redraw keeps the switch's node").toBe(old);
	expect(document.activeElement).toBe(old);
	// A focus asked for by the page (the confirmation a tool switch opens) goes first.
	await p.click("shell");
	expect(p.focused(), "the question of the confirmation, not the element that had the focus").toBe("tool-q-shell");
	// A focus asked for on an element the page no longer draws costs nothing: the element that had the focus keeps it.
	(await p.mod("late")).focusOnRender("gone-away");
	await p.draw();
	expect(p.focused(), "the focus did not fall to the body").toBe("tool-q-shell");
});

test("the shell's Escape asks the page on screen: an open Setup confirm closes and the address stays", async () => {
	const s = await setupPage({}, { session: { mode: "continuous", conv: 1, tokens: 100, window: 1000, compact_at: 800 } });
	await s.view();
	await fire(s.button("New session"), "click");
	await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
	expect(s.root.querySelectorAll(".confirm").length, "Escape closed the Setup confirm").toBe(0);
	expect(location.hash).toBe("#/p/ops/setup");
});

test("leaving a Setup page closes its confirms and a delete not yet sent; a delete in flight is there again on coming back", async () => {
	const s = await setupPage({ delete: { allowed: true, why: "", loses: {} }, skills: [{ name: "x", summary: "s", state: "active", reads: 0, last_read: null, body: "b" }] }, { session: { mode: "continuous", conv: 1, tokens: 100, window: 1000, compact_at: 800 } });
	await s.go("#/p/ops/setup");
	await fire(s.button("New session"), "click");
	await fire(s.button("Delete Ops…"), "click");
	await fire(s.root.querySelector(".tk-modal input")!, "input", { target: { value: "ops" } });
	await s.go("#/");
	await s.go("#/p/ops/setup");
	expect(s.root.querySelectorAll(".confirm, .tk-modal").length, "the New session confirm and the typed delete are gone").toBe(0);
	await s.go("#/p/ops/setup/knowledge");
	await fire(s.button("Delete"), "click");
	await s.go("#/");
	await s.go("#/p/ops/setup/knowledge");
	expect(s.root.querySelectorAll(".confirm").length, "and the skill's confirm").toBe(0);
	// A delete in flight: kept while it runs.
	await s.go("#/p/ops/setup");
	await fire(s.button("Delete Ops…"), "click");
	await fire(s.root.querySelector(".tk-modal input")!, "input", { target: { value: "ops" } });
	s.on("DELETE", "/api/personas/ops", () => new Promise(() => {}));
	await fire([...s.root.querySelectorAll(".tk-modal button")].find((b) => b.textContent!.trim() === "Delete Ops")!, "click");
	await s.go("#/");
	await s.go("#/p/ops/setup");
	expect(s.root.querySelectorAll(".tk-modal").length, "kept while the delete runs").toBe(1);
	expect(pageText(s.root.querySelector(".tk-modal")!)).toContain("Deleting…");
});

test("Setup, Knowledge: the archived memory is a read-only block beside memory, and absent when there is none", async () => {
	const s = await setupPage({ memory: "- I am Ops\n", memory_archive: "- 2026-11-01T09:00:00.000Z the old printer was on tray 1\n" });
	await s.view("knowledge");
	expect(s.text()).toMatch(/Archived memory\s*1 line/);
	expect(s.text()).toMatch(/Older notes moved out of its memory when it was full or past their until date/);
	expect(s.text()).toContain("the old printer was on tray 1");
	const none = await setupPage({ memory: "- I am Ops\n" });
	await none.view("knowledge");
	expect(none.text()).not.toMatch(/Archived memory/);
});

/** Ops's Knowledge tab with its memory form: POST .../memory answers with `post`, and a reload shows S as the test left it. */
async function memoryPage(post: (body: Any) => unknown, memoryEdit: Record<string, unknown> = { hash: "a".repeat(64), text: "- I am Ops\n", max_chars: 16000 }) {
	const s = await setupPage({ memory: "- I am Ops\n", memory_edit: memoryEdit });
	const posts: Any[] = [];
	s.on("POST", "/api/personas/ops/memory", (c) => { posts.push(c.body); return post(c.body); });
	const box = () => findAll(s.root, (n) => n.tag === "textarea" && n.attrs["aria-label"] === "Memory")[0];
	await s.view("knowledge");
	return { ...s, posts, box, type: (value: string) => fire(box(), "input", { target: { value } }), press: (label: string) => fire(s.button(label), "click") };
}

test("Setup, Knowledge: Edit memory opens the whole file in a text box and saves it with the hash the page loaded", async () => {
	const p = await memoryPage(() => ({ ok: true, changed: true, hash: "b".repeat(64), moved: 0, over: false }));
	await p.press("Edit memory");
	expect(p.focused()).toBe("setup-edit-memory");
	expect(p.box().attrs.value).toBe("- I am Ops\n");
	expect(p.text()).toMatch(/in every run's prompt up to 16000 characters/);
	await p.type("- I am Ops\n- The printer is on floor 3\n");
	await p.press("Save");
	await settle();
	expect(p.posts).toEqual([{ hash: "a".repeat(64), text: "- I am Ops\n- The printer is on floor 3\n" }]);
	expect(p.box(), "the form closes on success").toBe(undefined);
	expect(p.text()).toMatch(/Saved\. Ops sees it from its next run\./);
});

test("Setup, Knowledge: a stale hash keeps the typed text, shows what memory holds now, and the next Save goes with the fresh hash", async () => {
	let n = 0;
	const p = await memoryPage(() => (n++ === 0
		? { status: 409, json: { error: "Ops saved to its memory while this page was open. Your text is kept, and what its memory holds now is under it: take in what you want to keep and save again.", hash: "c".repeat(64), text: "- I am Ops\n- 2026-12-04T10:00:00.000Z a note it saved\n" } }
		: { ok: true, changed: true, hash: "d".repeat(64), moved: 0, over: false }));
	await p.press("Edit memory");
	await p.type("- I am Ops, edited\n");
	await p.press("Save");
	await settle();
	expect(p.box().attrs.value, "a refusal keeps the text").toBe("- I am Ops, edited\n");
	expect(p.text()).toMatch(/saved to its memory while this page was open/);
	expect(p.text()).toMatch(/What its memory holds now[\s\S]*a note it saved/);
	await p.press("Save");
	await settle();
	expect(p.posts.map((b: Any) => b.hash)).toEqual(["a".repeat(64), "c".repeat(64)]);
	expect(p.box()).toBe(undefined);
});

test("Setup, Knowledge: while the persona runs, Save is off with a note; a 409 for a run keeps the typed text", async () => {
	const p = await memoryPage(() => ({ status: 409, json: { error: "Ops is running; save when it finishes. Your text is kept.", running: true } }));
	await p.press("Edit memory");
	await p.type("- I am Ops, edited\n");
	p.S.personas = p.S.personas.map((x: Any) => (x.id === "ops" ? { ...x, running: true } : x));
	await p.draw();
	expect(p.button("Save").attrs.disabled !== undefined || (p.button("Save") as Any).disabled).toBeTruthy();
	expect(p.text()).toMatch(/Ops is running; save when it finishes\./);
	p.S.personas = p.S.personas.map((x: Any) => (x.id === "ops" ? { ...x, running: false } : x));
	await p.draw();
	await p.press("Save");
	await settle();
	expect(p.box().attrs.value).toBe("- I am Ops, edited\n");
	expect(p.text()).toMatch(/is running; save when it finishes\. Your text is kept\./);
	expect(p.text()).not.toMatch(/What its memory holds now/);
});
