// What stays in node of the apps tabs: their addresses and a plugin page's Remove. The tabs themselves are React: web/apps/Apps.test.tsx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { between, uiFile } from "./ui-source.ts";
import { findAll, fire, mod, pageText, persona, startPage, hostMod } from "./ui-dom.ts";


test("Apps: #/settings/apps opens it, and the old #/apps and #/settings/connections redirect to it while #/settings is the Settings page", async (t) => {
	const { page } = await startPage(t);
	const { route } = await mod("router");
	page.location.hash = "#/settings/apps";
	assert.deepEqual(route(), { view: "apps" });
	assert.deepEqual(page.location.replaced, []);
	page.location.hash = "#/settings";
	assert.deepEqual(route(), { view: "settings", tab: "general" }, "Settings is its own page now (test/ui-settings.test.ts)");
	assert.deepEqual(page.location.replaced, []);
	page.location.hash = "#/settings/connections";
	assert.deepEqual(route(), { view: "apps" });
	assert.deepEqual(page.location.replaced, ["#/settings/apps"], "the address is replaced, so back does not return to the old one");
	// Apps, About you and Review were pages of their own: their old addresses land on the tab.
	for (const v of ["apps", "about", "review"]) {
		page.location.replaced.length = 0;
		page.location.hash = "#/" + v;
		assert.deepEqual(route(), { view: v });
		assert.deepEqual(page.location.replaced, ["#/settings/" + v]);
	}
	const code = (await import("./ui-source.ts")).uiSource();
	assert.ok(!/SETTINGS/.test(code), "the old Settings table is gone");
	assert.ok(!/href[^\n]*#\/settings\/connections|link\("#\/settings\/connections"/.test(code), "no link to the old address");
});

test("Apps split: a plugin page without removeApp leaves Remove to the core's delete dialog", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const plugins = await hostMod();
	plugins.setImporter(async () => ({ view: () => null }));
	S.pages = [{ plugin: "composio", id: "catalogue", label: "Composio", module: "composio.js", styles: [], place: "apps" }];
	await plugins.loadAppsTab({ view: "apps", plugin: "composio", page: "catalogue" });
	assert.equal(plugins.pluginRemovesApp("composio", "composio-gmail"), false);
	assert.equal(plugins.pluginRemovesApp("other", "other-x"), false, "a plugin with no apps tab removes nothing");
});
