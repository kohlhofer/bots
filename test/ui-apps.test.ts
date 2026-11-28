// The Apps page and the app rows a persona's Setup page shows: the real modules over a fake document and a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { between, uiFile } from "./ui-source.ts";
import { findAll, fire, mod, pageText, persona, startPage } from "./ui-dom.ts";

const connInfo = (over: Record<string, unknown> = {}) => ({ store: "", invalid: {}, local: true, port: undefined, machine: "", file: "~/.config/bots/connections.json", error: "", version: "v1", writable: true, read_only: "", reserved: [], ...over });
const slots = [{ slot: "secret", set: true }];
const wrap = (x: unknown) => ({ tag: "wrap", attrs: {} as Record<string, unknown>, kids: ([] as unknown[]).concat(x).filter(Boolean) as never[] });
const app = (name: string) => ({ name, type: "api", auth: "bearer", status: "ready", slots, host: "h", held_by: [], last_used: null, last_error: null });
const appsCode = () => uiFile("js/conn.js") + uiFile("js/apps.js");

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

test("Apps: a status in words with its tone; a static secret that is set says Set, and a failing latest call overrides", async (t) => {
	await startPage(t);
	const { connectionStatus: status } = await mod("apps");
	assert.deepEqual(status({ auth: "bearer", status: "ready", slots }), { text: "Set", tone: "ok", failed: false });
	assert.deepEqual(status({ auth: "none", status: "ready", slots: [] }), { text: "No credential", tone: "ok", failed: false });
	assert.deepEqual(status({ auth: "oauth2_code", status: "ready", slots }), { text: "Connected", tone: "ok", failed: false });
	assert.deepEqual(status({ auth: "bearer", status: "not_set", slots }), { text: "Not set", tone: "warn", failed: false });
	assert.deepEqual(status({ auth: "oauth2_code", status: "needs_connect", slots }), { text: "Not connected", tone: "warn", failed: false });
	assert.deepEqual(status({ auth: "oauth2_code", status: "needs_reconnect", slots }), { text: "Sign-in expired", tone: "accent", failed: false });
	assert.deepEqual(status({ auth: "bearer", status: "keychain_locked", slots }), { text: "Keychain locked", tone: "accent", failed: false });
	assert.equal(status({ auth: "bearer", status: "external", keychain: { service: "uicheck", account: "ext" }, slots: [] }).text, "Uses Keychain item uicheck/ext");
	const failing = { auth: "bearer", status: "ready", slots, last_used: { at: "2026-11-15T09:00:00" }, last_error: { at: "2026-11-15T09:30:00" } };
	assert.deepEqual(status(failing), { text: "Last call failed", tone: "warn", failed: true });
	assert.equal(status({ ...failing, last_used: { at: "2026-11-15T10:00:00" } }).text, "Set", "a use after the failure clears it");
	assert.equal(status({ ...failing, status: "keychain_locked" }).text, "Keychain locked", "a worse state is not hidden by it");
	assert.equal(status({ ...failing, last_set: { at: "2026-11-15T09:45:00", slot: "secret", action: "set" } }).text, "Set", "a change after the failure clears it");
	assert.equal(status({ ...failing, last_set: { at: "2026-11-15T09:15:00", slot: "secret", action: "set" } }).text, "Last call failed", "a change before it does not");
});

/** saveSecret over a fake server, with what the page keeps around it. */
async function secretRun(t: Parameters<typeof startPage>[0], handler: (c: { path: string; body: unknown }, fieldAtSend: () => string) => unknown, input: { value: string }) {
	const started = await startPage(t);
	const { S } = await mod("state");
	const { secretFields } = await mod("conn");
	const { saveSecret, secretProblem } = await mod("apps") as { saveSecret: (n: string, s: string, i: { value: string }, ui: Record<string, unknown>) => Promise<void>; secretProblem: unknown };
	void secretProblem;
	S.connections = [{ name: "gh", status: "not_set" }];
	secretFields.set("gh.secret", {});
	started.page.on("POST", /^\/api\/connections\//, (c) => handler(c, () => input.value) as never);
	return { ...started, S, secretFields, saveSecret };
}

test("Apps: the field's value is checked, emptied before the request leaves, never in the path, and gone after a success and after a failure", async (t) => {
	const input = { value: "" };
	const calls: { path: string; method: string; body: unknown; fieldAtSend: string }[] = [];
	const ok = await secretRun(t, (c, field) => { calls.push({ path: c.path, method: "POST", body: c.body, fieldAtSend: field() }); return { ok: true, connection: { name: "gh", status: "ready" } }; }, input);
	input.value = "ghp_typed0123456789";
	const ui: Record<string, unknown> = { open: true, pending: false, msg: "" };
	await ok.saveSecret("gh", "secret", input, ui);
	assert.equal(calls.length, 1);
	assert.deepEqual([calls[0].path, calls[0].method, calls[0].body], ["/api/connections/gh/secrets/secret", "POST", { value: "ghp_typed0123456789" }]);
	assert.equal(calls[0].fieldAtSend, "", "the field was emptied before the request");
	assert.equal(input.value, "");
	assert.deepEqual([ui.open, ui.pending, ui.msg], [false, false, ""]);
	assert.equal(ok.secretFields.has("gh.secret"), false, "the field is dropped");
	assert.equal(ok.S.connections[0].status, "ready", "the row shows what the server answered");
	// A refusal by the server: the field stays empty, the error line is the server's sentence, nothing of the value is in the path.
	const paths: string[] = [];
	const fail = await secretRun(t, (c) => { paths.push(c.path); return { status: 500, json: { error: "The login Keychain is locked. Unlock it on the computer bots runs on and try again. Nothing was changed." } }; }, input);
	input.value = "ghp_typed0123456789";
	const ui2: Record<string, unknown> = { open: true, pending: false, msg: "" };
	await fail.saveSecret("gh", "secret", input, ui2);
	assert.ok(paths.every((p) => !p.includes("typed")), "no value in the path");
	assert.equal(input.value, "");
	assert.equal(ui2.msg, "The login Keychain is locked. Unlock it on the computer bots runs on and try again. Nothing was changed.");
	assert.deepEqual([ui2.open, ui2.pending], [true, false], "the field stays open to type again");
	// A value the server would refuse is stopped here: nothing is sent and what was typed stays.
	const never = await secretRun(t, () => ({ ok: true }), input);
	never.page.calls.length = 0;
	for (const bad of ["", " lead", "trail ", "new\nline", "x".repeat(1500)]) {
		input.value = bad;
		const ui3: Record<string, unknown> = { open: true, pending: false, msg: "" };
		await never.saveSecret("gh", "secret", input, ui3);
		assert.equal(input.value, bad, "kept for correction");
		assert.notEqual(ui3.msg, "");
	}
	assert.deepEqual(never.page.calls, [], "nothing is sent");
	const { secretProblem: problem } = await mod("conn");
	assert.equal(problem("ghp_fine0123456789"), "");
	assert.equal(problem("é".repeat(600)), "", "a rough cap in bytes: 1200 bytes pass");
});

test("Apps: Delete asks in the dialog, sends the version with release, drops the row on success and shows the server's sentence in the dialog on a refusal", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { connState } = await mod("conn");
	const apps = await mod("apps");
	const dialog = await mod("dialog");
	const run = async (reply: () => unknown) => {
		S.connections = [app("gh"), app("other")];
		S.connInfo = connInfo({ version: "v1" });
		connState.gh = {};
		page.calls.length = 0;
		page.on("DELETE", "/api/connections/gh", reply as never);
		apps.askDelete(S.connections[0]);
		assert.equal(page.calls.length, 0, "asking sends nothing");
		const view = dialog.dialogView();
		assert.match(pageText(view), /Delete gh\?/);
		const go = findAll(view, (n) => n.attrs.id === "dlg-go")[0];
		fire(go, "click");
		await new Promise((r) => setImmediate(r));
		await new Promise((r) => setImmediate(r));
		return { call: page.calls[0], view: dialog.dialogView() };
	};
	const ok = await run(() => ({ version: "v2", released: ["dev"] }));
	assert.deepEqual([ok.call.path, ok.call.method, ok.call.body], ["/api/connections/gh", "DELETE", { version: "v1", release: true }]);
	assert.deepEqual(S.connections.map((c: { name: string }) => c.name), ["other"]);
	assert.equal(S.connInfo.version, "v2");
	assert.equal("gh" in connState, false);
	assert.equal(ok.view, null, "the dialog closes when it is done");
	await run(() => ({ version: "v2", keychain_left: ["secret"] }));
	assert.match(pageText(wrap(apps.appsSection())), /gh is deleted, but the Keychain would not remove secret/);
	const held = await run(() => ({ status: 409, json: { error: "gh is held by dev in a way only Admin changes. Ask Admin to take it from that persona first, then delete it." } }));
	assert.match(pageText(held.view), /gh is held by dev in a way only Admin changes/, "the refusal is shown in the dialog, which stays open");
	assert.deepEqual([connState.gh.pending, S.connections.length], [false, 2], "the row stays");
	assert.equal(dialog.closeDialog(), true);
	assert.equal(dialog.dialogView(), null);
});

test("Apps: the delete dialog says who loses the app first and who only Admin can take it from", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { deleteWords } = await mod("apps");
	S.connInfo = connInfo();
	const g = (persona: string, via: string) => ({ persona, via, reads: [], writes: [] });
	const words = deleteWords({ ...app("composio-gmail"), held_by: [g("frontdesk", "mcp"), g("chief", "mcp"), g("dev", "connection_call")] }).filter(Boolean).join(" ");
	assert.match(words, /removed from the Keychain/);
	assert.match(words, /taken from frontdesk and chief first/i);
	assert.match(words, /dev holds it through a grant only Admin changes/i);
	assert.deepEqual(deleteWords(app("free")).filter(Boolean).length, 1, "nobody holds it: only what is removed");
});

test("Apps: the form builds the file's own shape for each kind, and never sends a keychain item or a shell field", async (t) => {
	await startPage(t);
	const { buildDefinition, formSlots } = await mod("apps");
	const base = { name: "gh", type: "api", url: "https://api.example.com/v1", description: "", auth: "bearer", a: {}, headers: "Accept: application/json\nX-Version: 3", ops: [{ name: "get", method: "GET", path: "/x/{id}", query: "state per_page", body: false, read: true }, { name: "make", method: "POST", path: "/x", query: "", body: true, read: false }, { name: "", method: "GET", path: "", query: "", body: false, read: true }], reads: "", msg: "" };
	const api = buildDefinition(base);
	assert.deepEqual(api.definition, { type: "api", base_url: "https://api.example.com/v1", auth: { kind: "bearer" }, headers: { Accept: "application/json", "X-Version": "3" }, operations: { get: { method: "GET", path: "/x/{id}", query: ["state", "per_page"], read: true }, make: { method: "POST", path: "/x", body: true } } });
	const mcp = buildDefinition({ ...base, type: "mcp", url: "https://mcp.example.com/mcp", description: "Notes", reads: "list\n search \n" });
	assert.deepEqual(mcp.definition, { type: "mcp", url: "https://mcp.example.com/mcp", description: "Notes", auth: { kind: "bearer" }, reads: ["list", "search"] });
	const code = buildDefinition({ ...base, auth: "oauth2_code", a: { authorize_url: "https://x/a", token_url: "https://x/t", client_id: "id", scopes: "a b", token_auth: "none", authorize_params: "access_type=offline", redirect_uri: "" } });
	assert.deepEqual(code.definition.auth, { kind: "oauth2_code", token_url: "https://x/t", client_id: "id", scopes: ["a", "b"], token_auth: "none", authorize_url: "https://x/a", authorize_params: { access_type: "offline" } });
	assert.deepEqual(buildDefinition({ ...base, auth: "header", a: { name: "X-Api-Key", prefix: "Token " } }).definition?.auth, { kind: "header", name: "X-Api-Key", prefix: "Token " });
	assert.deepEqual(buildDefinition({ ...base, auth: "basic", a: { username: "me" } }).definition?.auth, { kind: "basic", username: "me" });
	assert.deepEqual(formSlots({ ...base, auth: "none", a: {} }), []);
	assert.deepEqual(formSlots({ ...base, auth: "bearer", a: {} }), ["secret"]);
	assert.deepEqual(formSlots({ ...base, auth: "oauth2_code", a: { token_auth: "none" } }), []);
	assert.deepEqual(formSlots({ ...base, auth: "oauth2_code", a: { token_auth: "basic" } }), ["client_secret"]);
	// What it cannot build says why, in words.
	assert.match(buildDefinition({ ...base, name: " " }).problem ?? "", /Fill in the name/);
	assert.match(buildDefinition({ ...base, url: "" }).problem ?? "", /Fill in the address/);
	assert.match(buildDefinition({ ...base, headers: "no colon" }).problem ?? "", /Name: value/);
	assert.match(buildDefinition({ ...base, ops: [] }).problem ?? "", /at least one operation/);
	// No field of the form can carry a keychain item or a shell: neither word is in what builds or sends it.
	const src = uiFile("js/apps.js");
	for (const part of [between(src, "function buildDefinition(f) {", "// The slots a new app needs"), between(src, "async function saveApp() {", "function openForm()")]) assert.doesNotMatch(part, /keychain|shell/i);
});

test("Apps: Add app saves the definition first, then the typed secrets (emptied before they leave), then starts Connect for a sign-in; each failure says what is left to do", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { connUi, secretFields } = await mod("conn");
	const apps = await mod("apps");
	const run = async (reply: (path: string) => unknown) => {
		page.calls.length = 0;
		for (const k of [...secretFields.keys()]) secretFields.delete(k);
		const field = { value: "cs_typed0123456789" };
		const stale = { value: "typed_for_another_kind" };
		secretFields.set("new.client_secret", field);
		secretFields.set("new.secret", stale);
		S.connections = [];
		S.connInfo = connInfo({ version: "v1" });
		delete (await mod("conn")).connState.cal;
		const form = apps.openForm();
		Object.assign(form, { name: "cal", url: "https://api.example.com/v1", auth: "oauth2_code", a: { token_auth: "basic", authorize_url: "https://x/a", token_url: "https://x/t", client_id: "id" }, ops: [{ name: "get", method: "GET", path: "/x", query: "", body: false, read: true }] });
		page.on("POST", /^\/api\/connections/, ((c: { path: string }) => reply(c.path)) as never);
		await apps.saveApp();
		return { calls: page.calls.map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body)}`), field, stale, form, shown: pageText(wrap(apps.appsSection())) };
	};
	const good = await run((path) => (path === "/api/connections" ? { connection: { ...app("cal"), auth: "oauth2_code", status: "not_set" }, version: "v2" } : path.endsWith("/connect") ? { url: "https://provider.example/auth" } : { ok: true, connection: { ...app("cal"), auth: "oauth2_code", status: "needs_connect" } }));
	const def = apps.buildDefinition({ name: "cal", type: "api", url: "https://api.example.com/v1", description: "", auth: "oauth2_code", a: { token_auth: "basic", authorize_url: "https://x/a", token_url: "https://x/t", client_id: "id" }, headers: "", ops: [{ name: "get", method: "GET", path: "/x", query: "", body: false, read: true }], reads: "" }).definition;
	assert.equal(good.calls[0], `POST /api/connections ${JSON.stringify({ name: "cal", definition: def, version: "v1" })}`);
	assert.equal(good.calls[1], `POST /api/connections/cal/secrets/client_secret ${JSON.stringify({ value: "cs_typed0123456789" })}`);
	assert.equal(good.field.value, "", "emptied");
	assert.deepEqual([...secretFields.keys()], [], "no new.* field is kept for the next form, the one of another kind included");
	assert.equal(good.stale.value, "", "a value typed under another kind is emptied and never sent");
	assert.ok(good.calls.every((c) => !c.includes("typed_for_another_kind")));
	assert.equal(S.connInfo.version, "v2");
	assert.deepEqual(good.calls.slice(2), ["POST /api/connections/cal/connect {}"], "Connect starts once the client secret is in");
	assert.ok(!findAll(wrap(apps.appsSection()), (n) => n.attrs["aria-label"] === "Add app").length, "the form is closed");
	const refused = await run(() => ({ status: 409, json: { error: "There is already an app called cal." } }));
	assert.equal(refused.calls.length, 1, "no secret is sent for an app that was not added");
	assert.equal(refused.form.msg, "There is already an app called cal.");
	assert.equal(refused.field.value, "cs_typed0123456789", "what was typed stays for another try");
	const half = await run((path) => (path === "/api/connections" ? { connection: { ...app("cal"), auth: "oauth2_code", status: "not_set" }, version: "v2" } : { status: 500, json: { error: "The login Keychain is locked." } }));
	assert.match(String(connUi("cal").msg), /cal is added, but its client secret was not stored: The login Keychain is locked\./);
	assert.ok(!half.calls.some((c) => c.endsWith("/connect {}")), "no Connect after a failed secret");
});

test("Apps: the secret field is a password input off the autofill lists with a data-key, in no form and with no maxlength, and the page never opens a window", async (t) => {
	const { page } = await startPage(t);
	const { secretField } = await mod("apps");
	const el = secretField("Secret of gh", "gh.secret", () => {});
	assert.equal(el.attrs.type, "password");
	assert.deepEqual([el.attrs.autocomplete, el.attrs.autocapitalize, el.attrs.spellcheck, el.attrs["data-1p-ignore"], el.attrs["data-lpignore"], el.attrs["data-key"]], ["off", "off", "false", true, "true", "secret:gh.secret"]);
	assert.equal(secretField("Secret of gh", "gh.secret", () => {}), el, "the same node comes back for the same key, so a render does not wipe what is typed");
	assert.ok(appsCode().length > 5000);
	assert.doesNotMatch(appsCode(), /<form|h\("form"|maxlength/);
	assert.doesNotMatch(appsCode(), /window\.open\(/);
	void page;
});

test("Apps: a write in flight says it waits and cannot be saved twice; a page that is not on this Mac gets the link to the computer bots runs on, not a field, and no terminal line", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { connUi } = await mod("conn");
	const { appPanel, appRow, appsSection } = await mod("apps");
	const x = { name: "gh", type: "api", auth: "bearer", status: "ready", slots, host: "h", held_by: [], editable: true };
	const ui = connUi("gh");
	Object.assign(ui, { open: true, slot: "secret", pending: true });
	const busy = pageText(wrap(appPanel(x, { local: true })));
	assert.ok(busy.includes("Waiting for the Keychain…"));
	assert.equal(findAll(wrap(appPanel(x, { local: true })), (n) => n.tag === "button" && pageText(n) === "Save")[0].disabled, true, "a save in flight cannot be sent twice");
	assert.equal(findAll(wrap(appPanel(x, { local: false })), (n) => n.attrs.type === "password").length, 0, "no field unless the page is on this Mac");
	const labels = (info: object) => findAll(wrap(appRow(x, info)), (n) => n.tag === "button").map((b) => pageText(b).trim());
	ui.open = false; ui.pending = false;
	assert.deepEqual(labels({ local: true, writable: true }), ["Replace secret", "Delete", "More"]);
	assert.deepEqual(labels({ local: false, writable: true }), ["More"], "no Set or Replace and no Delete away from this Mac");
	assert.deepEqual(labels({ local: true, writable: false }), ["Replace secret", "More"], "no Delete where it would be refused");
	S.connInfo = connInfo({ local: false, port: undefined });
	S.connections = [x];
	const away = findAll(wrap(appsSection()), () => true);
	const text = away.map((n) => (n as { text?: string }).text ?? "").join(" ");
	assert.ok(text.includes("Secrets and apps are changed on the computer bots runs on, or from your own devices through Tailscale Serve."));
	const link = away.find((n) => n.tag === "a" && /^http/.test(String(n.attrs.href ?? "")))!;
	assert.equal(link.attrs.href, "http://127.0.0.1:7766/#/settings/apps", "the one link to this server's own address");
	S.connInfo = connInfo({ local: true, port: 7123 });
	assert.ok(pageText(wrap(appsSection())).includes("To change an app, delete it and add it again."), "there is no Edit");
	assert.ok(!/node src\/cli\.ts connection set|ssh -t /.test(appsCode()), "no command line in the page's main flow");
	assert.ok(!/Studio|Alex/.test(appsCode()), "wording for any owner, not one machine or person");
});

const formOf = async () => {
	const { S } = await mod("state");
	const apps = await mod("apps");
	S.connInfo = connInfo();
	const f = apps.openForm();
	return { S, f, apps, view: () => apps.appFormView() };
};

test("Add app: a write method never defaults to only reads, and changing the method sets it again", async (t) => {
	await startPage(t);
	const { f, view } = await formOf();
	assert.equal(f.ops[0].method, "GET");
	assert.equal(f.ops[0].read, true, "a GET starts as only reading");
	const method = (v: string) => fire(findAll(view(), (n) => n.attrs["aria-label"] === "Method")[0], "change", { target: { value: v } });
	method("POST");
	assert.deepEqual([f.ops[0].method, f.ops[0].read], ["POST", false], "a POST does not only read");
	method("DELETE");
	assert.equal(f.ops[0].read, false);
	method("GET");
	assert.deepEqual([f.ops[0].method, f.ops[0].read], ["GET", true]);
	method("PATCH");
	fire(findAll(view(), (n) => n.tag === "button" && pageText(n) === "Add operation")[0], "click");
	assert.deepEqual([f.ops[1].method, f.ops[1].read], ["GET", true], "an added operation is a GET that only reads, never a write marked as reading");
	assert.equal(f.ops[0].read, false, "the first one is untouched");
});

test("Add app: a secret typed for one sign-in kind does not follow the owner into another kind, or into the next form", async (t) => {
	await startPage(t);
	const { secretFields } = await mod("conn");
	const { f, view } = await formOf();
	const field = (key: string) => findAll(view(), (n) => n.attrs["data-key"] === "secret:" + key)[0];
	assert.ok(field("new.secret"), "the form shows the secret field of a bearer app");
	const typed = secretFields.get("new.secret");
	typed.value = "ghp_typed_for_the_first_host";
	const pickSignIn = (v: string) => fire(findAll(view(), (n) => n.tag === "select" && n.kids.some((o: { attrs: { value?: string } }) => o.attrs.value === "oauth2_code"))[0], "change", { target: { value: v } });
	pickSignIn("oauth2_client");
	assert.equal(f.auth, "oauth2_client");
	assert.equal(typed.value, "", "the old node is emptied");
	assert.deepEqual([...secretFields.keys()], [], "and forgotten, so the next field is a new one");
	assert.equal(field("new.client_secret").attrs["data-key"], "secret:new.client_secret");
	secretFields.get("new.client_secret").value = "cs_typed";
	pickSignIn("bearer");
	assert.deepEqual([...secretFields.keys()], []);
	assert.equal(f.auth, "bearer");
});

test("Add app: the form says what each sign-in is for, what the secret is, what an operation looks like, and the callback address to register", async (t) => {
	await startPage(t);
	const { S, f, view } = await formOf();
	S.connInfo = connInfo({ port: 7123 });
	f.auth = "bearer";
	const bearer = pageText(view());
	assert.match(bearer, /API key or token/, "the secret slot is called what the owner holds");
	assert.match(bearer, /The usual choice: the service gave you a key or token/);
	assert.match(bearer, /name get_note, GET, \/notes\/\{id\}, which reads one note/, "a worked operation");
	assert.match(bearer, /Query names are the extra \?name=value parameters/);
	assert.match(bearer, /lowercase letters, digits and _, with no -/, "the rule for operation names");
	const helpFor = (auth: string) => { f.auth = auth; return pageText(view()); };
	assert.match(helpFor("none"), /needs no key/);
	assert.match(helpFor("basic"), /user name and a password/);
	assert.match(helpFor("query"), /key in the address/);
	assert.match(helpFor("oauth2_client"), /signs in as itself/);
	assert.match(helpFor("oauth2_code"), /You sign in once at the provider/);
	assert.match(helpFor("header"), /header of its own/);
	assert.match(helpFor("oauth2_code"), /Register these with the provider before you get a client id:\s+http:\/\/127\.0\.0\.1:7123\/oauth\/callback/);
	S.connInfo = connInfo({ port: 7123, callbacks: ["http://127.0.0.1:7123/oauth/callback", "https://box.tail.ts.net:7123/oauth/callback"] });
	assert.match(helpFor("oauth2_code"), /7123\/oauth\/callback\s+https:\/\/box\.tail\.ts\.net:7123\/oauth\/callback/, "and the tailnet one, which a sign-in from another device comes back to");
	assert.doesNotMatch(helpFor("bearer"), /oauth\/callback/);
});

test("Add app: only a GET row can be marked only reads; the box is disabled and unchecked for any other method", async (t) => {
	await startPage(t);
	const { f, view } = await formOf();
	const box = () => findAll(view(), (n) => n.tag === "label" && /only reads/.test(pageText(n)))[0].kids[0];
	assert.ok(!box().attrs.disabled && box().attrs.checked, "a GET: enabled and checked");
	for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
		f.ops[0].method = m;
		f.ops[0].read = true;
		assert.equal(box().attrs.disabled, true, m + " cannot be marked only reads");
		assert.ok(!box().attrs.checked, m + " shows unchecked");
	}
	f.ops[0].method = "GET";
	assert.ok(!box().attrs.disabled);
});

test("Add app: with user name and password the secret field is labelled Password and the help names that label", async (t) => {
	await startPage(t);
	const { f, view } = await formOf();
	f.auth = "basic";
	const text = pageText(view());
	assert.match(text, /Password\s+/);
	assert.doesNotMatch(text, /API key or token/);
	assert.match(text, /The password goes in the field labelled Password/);
	assert.ok(findAll(view(), (n) => n.attrs["data-key"] === "secret:new.secret").length, "the field is still the secret slot");
	f.auth = "bearer";
	assert.match(pageText(view()), /API key or token/);
});

test("Apps: leaving the page clears an open Delete confirm and a message, so a persona's Setup page shows neither", async (t) => {
	await startPage(t);
	const { connState, secretFields, clearSecretFields } = await mod("conn");
	const apps = await mod("apps");
	Object.assign(connState, { gh: { open: true, confirm: true, msg: "Could not delete", url: "https://x.example/auth" }, cal: { open: false, confirm: false, msg: "", url: "" } });
	secretFields.set("gh.secret", { value: "typed" });
	clearSecretFields();
	assert.deepEqual([connState.gh.open, connState.gh.confirm, connState.gh.msg], [false, false, ""]);
	assert.equal(secretFields.size, 0);
	// Leaving Apps does the same, and closes the add form.
	const { S } = await mod("state");
	S.connInfo = connInfo();
	apps.openForm();
	connState.gh.confirm = true;
	secretFields.set("new.secret", { value: "typed" });
	apps.leaveApps();
	assert.equal(connState.gh.confirm, false);
	assert.equal(secretFields.size, 0);
	assert.equal(findAll(wrap(apps.appsSection()), (n) => n.attrs["aria-label"] === "Add app").length, 0, "and the add form is closed");
});

test("Apps: a last error shows only while the row's state says the last call failed, never on a row that is Set or Connected since", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { appRow, connectionStatus } = await mod("apps");
	S.connInfo = connInfo();
	const rows = (x: Record<string, unknown>) => appRow({ name: "gh", type: "api", auth: "bearer", status: "ready", slots, host: "h", held_by: [], ...x }, { local: true, writable: true }).filter(Boolean).map(pageText).join(" ");
	const err = { at: "2026-11-15T09:30:00", error: "The last call failed." };
	assert.match(rows({ last_error: err, last_used: { at: "2026-11-15T09:00:00", persona: "dev" } }), /Last error: The last call failed\./, "the latest call failed");
	assert.doesNotMatch(rows({ last_error: err, last_change: { at: "2026-11-15T10:00:00", action: "connect" } }), /Last error/, "a sign-in or a re-added app since answers it");
	assert.match(rows({ last_error: err, last_change: { at: "2026-11-15T09:00:00", action: "connect" } }), /Last error/, "a change before it does not");
	const base = { auth: "bearer", status: "ready", slots, last_error: err };
	assert.deepEqual([connectionStatus(base).failed, connectionStatus({ ...base, last_error: null }).failed, connectionStatus({ ...base, status: "not_set" }).failed], [true, false, false], "the row reads the flag, not the words");
	assert.doesNotMatch(rows({ last_error: err, last_used: { at: "2026-11-15T10:00:00", persona: "dev" } }), /Last error/, "a later success answers it");
	assert.doesNotMatch(rows({ last_error: err, last_set: { at: "2026-11-15T10:00:00" } }), /Last error/, "a secret set since answers it");
	assert.doesNotMatch(rows({ last_error: err, status: "not_set", slots: [{ slot: "secret", set: false }] }), /Last error/, "a row that says Not set needs no old sentence");
});

test("Apps: an app no persona holds says who to ask, with a link to Admin", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { appRow } = await mod("apps");
	S.personas = [persona({ id: "admin", name: "Admin" }), persona()];
	const x = { name: "gh", type: "api", auth: "bearer", status: "not_set", slots: [{ slot: "secret", set: false }], host: "api.example.com", held_by: [], last_used: null, last_error: null };
	const row = appRow(x, connInfo())[0];
	assert.match(pageText(row), /No persona yet\.\s+Ask Admin\s+to give it to one\./);
	assert.ok(findAll(row, (n) => n.tag === "a" && n.attrs.href === "#/p/admin").length === 1);
});

test("Apps: a row is one line, and the description, the address and each holder's operations show only under More", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { connUi } = await mod("conn");
	const { appRow } = await mod("apps");
	S.personas = [persona({ id: "admin", name: "admin" }), persona({ name: "ops" })];
	const x = { name: "n8n", type: "mcp", auth: "bearer", status: "ready", slots, host: "n8n.example.com", description: "Workflows.", held_by: [{ persona: "ops", via: "mcp", reads: ["search_workflows"], writes: ["execute_workflow"] }], last_used: null, last_error: null };
	const info = connInfo();
	const closed = appRow(x, info);
	assert.equal(closed[1], null, "nothing under a closed row");
	const line = pageText(closed[0]);
	assert.match(line, /ops/, "the holder is named");
	assert.doesNotMatch(line, /search_workflows|n8n\.example\.com|Workflows\./, "no operations, address or description on the line");
	const toggle = findAll(closed[0], (n) => n.tag === "button" && pageText(n) === "More")[0];
	assert.equal(toggle.attrs["aria-expanded"], "false");
	connUi("n8n").more = true;
	const open = appRow(x, info);
	const under = pageText(open[1]);
	assert.match(under, /Workflows\./);
	assert.match(under, /n8n\.example\.com/);
	assert.match(under, /ops \(MCP server\): reads search_workflows; asks you first for execute_workflow/);
	assert.equal(findAll(open[0], (n) => n.tag === "button" && pageText(n) === "Less")[0].attrs["aria-expanded"], "true");
});

test("Apps: where the secrets are files the page says secret store and allows 64 KB; with the Keychain every word and the 1.4 KB limit stay", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const { secretProblem } = await mod("conn");
	const { connectionStatus, appsSection } = await mod("apps");
	const as = (store: string | undefined) => { S.connInfo = store ? { store } : {}; };
	as(undefined);
	assert.equal(secretProblem("a".repeat(1401)), "Too long for the Keychain store (about 1.4 KB at most). Nothing was sent.");
	assert.equal(connectionStatus({ auth: "bearer", status: "keychain_error", slots }).text, "Keychain could not be read");
	as("file");
	assert.equal(secretProblem("a".repeat(1401)), "");
	assert.equal(secretProblem("a".repeat(65537)), "Too long for the secret store (64 KB at most). Nothing was sent.");
	assert.equal(connectionStatus({ auth: "bearer", status: "keychain_error", slots }).text, "Secret store could not be read");
	const intro = (store: string) => { S.connInfo = connInfo({ store }); return pageText(wrap(appsSection())); };
	assert.ok(intro("").includes("Secrets stay in the login Keychain of the computer bots runs on and are never shown here."));
	assert.ok(intro("file").includes("Secrets are kept in files under ~/.config/bots on the computer bots runs on, encrypted with a key kept beside them: anything that runs as you there, and root, can read them. Use full-disk encryption."));
});

test("Apps: an MCP app has a Bots switch per persona; giving one asks first with the server's sentences, and Confirm sends confirm", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const apps = await mod("apps");
	apps.resetForTest();
	const grant = (over: Record<string, unknown> = {}) => ({ persona: "dev", on: false, partial: false, can: true, warnings: ["gives Dev all of notes: every tool asks you first"], notes: [], confirm: true, hash: "h1", ...over });
	const mcpApp = (grants: unknown[]) => ({ ...app("notes"), type: "mcp", grants });
	S.connInfo = connInfo();
	S.connections = [mcpApp([grant(), grant({ persona: "ops", partial: true })]), app("gh")];
	const { connUi } = await mod("conn");
	connUi("notes").assign = true;
	const view = wrap(apps.appsSection());
	const switches = findAll(view, (n) => n.attrs?.role === "switch");
	assert.equal(switches.length, 2, "one per persona of the MCP app; a REST app has none");
	assert.equal(switches[1].attrs.disabled, true, "a persona that holds only some tools is Admin's to change");
	assert.match(pageText(view), /Holds some of its tools/);
	// The first press only opens the confirmation; nothing is sent.
	page.calls.length = 0;
	fire(switches[0], "click");
	assert.equal(page.calls.length, 0);
	assert.match(pageText(wrap(apps.appsSection())), /Gives Dev all of notes: every tool asks you first\./);
	assert.ok(apps.grantUi["notes/dev"].confirm);
	page.on("POST", "/api/personas/dev/apps", (() => ({ ok: true })) as never);
	page.on("GET", "/api/connections", (() => ({ connections: [mcpApp([grant({ on: true, warnings: [] })])], version: "v2", local: true, writable: true, invalid: {} })) as never);
	await apps.setGrant(S.connections[0], S.connections[0].grants[0], true, true);
	const sent = page.calls.find((c: { path: string }) => c.path === "/api/personas/dev/apps");
	assert.deepEqual(sent!.body, { app: "notes", on: true, hash: "h1", confirm: true });
	assert.equal(apps.grantUi["notes/dev"].confirm, null);
	assert.equal(S.connections[0].grants[0].on, true, "the switch shows what the server now says");
	// A refusal that asks for confirmation reopens it; any other shows its sentence.
	page.on("POST", "/api/personas/dev/apps", (() => ({ status: 409, json: { error: "needs your confirmation", warnings: ["w"], notes: [] } })) as never);
	await apps.setGrant(S.connections[0], S.connections[0].grants[0], false, false);
	assert.deepEqual(apps.grantUi["notes/dev"].confirm, { on: false, warnings: ["w"], notes: [] });
	page.on("POST", "/api/personas/dev/apps", (() => ({ status: 409, json: { error: "Dev's setup changed while this page was open." } })) as never);
	await apps.setGrant(S.connections[0], S.connections[0].grants[0], false, true);
	assert.equal(apps.grantUi["notes/dev"].msg, "Dev's setup changed while this page was open.");
});

test("Add MCP server: a name from the address, Look asks the server and shows only what it needs, Add stores a typed token after the app and starts a sign-in", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { secretFields } = await mod("conn");
	const apps = await mod("apps");
	assert.equal(apps.suggestName("https://mcp.linear.app/mcp"), "linear");
	assert.equal(apps.suggestName("https://docs.mcp.cloudflare.com/mcp"), "cloudflare-docs");
	assert.equal(apps.suggestName("https://api.githubcopilot.com/mcp/"), "githubcopilot");
	assert.equal(apps.suggestName("not a url"), "");
	S.connections = [];
	S.connInfo = connInfo({ version: "v1" });
	const shown = () => pageText(wrap(apps.appsSection()));
	assert.match(shown(), /Add MCP server/);
	// A server behind a sign-in that registers bots: the token field only when asked for.
	const form = apps.openMcpForm();
	form.url = "https://mcp.notes.example/mcp";
	page.on("POST", "/api/connections/look", () => ({ found: { kind: "oauth", url: "https://mcp.notes.example/mcp", register: true, provider: "mcp.notes.example", scopes: ["read"], pkce: "s256" }, redirects: ["http://127.0.0.1:7766/oauth/callback"] }));
	await apps.lookMcp();
	assert.equal(form.name, "notes");
	assert.match(shown(), /Signs in with mcp\.notes\.example\. bots registers itself there; you approve once in your browser\./);
	assert.match(shown(), /Asks for: read/);
	assert.ok(!findAll(wrap(apps.appsSection()), (n) => n.tag === "input" && n.attrs.type === "password").length, "no token field for a sign-in");
	page.calls.length = 0;
	page.on("POST", "/api/connections/mcp", () => ({ connection: "notes", version: "v2", kind: "oauth", next: "connect" }));
	page.on("GET", "/api/connections", () => ({ connections: [{ ...app("notes"), type: "mcp", auth: "oauth2_code", status: "needs_connect" }], version: "v2", local: true, writable: true, invalid: {} }));
	page.on("POST", "/api/connections/notes/connect", () => ({ url: "https://mcp.notes.example/authorize?x" }));
	await apps.addMcp();
	const calls = page.calls.map((c) => `${c.method} ${c.path}`);
	assert.deepEqual(calls.filter((c) => c.startsWith("POST")), ["POST /api/connections/mcp", "POST /api/connections/notes/connect"]);
	assert.deepEqual(page.calls.find((c) => c.path === "/api/connections/mcp")!.body, { name: "notes", url: "https://mcp.notes.example/mcp", description: "", version: "v1" });
	assert.ok(!findAll(wrap(apps.appsSection()), (n) => n.attrs["aria-label"] === "Add MCP server").length, "the form is closed");
	// A server that takes a token: the field, emptied before the request leaves, sent after the app is added.
	const f2 = apps.openMcpForm();
	f2.url = "https://mcp.tok.example/mcp";
	page.on("POST", "/api/connections/look", () => ({ found: { kind: "token", url: "https://mcp.tok.example/mcp", scheme: "Bearer" }, redirects: [] }));
	await apps.lookMcp();
	assert.match(shown(), /Takes a token or API key/);
	const field = { value: "tok_TYPED_0123456789" };
	secretFields.set("mcp.secret", field);
	page.calls.length = 0;
	page.on("POST", "/api/connections/mcp", () => ({ connection: "tok", version: "v3", kind: "token", next: "secret" }));
	page.on("POST", "/api/connections/tok/secrets/secret", () => ({ ok: true, connection: { ...app("tok"), type: "mcp" } }));
	await apps.addMcp();
	assert.deepEqual(page.calls.filter((c) => c.method === "POST").map((c) => c.path), ["/api/connections/mcp", "/api/connections/tok/secrets/secret"]);
	assert.ok(!JSON.stringify(page.calls.find((c) => c.path === "/api/connections/mcp")!.body).includes("tok_TYPED"), "the token never goes with the definition");
	assert.equal(field.value, "", "emptied");
	// A server that does not answer: the reason, and no Add.
	const f3 = apps.openMcpForm();
	f3.url = "https://down.example/mcp";
	page.on("POST", "/api/connections/look", () => ({ found: { kind: "failed", url: "https://down.example/mcp", why: "The server could not be reached (ENOTFOUND)." }, redirects: [] }));
	await apps.lookMcp();
	assert.equal(f3.msg, "The server could not be reached (ENOTFOUND).");
	assert.ok(!findAll(wrap(apps.mcpFormView()), (n) => n.tag === "button" && pageText(n) === "Add server").length);
});

test("Apps split: a plugin that adds apps has a Settings tab of its own; MCP & APIs lists only the apps added here and says where the rest are", async (t) => {
	const { page } = await startPage(t);
	const { S } = await mod("state");
	const { route } = await mod("router");
	const plugins = await mod("plugins");
	const { appsSection, pluginAppsSection } = await mod("apps");
	const { settingsNav } = await mod("settings");
	let removed = "";
	plugins.setImporter(async () => ({ view: (ctx: { h: (...a: unknown[]) => unknown }) => ctx.h("p", {}, "the catalogue"), removeApp: (_ctx: unknown, name: string) => { removed = name; return true; } }));
	S.connInfo = connInfo();
	S.connections = [{ ...app("linear"), type: "mcp", plugin: null }, { ...app("composio-gmail"), type: "mcp", plugin: "composio" }, { ...app("composio-notion"), type: "mcp", plugin: "composio" }];
	page.location.hash = "#/settings/apps";
	const navNames = () => findAll(settingsNav(), (n) => n.tag === "a").map((a) => pageText(a).trim());
	S.pages = [];
	assert.ok(!navNames().includes("Composio"), "no Composio tab while the plugin is not loaded");
	S.pages = [{ plugin: "composio", id: "catalogue", label: "Composio", module: "composio.js", styles: [], place: "apps" }];
	const tabs = findAll(settingsNav(), (n) => n.tag === "a");
	assert.deepEqual(tabs.map((a) => pageText(a).trim()).slice(3, 5), ["MCP & APIs", "Composio"], "its tab comes right after MCP & APIs");
	assert.equal(tabs[4].attrs.href, "#/settings/plugin/composio/catalogue");
	page.location.hash = "#/settings/plugin/composio/catalogue";
	assert.deepEqual(route(), { view: "apps", plugin: "composio", page: "catalogue" });

	const core = pageText(wrap(appsSection()));
	assert.match(core, /linear/);
	assert.doesNotMatch(core, /composio-gmail/, "the plugin's apps are in its own tab");
	assert.match(core, /2 apps Composio added are on the\s+Composio\s+tab\./);

	await plugins.loadAppsTab(route());
	const own = wrap(pluginAppsSection(S.pages[0]));
	const text = pageText(own);
	assert.match(text, /composio-gmail/);
	assert.match(text, /composio-notion/);
	assert.doesNotMatch(text, /linear/);
	assert.match(text, /the catalogue/, "the plugin's page is drawn under its table");
	assert.ok(!/Add MCP server/.test(text), "nothing is added by hand on a plugin's tab");
	// Remove on one of its rows is the plugin's, which clears it at the provider too.
	const remove = findAll(own, (n) => n.tag === "button" && pageText(n).trim() === "Remove")[0];
	fire(remove, "click");
	assert.equal(removed, "composio-gmail");
});

test("Apps split: a plugin page without removeApp leaves Remove to the core's delete dialog", async (t) => {
	await startPage(t);
	const { S } = await mod("state");
	const plugins = await mod("plugins");
	plugins.setImporter(async () => ({ view: () => null }));
	S.pages = [{ plugin: "composio", id: "catalogue", label: "Composio", module: "composio.js", styles: [], place: "apps" }];
	await plugins.loadAppsTab({ view: "apps", plugin: "composio", page: "catalogue" });
	assert.equal(plugins.pluginRemovesApp("composio", "composio-gmail"), false);
	assert.equal(plugins.pluginRemovesApp("other", "other-x"), false, "a plugin with no apps tab removes nothing");
});
