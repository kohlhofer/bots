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
