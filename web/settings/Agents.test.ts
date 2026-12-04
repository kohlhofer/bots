// A plugin's tabs in the Settings sections: a page placed in Settings (the mcp-server plugin's Agents) before System, and a plugin that adds
// apps (Composio) right after MCP & APIs (moved from test/ui-agents.test.ts and test/ui-apps.test.ts).
import assert from "node:assert/strict";
import { test } from "vitest";
import { findAll, pageText } from "../test/legacy-dom.ts";
import { shellPage } from "../test/page.ts";

test("Agents is a Settings tab of its own, before System, while the plugin is loaded: the page alone, no apps table, and its 0.5.0 address lands there", async () => {
	const s = await shellPage();
	const plugins = await import("../plugins/host.ts");
	const { route } = await s.mod("router");
	plugins.setImporter(async () => ({ view: (ctx: { h: (...a: unknown[]) => unknown }) => ctx.h("p", {}, "the agents let in") }));
	s.on("GET", "/api/settings", () => ({ model: { configured: false, state: "unreachable" }, plugins: { key: "listed", items: [], missing: [] }, computer: { house: "~", secrets: { kind: "keychain" } } }));
	await s.go("#/settings");
	const nav = () => s.root.querySelector('nav[aria-label="Settings sections"]')!;
	const navNames = () => findAll(nav(), (n) => n.tag === "a").map((a) => pageText(a).trim());
	s.S.pages = [];
	await s.draw();
	assert.ok(!navNames().includes("Agents"), "no Agents tab while the plugin is not loaded");
	s.S.pages = [{ plugin: "mcp-server", id: "agents", label: "Agents", module: "agents.js", styles: [], place: "settings" }];
	await s.draw();
	assert.deepEqual(plugins.sidebarPages(), [], "it is not in the sidebar");
	assert.deepEqual(navNames().slice(-2), ["Agents", "System"], "its tab comes right before System");
	assert.equal(findAll(nav(), (n) => n.tag === "a" && pageText(n).trim() === "Agents")[0].attrs.href, "#/settings/plugin/mcp-server/agents");

	s.at("#/plugin/mcp-server/agents");
	assert.deepEqual(route(), { view: "apps", plugin: "mcp-server", page: "agents" }, "the sidebar page's old address opens the tab");
	assert.equal(location.hash, "#/settings/plugin/mcp-server/agents");
	await plugins.loadAppsTab(route());
	await s.draw();
	const text = pageText(s.root.querySelector("main.set-page")!);
	assert.match(text, /the agents let in/);
	assert.doesNotMatch(text, /The services the bots use/, "no apps table or its intro on a plugin's own settings tab");
});

test("a plugin that adds apps has a Settings tab of its own, right after MCP & APIs, while it is loaded", async () => {
	const s = await shellPage();
	s.on("GET", "/api/settings", () => ({ model: { configured: false, state: "unreachable" }, plugins: { key: "listed", items: [], missing: [] }, computer: { house: "~", secrets: { kind: "keychain" } } }));
	await s.go("#/settings/apps");
	const nav = () => s.root.querySelector('nav[aria-label="Settings sections"]')!;
	const navNames = () => findAll(nav(), (n) => n.tag === "a").map((a) => pageText(a).trim());
	s.S.pages = [];
	await s.draw();
	assert.ok(!navNames().includes("Composio"), "no Composio tab while the plugin is not loaded");
	s.S.pages = [{ plugin: "composio", id: "catalogue", label: "Composio", module: "composio.js", styles: [], place: "apps" }];
	await s.draw();
	const tabs = findAll(nav(), (n) => n.tag === "a");
	assert.deepEqual(tabs.map((a) => pageText(a).trim()).slice(3, 5), ["MCP & APIs", "Composio"], "its tab comes right after MCP & APIs");
	assert.equal(tabs[4].attrs.href, "#/settings/plugin/composio/catalogue");
});

test("the Agents tab, written with the SDK: Let in shows the token once with the Claude Code command, Done hides it, and Revoke asks first", async () => {
	const { act } = await import("react");
	const { settle, words } = await import("../test/page.ts");
	const path = await import("node:path");
	const s = await shellPage();
	const ag = await import(/* @vite-ignore */ path.join(import.meta.dirname, "..", "..", "plugins", "mcp-server", "ui", "agents.js"));
	(await import("../plugins/host.ts")).setImporter(async () => ag);
	s.on("GET", "/api/settings", () => ({ model: { configured: false, state: "unreachable" }, plugins: { key: "listed", items: [], missing: [] }, computer: { house: "~", secrets: { kind: "keychain" } } }));
	let clients = [{ id: "C1", name: "Codex", created: "2026-11-30T10:00:00Z", last_used: null, requests: 0 }];
	s.on("GET", "/api/plugins/mcp-server/clients", () => ({ clients, endpoint: "/plugins/mcp-server/mcp" }));
	s.on("POST", "/api/plugins/mcp-server/clients", (c) => {
		const made = { id: "C2", name: c.body.name, created: "2026-11-30T11:00:00Z", last_used: null, requests: 0 };
		clients = [...clients, made];
		return { client: made, token: "bots_agent_abc", endpoint: "/plugins/mcp-server/mcp" };
	});
	s.on("POST", /^\/api\/plugins\/mcp-server\/clients\/[^/]+\/revoke$/, (c) => ((clients = clients.filter((x) => !c.path.includes(x.id))), { ok: true }));
	s.S.pages = [{ plugin: "mcp-server", id: "agents", label: "Agents", module: "agents.js", styles: [], place: "settings" }];
	await s.go("#/settings/plugin/mcp-server/agents");
	await settle(8);
	const page = () => s.root.querySelector(".ag-page")!;
	assert.match(words(page()), /Codex/);
	assert.match(words(page()), /not used yet · 0 requests/);
	const input = page().querySelector('input[data-key="mcp-server:name"]') as HTMLInputElement;
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Claude Code");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const button = (text: string, root: Element = page()) => [...root.querySelectorAll("button")].find((b) => b.textContent!.trim() === text) as HTMLButtonElement;
	await act(async () => { button("Let in").click(); });
	await settle(8);
	assert.deepEqual(s.calls.find((c) => c.method === "POST" && c.path === "/api/plugins/mcp-server/clients")!.body, { name: "Claude Code" });
	assert.match(words(page()), /Claude Code is let in/);
	assert.match(words(page()), /claude mcp add --transport http bots \S+\/plugins\/mcp-server\/mcp --header "Authorization: Bearer bots_agent_abc"/);
	await act(async () => { button("Done").click(); });
	assert.doesNotMatch(words(page()), /bots_agent_abc/, "the token is gone once Done is pressed");
	const codexRow = [...page().querySelectorAll("li.ag-row")].find((li) => /Codex/.test(li.textContent!))!;
	await act(async () => { button("Revoke", codexRow).click(); });
	await settle(4);
	assert.ok(!s.calls.some((c) => c.path.endsWith("/revoke")), "nothing is revoked before the dialog's Revoke");
	await act(async () => { (document.getElementById("dlg-go") as HTMLButtonElement).click(); });
	await settle(8);
	assert.ok(s.calls.some((c) => c.path === "/api/plugins/mcp-server/clients/C1/revoke"));
	assert.doesNotMatch(words(page()), /Codex/);
});
