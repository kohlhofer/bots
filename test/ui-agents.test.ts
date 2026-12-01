// The Agents page (plugins/mcp-server/ui/agents.js): the agents let in, letting one in shows its token once with the command for Claude Code,
// and Revoke asks first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fire, findAll, mod, pageText, pluginMod, startPage } from "./ui-dom.ts";

test("Let in shows the token once with the address and the Claude Code command; Done hides it, and Revoke asks before it shuts the agent out", async (t) => {
	await startPage(t);
	const ag = await pluginMod("mcp-server", "agents.js");
	const dom = await mod("dom");
	ag.resetForTest();
	t.after(() => ag.resetForTest());
	const sent: [string, unknown][] = [];
	let clients = [{ id: "C1", name: "Codex", created: "2026-11-30T10:00:00Z", last_used: null, requests: 0 }];
	const asked: { title: string; run: () => Promise<void> }[] = [];
	const ctx = {
		h: dom.h,
		rerender: () => {},
		withBar: (_bar: unknown, main: unknown) => main,
		barView: () => null,
		time: (iso: string) => `at ${iso}`,
		plural: (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`,
		confirm: (o: { title: string; run: () => Promise<void> }) => asked.push(o),
		api: async (path: string, opts?: { method?: string; body?: string }) => {
			sent.push([path, opts?.body ? JSON.parse(opts.body) : undefined]);
			if (path === "clients" && opts?.method === "POST") {
				const c = { id: "C2", name: "Claude Code", created: "2026-11-30T11:00:00Z", last_used: null, requests: 0 };
				clients = [...clients, c];
				return { client: c, token: "bots_agent_abc", endpoint: "/plugins/mcp-server/mcp" };
			}
			if (path === "clients") return { clients, endpoint: "/plugins/mcp-server/mcp" };
			if (path.endsWith("/revoke")) return ((clients = clients.filter((c) => !path.includes(c.id))), { ok: true });
			throw new Error(`unrouted ${path}`);
		},
	};
	await ag.load(ctx);
	let v = ag.view(ctx);
	assert.match(pageText(v), /Codex/);
	assert.match(pageText(v), /not used yet\s+·\s+0 requests/);
	assert.doesNotMatch(pageText(v), /bots_agent_/);

	const input = findAll(v, (n) => n.tag === "input" && n.attrs["data-key"] === "mcp-server:name")[0];
	input.value = "Claude Code";
	fire(input, "input");
	fire(findAll(v, (n) => n.tag === "button" && pageText(n).trim() === "Let in")[0], "click");
	for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
	for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
	assert.deepEqual(sent.find(([p, b]) => p === "clients" && b), ["clients", { name: "Claude Code" }]);
	v = ag.view(ctx);
	const text = pageText(v);
	assert.match(text, /Claude Code is let in/);
	assert.match(text, /only time the token is shown/);
	assert.match(text, /claude mcp add --transport http bots \S+\/plugins\/mcp-server\/mcp --header "Authorization: Bearer bots_agent_abc"/);
	fire(findAll(v, (n) => n.tag === "button" && pageText(n).trim() === "Done")[0], "click");
	v = ag.view(ctx);
	assert.doesNotMatch(pageText(v), /bots_agent_abc/, "the token is gone once Done is pressed");

	fire(findAll(v, (n) => n.tag === "button" && pageText(n).trim() === "Revoke")[0], "click");
	assert.equal(asked.length, 1);
	assert.equal(asked[0].title, "Revoke Codex?");
	assert.ok(!sent.some(([p]) => p.endsWith("/revoke")), "nothing is revoked before the dialog's Revoke");
	await asked[0].run();
	assert.ok(sent.some(([p]) => p === "clients/C1/revoke"));
	assert.doesNotMatch(pageText(ag.view(ctx)), /Codex/);
});

test("Agents is a Settings tab of its own, before System, while the plugin is loaded: the page alone, no apps table, and its 0.5.0 address lands there", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { route } = await mod("router");
	const plugins = await mod("plugins");
	const { settingsNav, settingsView } = await mod("settings");
	plugins.setImporter(async () => ({ view: (ctx: { h: (...a: unknown[]) => unknown }) => ctx.h("p", {}, "the agents let in") }));
	const navNames = () => findAll(settingsNav(), (n) => n.tag === "a").map((a) => pageText(a).trim());
	S.pages = [];
	assert.ok(!navNames().includes("Agents"), "no Agents tab while the plugin is not loaded");
	S.pages = [{ plugin: "mcp-server", id: "agents", label: "Agents", module: "agents.js", styles: [], place: "settings" }];
	assert.deepEqual(plugins.sidebarPages(), [], "it is not in the sidebar");
	const names = navNames();
	assert.deepEqual(names.slice(-2), ["Agents", "System"], "its tab comes right before System");
	assert.equal(findAll(settingsNav(), (n) => n.tag === "a" && pageText(n).trim() === "Agents")[0].attrs.href, "#/settings/plugin/mcp-server/agents");

	page.location.hash = "#/plugin/mcp-server/agents";
	assert.deepEqual(route(), { view: "apps", plugin: "mcp-server", page: "agents" }, "the sidebar page's old address opens the tab");
	assert.equal(page.location.hash, "#/settings/plugin/mcp-server/agents");

	await plugins.loadAppsTab(route());
	const text = pageText(settingsView());
	assert.match(text, /the agents let in/);
	assert.doesNotMatch(text, /The services the bots use/, "no apps table or its intro on a plugin's own settings tab");
});
