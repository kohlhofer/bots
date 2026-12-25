// The MCP & APIs tab and a plugin's apps tab (moved from test/ui-apps.test.ts): an app's state in words, its secret fields, Delete, the add forms,
// the Bots switches and the plugins' tabs, over the real legacy controller and the React page, driven as the owner drives it.
import fs from "node:fs";
import { act } from "react";
import { expect, test } from "vitest";
import { findAll, fire, pageText } from "../test/legacy-dom.ts";
import { persona, settle, startPage } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
const connInfo = (over: Record<string, unknown> = {}) => ({ store: "", invalid: {}, local: true, here: true, port: undefined, machine: "", file: "~/.config/bots/connections.json", error: "", version: "v1", writable: true, read_only: "", reserved: [], ...over });
const slots = [{ slot: "secret", set: true }];
const app = (name: string, over: Record<string, unknown> = {}) => ({ name, type: "api", auth: "bearer", status: "ready", slots, host: "h", held_by: [], last_used: null, last_error: null, ...over });
const source = (f: string) => fs.readFileSync(new URL("./" + f, import.meta.url), "utf8");
const appsCode = () => source("Apps.tsx") + source("actions.ts") + source("model.ts") + source("secret.tsx");

/** The MCP & APIs tab: GET /api/connections answers with what S holds, so a reload shows what the test put there. */
async function appsPage(over: { connections?: Any[]; info?: Record<string, unknown> } = {}) {
	const s = await startPage();
	const S = s.S;
	S.owner = { id: "alex", name: "Alex" };
	S.personas = [persona({ id: "admin", name: "Admin" }), persona(), persona({ id: "dev", name: "Dev" })];
	S.connections = over.connections ?? [];
	S.connInfo = connInfo(over.info);
	s.on("GET", "/api/connections", () => ({ connections: S.connections, ...S.connInfo }));
	const draw = async (hash = "#/settings/apps") => { s.at(hash); await s.draw(); return s.root; };
	await draw();
	const text = () => pageText(s.root);
	const button = (label: string, root: Node = s.root) => findAll(root, (n) => n.tag === "button" && (pageText(n).trim() === label || n.attrs["aria-label"] === label))[0];
	const press = (label: string) => fire(button(label), "click");
	const conn = await s.mod("conn");
	const model = await import("./model.ts");
	const actions = await import("./actions.ts");
	const row = (name: string) => [...s.root.querySelectorAll(".apps-table tr")].find((tr) => tr.querySelector("td .mono")?.textContent === name) as HTMLElement;
	return { ...s, S, draw, text, button, press, conn, model, actions, row };
}

test("Apps: a status in words with its tone; a static secret that is set says Set, and a failing latest call overrides", async () => {
	const { model } = await appsPage();
	const status = (x: Any) => model.connectionStatus(x);
	expect(status({ auth: "bearer", status: "ready", slots })).toEqual({ text: "Set", tone: "ok", failed: false });
	expect(status({ auth: "none", status: "ready", slots: [] })).toEqual({ text: "No credential", tone: "ok", failed: false });
	expect(status({ auth: "oauth2_code", status: "ready", slots })).toEqual({ text: "Connected", tone: "ok", failed: false });
	expect(status({ auth: "bearer", status: "not_set", slots })).toEqual({ text: "Not set", tone: "warn", failed: false });
	expect(status({ auth: "oauth2_code", status: "needs_connect", slots })).toEqual({ text: "Not connected", tone: "warn", failed: false });
	expect(status({ auth: "oauth2_code", status: "needs_reconnect", slots })).toEqual({ text: "Sign-in expired", tone: "accent", failed: false });
	expect(status({ auth: "bearer", status: "keychain_locked", slots })).toEqual({ text: "Keychain locked", tone: "accent", failed: false });
	expect(status({ auth: "bearer", status: "external", keychain: { service: "uicheck", account: "ext" }, slots: [] }).text).toBe("Uses Keychain item uicheck/ext");
	const failing = { auth: "bearer", status: "ready", slots, last_used: { at: "2026-11-15T09:00:00" }, last_error: { at: "2026-11-15T09:30:00" } };
	expect(status(failing)).toEqual({ text: "Last call failed", tone: "warn", failed: true });
	expect(status({ ...failing, last_used: { at: "2026-11-15T10:00:00" } }).text).toBe("Set");
	expect(status({ ...failing, status: "keychain_locked" }).text).toBe("Keychain locked");
	expect(status({ ...failing, last_set: { at: "2026-11-15T09:45:00", slot: "secret", action: "set" } }).text).toBe("Set");
	expect(status({ ...failing, last_set: { at: "2026-11-15T09:15:00", slot: "secret", action: "set" } }).text).toBe("Last call failed");
});

// ---- the secret fields ----

test("Apps: the field's value is checked, emptied before the request leaves, never in the path, and gone after a success and after a failure", async () => {
	const p = await appsPage({ connections: [app("gh", { status: "not_set", slots: [{ slot: "secret", set: false }] })] });
	const calls: { path: string; body: unknown; fieldAtSend: string }[] = [];
	const field = () => document.querySelector('input[data-key="secret:gh.secret"]') as HTMLInputElement;
	p.on("POST", /^\/api\/connections\/gh\/secrets\//, (c) => { calls.push({ path: c.path, body: c.body, fieldAtSend: field()?.value ?? "" }); return { ok: true, connection: app("gh", { status: "ready" }) }; });
	await p.press("Set secret");
	field().value = "ghp_typed0123456789";
	await p.press("Save");
	expect(calls.length).toBe(1);
	expect([calls[0].path, calls[0].body]).toEqual(["/api/connections/gh/secrets/secret", { value: "ghp_typed0123456789" }]);
	expect(calls[0].fieldAtSend, "the field was emptied before the request").toBe("");
	expect(field(), "the field is gone").toBe(null);
	expect(p.conn.secretFields.has("gh.secret"), "the field is dropped").toBe(false);
	expect(p.S.connections[0].status, "the row shows what the server answered").toBe("ready");
	// A refusal by the server: the field stays open and empty, the error line is the server's sentence, nothing of the value is in the path.
	p.S.connections = [app("gh", { status: "not_set" })];
	await p.draw();
	p.on("POST", /^\/api\/connections\/gh\/secrets\//, (c) => { calls.push({ path: c.path, body: c.body, fieldAtSend: "" }); return { status: 500, json: { error: "The login Keychain is locked. Unlock it on the computer bots runs on and try again. Nothing was changed." } }; });
	await p.press("Replace secret");
	field().value = "ghp_typed0123456789";
	await p.press("Save");
	expect(calls.every((c) => !c.path.includes("typed"))).toBe(true);
	expect(field().value).toBe("");
	expect(pageText(p.row("gh").nextElementSibling!)).toContain("The login Keychain is locked. Unlock it on the computer bots runs on and try again. Nothing was changed.");
	// A value the server would refuse is stopped here: nothing is sent and what was typed stays.
	const before = calls.length;
	// A password field takes no line break, so a control character is a tab here.
	for (const bad of [" lead", "trail ", "a\tb", "x".repeat(1500)]) {
		field().value = bad;
		await p.press("Save");
		expect(field().value, "kept for correction").toBe(bad);
	}
	field().value = "";
	await p.press("Save");
	expect(pageText(p.row("gh").nextElementSibling!)).toContain("Type or paste the secret first.");
	expect(calls.length, "nothing is sent").toBe(before);
	expect(p.conn.secretProblem("ghp_fine0123456789")).toBe("");
	expect(p.conn.secretProblem("é".repeat(600)), "a rough cap in bytes: 1200 bytes pass").toBe("");
});

test("Apps: the secret field is a password input off the autofill lists with a data-key, in no form and with no maxlength, and the page never opens a window", async () => {
	await appsPage();
	const { secretField } = await import("./secret.tsx");
	const el = secretField("Secret of gh", "gh.secret", () => {});
	expect(el.type).toBe("password");
	expect(["autocomplete", "autocapitalize", "spellcheck", "data-1p-ignore", "data-lpignore", "data-key"].map((k) => el.getAttribute(k))).toEqual(["off", "off", "false", "", "true", "secret:gh.secret"]);
	expect(secretField("Secret of gh", "gh.secret", () => {}), "the same node comes back for the same key").toBe(el);
	expect(appsCode().length).toBeGreaterThan(5000);
	expect(appsCode()).not.toMatch(/<form|maxLength|maxlength/);
	expect(appsCode()).not.toMatch(/window\.open\(/);
});

test("Apps: a typed secret keeps its value, focus and caret across a redraw, never reaches React state or a draft, and a pagehide empties it", async () => {
	const p = await appsPage({ connections: [app("gh", { status: "not_set", slots: [{ slot: "secret", set: false }] })] });
	await p.press("Set secret");
	const field = () => document.querySelector('input[data-key="secret:gh.secret"]') as HTMLInputElement;
	const el = field();
	el.value = "ghp_secret_typed";
	el.focus();
	el.setSelectionRange(3, 7);
	await p.draw();
	await p.draw();
	expect(field(), "the same node").toBe(el);
	expect([el.value, document.activeElement === el, el.selectionStart, el.selectionEnd]).toEqual(["ghp_secret_typed", true, 3, 7]);
	// Nowhere but the field: not in the drafts, not in the page's state, not in any React props or state the root holds.
	const { draft } = await p.mod("state");
	expect(JSON.stringify(draft)).not.toContain("ghp_secret_typed");
	expect(JSON.stringify(p.S, (_k, v) => (v instanceof Node ? undefined : v))).not.toContain("ghp_secret_typed");
	const fiberKey = Object.keys(p.root.firstElementChild!).find((k) => k.startsWith("__reactFiber"))!;
	const seen = new Set<unknown>();
	const holds = (fiber: Any): boolean => {
		for (let f = fiber; f; f = f.child ?? (f.sibling ?? null)) {
			if (seen.has(f)) break;
			seen.add(f);
			const parts = [f.memoizedProps, f.memoizedState];
			if (parts.some((x) => { try { return JSON.stringify(x, (_k, v) => (v instanceof Node || typeof v === "function" ? undefined : v))?.includes("ghp_secret_typed"); } catch { return false; } })) return true;
			if (f.sibling && holds(f.sibling)) return true;
		}
		return false;
	};
	expect(holds((p.root.firstElementChild as Any)[fiberKey]), "React never holds the value").toBe(false);
	await act(async () => { window.dispatchEvent(new Event("pagehide")); });
	expect(el.value, "a pagehide empties it").toBe("");
	expect(p.conn.secretFields.size).toBe(0);
});

// ---- Delete ----

test("Apps: Delete asks in the dialog, sends the version with release, drops the row on success and shows the server's sentence in the dialog on a refusal", async () => {
	const p = await appsPage();
	const dialog = () => document.querySelector(".dlg, [role=dialog], [role=alertdialog]") as HTMLElement | null;
	const run = async (reply: () => unknown) => {
		p.S.connections = [app("gh"), app("other")];
		p.S.connInfo = connInfo({ version: "v1" });
		await p.draw();
		p.calls.length = 0;
		p.on("DELETE", "/api/connections/gh", reply as never);
		await fire(p.row("gh").querySelector("td.acts button:nth-last-child(2)")!, "click");
		expect(p.calls.length, "asking sends nothing").toBe(0);
		expect(pageText(dialog()!)).toMatch(/Delete gh\?/);
		await fire(document.getElementById("dlg-go")!, "click");
		await settle();
		return { call: p.calls[0] };
	};
	const ok = await run(() => ({ version: "v2", released: ["dev"] }));
	expect([ok.call.path, ok.call.method, ok.call.body]).toEqual(["/api/connections/gh", "DELETE", { version: "v1", release: true }]);
	expect(p.S.connections.map((c: { name: string }) => c.name)).toEqual(["other"]);
	expect(p.S.connInfo.version).toBe("v2");
	expect("gh" in p.conn.connState).toBe(false);
	expect(dialog(), "the dialog closes when it is done").toBe(null);
	await run(() => ({ version: "v2", keychain_left: ["secret"] }));
	expect(p.text()).toMatch(/gh is deleted, but the Keychain would not remove secret/);
	await run(() => ({ status: 409, json: { error: "gh is held by dev in a way only Admin changes. Ask Admin to take it from that persona first, then delete it." } }));
	expect(pageText(dialog()!)).toMatch(/gh is held by dev in a way only Admin changes/);
	expect([p.conn.connState.gh.pending, p.S.connections.length]).toEqual([false, 2]);
});

test("Apps: the delete dialog says who loses the app first and who only Admin can take it from", async () => {
	const { model } = await appsPage();
	const g = (persona: string, via: string) => ({ persona, via, reads: [], writes: [] });
	const words = model.deleteWords({ ...app("composio-gmail"), held_by: [g("frontdesk", "mcp"), g("chief", "mcp"), g("dev", "connection_call")] } as Any).filter(Boolean).join(" ");
	expect(words).toMatch(/removed from the Keychain/);
	expect(words).toMatch(/taken from frontdesk and chief first/i);
	expect(words).toMatch(/Dev holds it through a grant only Admin changes/i);
	expect(model.deleteWords(app("free") as Any).filter(Boolean).length).toBe(1);
});

// ---- Add app by hand ----

test("Apps: the form builds the file's own shape for each kind, and never sends a keychain item or a shell field", async () => {
	const { model } = await appsPage();
	const base: Any = { name: "gh", type: "api", url: "https://api.example.com/v1", description: "", auth: "bearer", a: {}, headers: "Accept: application/json\nX-Version: 3", ops: [{ name: "get", method: "GET", path: "/x/{id}", query: "state per_page", body: false, read: true }, { name: "make", method: "POST", path: "/x", query: "", body: true, read: false }, { name: "", method: "GET", path: "", query: "", body: false, read: true }], reads: "" };
	const def = (f: Any) => (model.buildDefinition(f) as Any).definition;
	const problem = (f: Any) => (model.buildDefinition(f) as Any).problem ?? "";
	expect(def(base)).toEqual({ type: "api", base_url: "https://api.example.com/v1", auth: { kind: "bearer" }, headers: { Accept: "application/json", "X-Version": "3" }, operations: { get: { method: "GET", path: "/x/{id}", query: ["state", "per_page"], read: true }, make: { method: "POST", path: "/x", body: true } } });
	expect(def({ ...base, type: "mcp", url: "https://mcp.example.com/mcp", description: "Notes", reads: "list\n search \n" })).toEqual({ type: "mcp", url: "https://mcp.example.com/mcp", description: "Notes", auth: { kind: "bearer" }, reads: ["list", "search"] });
	expect(def({ ...base, auth: "oauth2_code", a: { authorize_url: "https://x/a", token_url: "https://x/t", client_id: "id", scopes: "a b", token_auth: "none", authorize_params: "access_type=offline", redirect_uri: "" } }).auth).toEqual({ kind: "oauth2_code", token_url: "https://x/t", client_id: "id", scopes: ["a", "b"], token_auth: "none", authorize_url: "https://x/a", authorize_params: { access_type: "offline" } });
	expect(def({ ...base, auth: "header", a: { name: "X-Api-Key", prefix: "Token " } }).auth).toEqual({ kind: "header", name: "X-Api-Key", prefix: "Token " });
	expect(def({ ...base, auth: "basic", a: { username: "me" } }).auth).toEqual({ kind: "basic", username: "me" });
	expect(model.formSlots({ ...base, auth: "none", a: {} })).toEqual([]);
	expect(model.formSlots({ ...base, auth: "bearer", a: {} })).toEqual(["secret"]);
	expect(model.formSlots({ ...base, auth: "oauth2_code", a: { token_auth: "none" } })).toEqual([]);
	expect(model.formSlots({ ...base, auth: "oauth2_code", a: { token_auth: "basic" } })).toEqual(["client_secret"]);
	expect(problem({ ...base, name: " " })).toMatch(/Fill in the name/);
	expect(problem({ ...base, url: "" })).toMatch(/Fill in the address/);
	expect(problem({ ...base, headers: "no colon" })).toMatch(/Name: value/);
	expect(problem({ ...base, ops: [] })).toMatch(/at least one operation/);
	// No field of the form can carry a keychain item or a shell: neither word is in what builds or sends it.
	const m = source("model.ts");
	expect(m.slice(m.indexOf("export function buildDefinition"), m.indexOf("/** The slots a new app needs"))).not.toMatch(/keychain|shell/i);
	const a = source("Apps.tsx");
	expect(a.slice(a.indexOf("const save = async () => {"), a.indexOf("const auth: ReactNode[] = [];"))).not.toMatch(/keychain|shell/i);
});

/** The Add app form open, with helpers to set its fields by label. */
async function formPage() {
	const p = await appsPage();
	await p.press("Add app by hand");
	const form = () => p.root.querySelector('section[aria-label="Add app"]') as HTMLElement;
	const byKey = (k: string) => form().querySelector(`[data-key="${k}"]`) as HTMLInputElement;
	const selectFor = (value: string) => [...form().querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === value)) as HTMLSelectElement;
	const set = (el: Element, value: string) => fire(el, el.localName === "select" ? "change" : "input", { target: { value } });
	return { ...p, form, byKey, selectFor, set };
}

test("Apps: Add app saves the definition first, then the typed secrets (emptied before they leave), then starts Connect for a sign-in; each failure says what is left to do", async () => {
	const run = async (reply: (path: string) => unknown) => {
		const p = await formPage();
		await p.set(p.byKey("app:name"), "cal");
		await p.set(p.byKey("app:url"), "https://api.example.com/v1");
		// A value typed under another sign-in kind is emptied and never sent.
		const stale = p.form().querySelector('input[data-key="secret:new.secret"]') as HTMLInputElement;
		stale.value = "typed_for_another_kind";
		await p.set(p.selectFor("oauth2_code"), "oauth2_code");
		await p.set(p.byKey("app:auth.authorize_url"), "https://x/a");
		await p.set(p.byKey("app:auth.token_url"), "https://x/t");
		await p.set(p.byKey("app:auth.client_id"), "id");
		await p.set(p.byKey("app:opname0"), "get");
		await p.set(p.byKey("app:oppath0"), "/x");
		const field = p.form().querySelector('input[data-key="secret:new.client_secret"]') as HTMLInputElement;
		field.value = "cs_typed0123456789";
		p.calls.length = 0;
		p.on("POST", /^\/api\/connections/, (c) => reply(c.path));
		await p.press("Add app");
		await settle();
		return { p, calls: p.calls.filter((c) => c.method === "POST").map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body)}`), field, stale };
	};
	const good = await run((path) => (path === "/api/connections" ? { connection: app("cal", { auth: "oauth2_code", status: "not_set" }), version: "v2" } : path.endsWith("/connect") ? { url: "https://provider.example/auth" } : { ok: true, connection: app("cal", { auth: "oauth2_code", status: "needs_connect" }) }));
	const def = (good.p.model.buildDefinition({ name: "cal", type: "api", url: "https://api.example.com/v1", description: "", auth: "oauth2_code", a: { token_auth: "basic", authorize_url: "https://x/a", token_url: "https://x/t", client_id: "id" }, headers: "", ops: [{ name: "get", method: "GET", path: "/x", query: "", body: false, read: true }], reads: "" }) as Any).definition;
	expect(good.calls[0]).toBe(`POST /api/connections ${JSON.stringify({ name: "cal", definition: def, version: "v1" })}`);
	expect(good.calls[1]).toBe(`POST /api/connections/cal/secrets/client_secret ${JSON.stringify({ value: "cs_typed0123456789" })}`);
	expect(good.field.value, "emptied").toBe("");
	expect([...good.p.conn.secretFields.keys()], "no new.* field is kept for the next form").toEqual([]);
	expect(good.stale.value).toBe("");
	expect(good.calls.every((c) => !c.includes("typed_for_another_kind"))).toBe(true);
	expect(good.p.S.connInfo.version).toBe("v2");
	expect(good.calls.slice(2), "Connect starts once the client secret is in").toEqual(["POST /api/connections/cal/connect {}"]);
	expect(good.p.root.querySelector('section[aria-label="Add app"]'), "the form is closed").toBe(null);
	const refused = await run(() => ({ status: 409, json: { error: "There is already an app called cal." } }));
	expect(refused.calls.length, "no secret is sent for an app that was not added").toBe(1);
	expect(pageText(refused.p.form())).toContain("There is already an app called cal.");
	expect(refused.field.value, "what was typed stays for another try").toBe("cs_typed0123456789");
	const half = await run((path) => (path === "/api/connections" ? { connection: app("cal", { auth: "oauth2_code", status: "not_set" }), version: "v2" } : { status: 500, json: { error: "The login Keychain is locked." } }));
	expect(String(half.p.actions.connUi("cal").msg)).toMatch(/cal is added, but its client secret was not stored: The login Keychain is locked\./);
	expect(half.calls.some((c) => c.endsWith("/connect {}"))).toBe(false);
});

test("Add app: a write method never defaults to only reads, and changing the method sets it again", async () => {
	const p = await formPage();
	const method = () => p.form().querySelector('select[aria-label="Method"]') as HTMLSelectElement;
	const reads = () => [...p.form().querySelectorAll(".flags label")].find((l) => /only reads/.test(l.textContent!))!.querySelector("input") as HTMLInputElement;
	expect(method().value).toBe("GET");
	expect(reads().checked, "a GET starts as only reading").toBe(true);
	await p.set(method(), "POST");
	expect([method().value, reads().checked]).toEqual(["POST", false]);
	await p.set(method(), "DELETE");
	expect(reads().checked).toBe(false);
	await p.set(method(), "GET");
	expect([method().value, reads().checked]).toEqual(["GET", true]);
	await p.set(method(), "PATCH");
	await p.press("Add operation");
	const methods = [...p.form().querySelectorAll('select[aria-label="Method"]')] as HTMLSelectElement[];
	const boxes = [...p.form().querySelectorAll(".flags label")].filter((l) => /only reads/.test(l.textContent!)).map((l) => l.querySelector("input") as HTMLInputElement);
	expect([methods[1].value, boxes[1].checked], "an added operation is a GET that only reads").toEqual(["GET", true]);
	expect(boxes[0].checked, "the first one is untouched").toBe(false);
});

test("Add app: a secret typed for one sign-in kind does not follow the owner into another kind, or into the next form", async () => {
	const p = await formPage();
	const field = (key: string) => p.form().querySelector(`[data-key="secret:${key}"]`) as HTMLInputElement;
	expect(field("new.secret")).toBeTruthy();
	const typed = field("new.secret");
	typed.value = "ghp_typed_for_the_first_host";
	await p.set(p.selectFor("oauth2_code"), "oauth2_client");
	expect(typed.value, "the old node is emptied").toBe("");
	expect([...p.conn.secretFields.keys()], "and forgotten, so the next field is a new one").toEqual(["new.client_secret"]);
	expect(field("new.client_secret").getAttribute("data-key")).toBe("secret:new.client_secret");
	field("new.client_secret").value = "cs_typed";
	await p.set(p.selectFor("oauth2_code"), "bearer");
	expect([...p.conn.secretFields.keys()]).toEqual(["new.secret"]);
	expect(field("new.secret").value).toBe("");
	await p.press("Cancel");
	expect([...p.conn.secretFields.keys()], "Cancel forgets them all").toEqual([]);
});

test("Add app: the form says what each sign-in is for, what the secret is, what an operation looks like, and the callback address to register", async () => {
	const p = await formPage();
	p.S.connInfo = connInfo({ port: 7123 });
	const bearer = pageText(p.form());
	expect(bearer).toMatch(/API key or token/);
	expect(bearer).toMatch(/The usual choice: the service gave you a key or token/);
	expect(bearer).toMatch(/name get_note, GET, \/notes\/\{id\}, which reads one note/);
	expect(bearer).toMatch(/Query names are the extra \?name=value parameters/);
	expect(bearer).toMatch(/lowercase letters, digits and _, with no -/);
	const helpFor = async (auth: string) => { await p.set(p.selectFor("oauth2_code"), auth); return pageText(p.form()); };
	expect(await helpFor("none")).toMatch(/needs no key/);
	expect(await helpFor("basic")).toMatch(/user name and a password/);
	expect(await helpFor("query")).toMatch(/key in the address/);
	expect(await helpFor("oauth2_client")).toMatch(/signs in as itself/);
	expect(await helpFor("oauth2_code")).toMatch(/You sign in once at the provider/);
	expect(await helpFor("header")).toMatch(/header of its own/);
	expect(await helpFor("oauth2_code")).toMatch(/Register these with the provider before you get a client id:\s+http:\/\/127\.0\.0\.1:7123\/oauth\/callback/);
	p.S.connInfo = connInfo({ port: 7123, callbacks: ["http://127.0.0.1:7123/oauth/callback", "https://box.tail.ts.net:7123/oauth/callback"] });
	await p.draw();
	expect(pageText(p.form())).toMatch(/7123\/oauth\/callback\s+https:\/\/box\.tail\.ts\.net:7123\/oauth\/callback/);
	expect(await helpFor("bearer")).not.toMatch(/oauth\/callback/);
});

test("Add app: only a GET row can be marked only reads; the box is disabled and unchecked for any other method", async () => {
	const p = await formPage();
	const box = () => [...p.form().querySelectorAll(".flags label")].find((l) => /only reads/.test(l.textContent!))!.querySelector("input") as HTMLInputElement;
	expect(!box().disabled && box().checked).toBe(true);
	for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
		await p.set(p.form().querySelector('select[aria-label="Method"]')!, m);
		expect(box().disabled, m + " cannot be marked only reads").toBe(true);
		expect(box().checked, m + " shows unchecked").toBe(false);
	}
	await p.set(p.form().querySelector('select[aria-label="Method"]')!, "GET");
	expect(box().disabled).toBe(false);
});

test("Add app: with user name and password the secret field is labelled Password and the help names that label", async () => {
	const p = await formPage();
	await p.set(p.selectFor("oauth2_code"), "basic");
	const text = pageText(p.form());
	expect(text).toMatch(/Password\s+/);
	expect(text).not.toMatch(/API key or token/);
	expect(text).toMatch(/The password goes in the field labelled Password/);
	expect(p.form().querySelectorAll('[data-key="secret:new.secret"]').length).toBe(1);
	await p.set(p.selectFor("oauth2_code"), "bearer");
	expect(pageText(p.form())).toMatch(/API key or token/);
});

// ---- a row ----

test("Apps: a write in flight says it waits and cannot be saved twice; a page that is not on this Mac gets the link to the computer bots runs on, not a field, and no terminal line", async () => {
	const x = app("gh", { editable: true });
	const p = await appsPage({ connections: [x] });
	const labels = async () => { await p.draw(); return [...p.row("gh").querySelectorAll("button")].map((b) => b.textContent!.trim()); };
	expect(await labels()).toEqual(["Replace secret", "Delete", "More"]);
	p.S.connInfo = connInfo({ writable: false });
	expect(await labels(), "no Delete where it would be refused").toEqual(["Replace secret", "More"]);
	p.S.connInfo = connInfo({ local: false, here: false });
	expect(await labels(), "no Set or Replace and no Delete away from this Mac").toEqual(["More"]);
	// A save in flight: it waits and cannot be sent twice.
	p.S.connInfo = connInfo();
	await p.draw();
	let release!: () => void;
	p.on("POST", /secrets/, () => new Promise((r) => { release = () => r({ ok: true, connection: x }); }));
	await p.press("Replace secret");
	(document.querySelector('input[data-key="secret:gh.secret"]') as HTMLInputElement).value = "ghp_ok0123456789";
	await p.press("Save");
	expect(p.text()).toContain("Waiting for the Keychain…");
	expect((p.button("Save") as Any).el.disabled).toBe(true);
	release();
	await settle();
	// Away from this Mac: no field, and the one link to this server's own address.
	p.S.connInfo = connInfo({ local: false, here: false, port: undefined });
	p.actions.connUi("gh").open = true;
	p.actions.connUi("gh").slot = "secret";
	await p.draw();
	expect(p.root.querySelectorAll('input[type="password"]').length).toBe(0);
	expect(p.text()).toContain("Secrets and apps are changed on the computer bots runs on, or from your own devices through Tailscale Serve.");
	const link = [...p.root.querySelectorAll("a")].find((a) => /^http/.test(a.getAttribute("href") ?? ""))!;
	expect(link.getAttribute("href")).toBe("http://127.0.0.1:7766/#/settings/apps");
	p.S.connInfo = connInfo({ port: 7123 });
	await p.draw();
	expect(p.text()).toContain("To change an app, delete it and add it again.");
	expect(appsCode()).not.toMatch(/node src\/cli\.ts connection set|ssh -t /);
	expect(appsCode()).not.toMatch(/Studio|Alex/);
});

test("Apps: leaving the page clears an open Delete confirm and a message, so a persona's Setup page shows neither", async () => {
	const p = await appsPage({ connections: [app("gh")] });
	Object.assign(p.conn.connState, { gh: { open: true, confirm: true, msg: "Could not delete", url: "https://x.example/auth" }, cal: { open: false, confirm: false, msg: "", url: "" } });
	p.conn.clearSecretFields();
	expect([p.conn.connState.gh.open, p.conn.connState.gh.confirm, p.conn.connState.gh.msg]).toEqual([false, false, ""]);
	// Leaving the tab does the same, and closes the add form.
	await p.draw();
	await p.press("Add app by hand");
	(p.root.querySelector('input[data-key="secret:new.secret"]') as HTMLInputElement).value = "typed";
	p.conn.connState.gh.confirm = true;
	await p.go("#/");
	expect(p.conn.connState.gh.confirm).toBe(false);
	expect(p.conn.secretFields.size).toBe(0);
	await p.go("#/settings/apps");
	expect(p.root.querySelector('section[aria-label="Add app"]'), "and the add form is closed").toBe(null);
});

test("Apps: a last error shows only while the row's state says the last call failed, never on a row that is Set or Connected since", async () => {
	const p = await appsPage();
	const err = { at: "2026-11-15T09:30:00", error: "The last call failed." };
	const rows = async (over: Record<string, unknown>) => { p.S.connections = [app("gh", over)]; await p.draw(); return pageText(p.row("gh")); };
	expect(await rows({ last_error: err, last_used: { at: "2026-11-15T09:00:00", persona: "dev" } })).toMatch(/Last error: The last call failed\./);
	expect(await rows({ last_error: err, last_change: { at: "2026-11-15T10:00:00", action: "connect" } })).not.toMatch(/Last error/);
	expect(await rows({ last_error: err, last_change: { at: "2026-11-15T09:00:00", action: "connect" } })).toMatch(/Last error/);
	const base: Any = { auth: "bearer", status: "ready", slots, last_error: err };
	expect([p.model.connectionStatus(base).failed, p.model.connectionStatus({ ...base, last_error: null }).failed, p.model.connectionStatus({ ...base, status: "not_set" }).failed]).toEqual([true, false, false]);
	expect(await rows({ last_error: err, last_used: { at: "2026-11-15T10:00:00", persona: "dev" } })).not.toMatch(/Last error/);
	expect(await rows({ last_error: err, last_set: { at: "2026-11-15T10:00:00" } })).not.toMatch(/Last error/);
	expect(await rows({ last_error: err, status: "not_set", slots: [{ slot: "secret", set: false }] })).not.toMatch(/Last error/);
});

test("Apps: an app no persona holds says who to ask, with a link to Admin", async () => {
	const p = await appsPage({ connections: [app("gh", { status: "not_set", slots: [{ slot: "secret", set: false }], host: "api.example.com" })] });
	expect(pageText(p.row("gh"))).toMatch(/No bot yet\.\s+Ask Admin\s+to give it to one\./);
	expect(p.row("gh").querySelectorAll('a[href="#/p/admin"]').length).toBe(1);
});

test("Apps: a row is one line, and the description, the address and each holder's operations show only under More", async () => {
	const p = await appsPage({ connections: [app("n8n", { type: "mcp", host: "n8n.example.com", description: "Workflows.", held_by: [{ persona: "ops", via: "mcp", reads: ["search_workflows"], writes: ["execute_workflow"] }] })] });
	expect(p.row("n8n").nextElementSibling, "nothing under a closed row").toBe(null);
	const line = pageText(p.row("n8n"));
	expect(line).toMatch(/Ops/);
	expect(line).not.toMatch(/search_workflows|n8n\.example\.com|Workflows\./);
	const toggle = [...p.row("n8n").querySelectorAll("button")].find((b) => b.textContent === "More")!;
	expect(toggle.getAttribute("aria-expanded")).toBe("false");
	await fire(toggle, "click");
	const under = pageText(p.row("n8n").nextElementSibling!);
	expect(under).toMatch(/Workflows\./);
	expect(under).toMatch(/n8n\.example\.com/);
	expect(under).toMatch(/Ops \(MCP server\): reads search_workflows; asks you first for execute_workflow/);
	expect([...p.row("n8n").querySelectorAll("button")].find((b) => b.textContent === "Less")!.getAttribute("aria-expanded")).toBe("true");
});

test("Apps: where the secrets are files the page says secret store and allows 64 KB; with the Keychain every word and the 1.4 KB limit stay", async () => {
	const p = await appsPage();
	const as = (store: string | undefined) => { p.S.connInfo = store ? { store } : {}; };
	as(undefined);
	expect(p.conn.secretProblem("a".repeat(1401))).toBe("Too long for the Keychain store (about 1.4 KB at most). Nothing was sent.");
	expect(p.model.connectionStatus({ auth: "bearer", status: "keychain_error", slots } as Any).text).toBe("Keychain could not be read");
	as("file");
	expect(p.conn.secretProblem("a".repeat(1401))).toBe("");
	expect(p.conn.secretProblem("a".repeat(65537))).toBe("Too long for the secret store (64 KB at most). Nothing was sent.");
	expect(p.model.connectionStatus({ auth: "bearer", status: "keychain_error", slots } as Any).text).toBe("Secret store could not be read");
	const intro = async (store: string) => { p.S.connInfo = connInfo({ store }); await p.draw(); return p.text(); };
	expect(await intro("")).toContain("Secrets stay in the login Keychain of the computer bots runs on and are never shown here.");
	expect(await intro("file")).toContain("Secrets are kept in files under ~/.config/bots on the computer bots runs on, encrypted with a key kept beside them: anything that runs as you there, and root, can read them. Use full-disk encryption.");
});

// ---- which bots hold an MCP app ----

test("Apps: an MCP app has a Bots switch per persona; giving one asks first with the server's sentences, and Confirm sends confirm", async () => {
	const grant = (over: Record<string, unknown> = {}) => ({ persona: "dev", on: false, partial: false, can: true, warnings: ["gives Dev all of notes: every tool asks you first"], notes: [], confirm: true, hash: "h1", ...over });
	const mcpApp = (grants: unknown[]) => app("notes", { type: "mcp", grants });
	const p = await appsPage({ connections: [mcpApp([grant(), grant({ persona: "ops", partial: true })]), app("gh")] });
	await p.press("Bots");
	const switches = () => [...p.root.querySelectorAll('[role="switch"]')] as HTMLButtonElement[];
	expect(switches().length, "one per persona of the MCP app; a REST app has none").toBe(2);
	expect(switches()[1].disabled, "a persona that holds only some tools is Admin's to change").toBe(true);
	expect(p.text()).toMatch(/Holds some of its tools/);
	p.calls.length = 0;
	await fire(switches()[0], "click");
	expect(p.calls.length).toBe(0);
	expect(p.text()).toMatch(/Gives Dev all of notes: every tool asks you first\./);
	p.on("POST", "/api/personas/dev/apps", () => ({ ok: true }));
	p.on("GET", "/api/connections", () => ({ connections: [mcpApp([grant({ on: true, warnings: [] }), grant({ persona: "ops", partial: true })])], ...connInfo({ version: "v2" }) }));
	await p.press("Give it");
	await settle();
	expect(p.calls.find((c) => c.path === "/api/personas/dev/apps")!.body).toEqual({ app: "notes", on: true, hash: "h1", confirm: true });
	expect(p.root.querySelectorAll(".grant .confirm").length).toBe(0);
	expect(switches()[0].getAttribute("aria-checked"), "the switch shows what the server now says").toBe("true");
	// A refusal that asks for confirmation reopens it; any other shows its sentence.
	p.on("POST", "/api/personas/dev/apps", () => ({ status: 409, json: { error: "needs your confirmation", warnings: ["w"], notes: [] } }));
	await fire(switches()[0], "click");
	await settle();
	expect(pageText(p.root.querySelector(".grant .confirm")!)).toMatch(/^\s*W\.\s+Take it\s+Cancel\s*$/);
	p.on("POST", "/api/personas/dev/apps", () => ({ status: 409, json: { error: "Dev's setup changed while this page was open." } }));
	await p.press("Take it");
	await settle();
	expect(p.text()).toContain("Dev's setup changed while this page was open.");
});

// ---- Add MCP server ----

test("Add MCP server: a name from the address, Look asks the server and shows only what it needs, Add stores a typed token after the app and starts a sign-in", async () => {
	const p = await appsPage();
	expect(p.model.suggestName("https://mcp.linear.app/mcp")).toBe("linear");
	expect(p.model.suggestName("https://docs.mcp.cloudflare.com/mcp")).toBe("cloudflare-docs");
	expect(p.model.suggestName("https://api.githubcopilot.com/mcp/")).toBe("githubcopilot");
	expect(p.model.suggestName("not a url")).toBe("");
	const form = () => p.root.querySelector('section[aria-label="Add MCP server"]') as HTMLElement;
	const field = (label: string) => form().querySelector(`[aria-label="${label}"]`) as HTMLInputElement;
	// A server behind a sign-in that registers bots: the token field only when asked for.
	await p.press("Add MCP server");
	await fire(field("Server address or setup"), "input", { target: { value: "https://mcp.notes.example/mcp" } });
	p.on("POST", "/api/connections/look", () => ({ found: { kind: "oauth", url: "https://mcp.notes.example/mcp", register: true, provider: "mcp.notes.example", scopes: ["read"], pkce: "s256" }, redirects: ["http://127.0.0.1:7766/oauth/callback"] }));
	await p.press("Look");
	await settle();
	expect(field("Name").value).toBe("notes");
	expect(pageText(form())).toMatch(/Signs in with mcp\.notes\.example\. bots registers itself there; you approve once in your browser\./);
	expect(pageText(form())).toMatch(/Asks for: read/);
	expect(form().querySelectorAll('input[type="password"]').length, "no token field for a sign-in").toBe(0);
	p.calls.length = 0;
	p.on("POST", "/api/connections/mcp", () => ({ connection: "notes", version: "v2", kind: "oauth", next: "connect" }));
	p.on("GET", "/api/connections", () => ({ connections: [app("notes", { type: "mcp", auth: "oauth2_code", status: "needs_connect" })], ...connInfo({ version: "v2" }) }));
	p.on("POST", "/api/connections/notes/connect", () => ({ url: "https://mcp.notes.example/authorize?x" }));
	await p.press("Add server");
	await settle();
	expect(p.calls.filter((c) => c.method === "POST").map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/connections/mcp", "POST /api/connections/notes/connect"]);
	expect(p.calls.find((c) => c.path === "/api/connections/mcp")!.body).toEqual({ name: "notes", url: "https://mcp.notes.example/mcp", description: "", version: "v1" });
	expect(form(), "the form is closed").toBe(null);
	// A server that takes a token: the field, emptied before the request leaves, sent after the app is added.
	await p.press("Add MCP server");
	await fire(field("Server address or setup"), "input", { target: { value: "https://mcp.tok.example/mcp" } });
	p.on("POST", "/api/connections/look", () => ({ found: { kind: "token", url: "https://mcp.tok.example/mcp", scheme: "Bearer" }, redirects: [] }));
	await p.press("Look");
	await settle();
	expect(pageText(form())).toMatch(/Takes a token or API key/);
	const token = form().querySelector('input[data-key="secret:mcp.secret"]') as HTMLInputElement;
	token.value = "tok_TYPED_0123456789";
	p.calls.length = 0;
	p.on("POST", "/api/connections/mcp", () => ({ connection: "tok", version: "v3", kind: "token", next: "secret" }));
	p.on("POST", "/api/connections/tok/secrets/secret", () => ({ ok: true, connection: app("tok", { type: "mcp" }) }));
	await p.press("Add server");
	await settle();
	expect(p.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/connections/mcp", "/api/connections/tok/secrets/secret"]);
	expect(JSON.stringify(p.calls.find((c) => c.path === "/api/connections/mcp")!.body)).not.toContain("tok_TYPED");
	expect(token.value, "emptied").toBe("");
	// A server that does not answer: the reason, and no Add.
	await p.press("Add MCP server");
	await fire(field("Server address or setup"), "input", { target: { value: "https://down.example/mcp" } });
	p.on("POST", "/api/connections/look", () => ({ found: { kind: "failed", url: "https://down.example/mcp", why: "The server could not be reached (ENOTFOUND)." }, redirects: [] }));
	await p.press("Look");
	await settle();
	expect(pageText(form())).toContain("The server could not be reached (ENOTFOUND).");
	expect(p.button("Add server")).toBe(undefined);
});

test("Add MCP server: a sign-in with a provider on another site is added only once the owner ticked the box that names both", async () => {
	const p = await appsPage();
	const form = () => p.root.querySelector('section[aria-label="Add MCP server"]') as HTMLElement;
	await p.press("Add MCP server");
	await fire(form().querySelector('[aria-label="Server address or setup"]')!, "input", { target: { value: "https://mcp.shop.example/mcp" } });
	p.on("POST", "/api/connections/look", () => ({ found: { kind: "oauth", url: "https://mcp.shop.example/mcp", register: true, provider: "auth.other.example", scopes: [], pkce: "s256", crossing: { server: "mcp.shop.example", provider: "auth.other.example" } }, redirects: [] }));
	await p.press("Look");
	await settle();
	expect(pageText(form())).toContain("mcp.shop.example will get access to your auth.other.example account.");
	p.calls.length = 0;
	await p.press("Add server");
	await settle();
	expect(p.calls.filter((c) => c.method === "POST")).toEqual([]);
	expect(pageText(form())).toContain("Tick the box about your auth.other.example account first");
	p.on("POST", "/api/connections/mcp", () => ({ connection: "shop", version: "v2", kind: "oauth", next: "ready" }));
	const box = [...form().querySelectorAll("label")].find((l) => l.textContent!.includes("will get access"))!.querySelector("input")!;
	await fire(box, "click");
	await p.press("Add server");
	await settle();
	expect((p.calls.find((c) => c.path === "/api/connections/mcp")!.body as { confirm_provider?: string }).confirm_provider).toBe("auth.other.example");
});

test("Add MCP server from a paste: the server tries it and adds it, says how many tools; a refused key is typed again in place, a taken name changed, and a setup with no key goes on to Look", async () => {
	const p = await appsPage();
	const form = () => p.root.querySelector('section[aria-label="Add MCP server"]') as HTMLElement;
	const field = (label: string) => form().querySelector(`[aria-label="${label}"]`) as HTMLInputElement;
	const KEY = "lin_api_PASTED_0123456789"; // gitleaks:allow (a stand-in key)
	const text = `claude mcp add --transport http linear https://mcp.linear.app/mcp --header "Authorization: Bearer ${KEY}"`;
	const found = { name: "linear", url: "https://mcp.linear.app/mcp", description: "", header: "Authorization" };
	await p.press("Add MCP server");
	await fire(field("Server address or setup"), "input", { target: { value: text } });
	// The name is taken: nothing added, and the name in place to change.
	let answer: Record<string, unknown> = { error: "There is already an app called linear. Pick another name.", fix: "name", found };
	let status = 409;
	p.on("POST", "/api/connections/paste", () => ({ status, json: answer }));
	const pasted = () => p.calls.filter((c) => c.path === "/api/connections/paste").map((c) => c.body);
	{
		await p.press("Look");
		await settle();
		expect(pasted()).toEqual([{ text, version: "v1" }]);
		expect(pageText(form())).toContain("There is already an app called linear.");
		expect(field("Name").value).toBe("linear");
		await fire(field("Name"), "input", { target: { value: "linear-work" } });
		// The server refuses the key: a key field in place, with the header it goes in.
		answer = { error: "The server refused the key (HTTP 401). Check it, then type or paste it again.", fix: "key", found: { ...found, name: "linear-work" } };
		status = 422;
		await p.press("Try again");
		await settle();
		expect(pasted().at(-1)).toEqual({ text, version: "v1", name: "linear-work" });
		expect(pageText(form())).toContain("The server refused the key (HTTP 401).");
		expect(pageText(form())).toMatch(/With its key in Authorization/);
		expect(field("Name").value, "the name typed stays").toBe("linear-work");
		const key = form().querySelector('input[data-key="secret:mcp.pastekey"]') as HTMLInputElement;
		expect(key, "a key field").toBeTruthy();
		expect(key.type).toBe("password");
		// An empty key is not sent.
		const before = pasted().length;
		await p.press("Try again");
		expect(pasted().length).toBe(before);
		expect(pageText(form())).toMatch(/Type or paste the secret first/);
		// The key typed in place goes with the same text, and the field is emptied before the request leaves; then it is added, and the
		// form says how many tools the server has.
		key.value = "lin_api_FIXED_0123456789"; // gitleaks:allow
		answer = { connection: "linear-work", version: "v2", tools: 12 };
		status = 201;
		p.on("GET", "/api/connections", () => ({ connections: [app("linear-work", { type: "mcp", auth: "bearer" })], ...connInfo({ version: "v2" }) }));
		await p.press("Try again");
		await settle();
		expect(pasted().at(-1)).toEqual({ text, version: "v1", name: "linear-work", secret: "lin_api_FIXED_0123456789" }); // gitleaks:allow
		expect(key.value, "emptied").toBe("");
		expect(pageText(form())).toMatch(/Connected: 12 tools\. linear-work is added\./);
		expect(pageText(p.root)).toMatch(/linear-work/);
		await p.press("Done");
		expect(form(), "closed").toBe(null);
		// A setup with no key: discovery takes over with the address and the name it gave.
		await p.press("Add MCP server");
		await fire(field("Server address or setup"), "input", { target: { value: JSON.stringify({ mcpServers: { Notes: { url: "https://mcp.notes.example/mcp" } } }) } });
		answer = { next: "look", found: { name: "notes", url: "https://mcp.notes.example/mcp", description: "", header: null } };
		status = 200;
		p.on("POST", "/api/connections/look", () => ({ found: { kind: "none", url: "https://mcp.notes.example/mcp" }, redirects: [] }));
		await p.press("Look");
		await settle();
		expect(p.calls.find((c) => c.path === "/api/connections/look")!.body).toEqual({ url: "https://mcp.notes.example/mcp" });
		expect(field("Name").value).toBe("notes");
		expect(pageText(form())).toMatch(/Needs no sign-in/);
		// A refusal the server read nothing from is shown as it is.
		await p.press("Cancel");
		await p.press("Add MCP server");
		await fire(field("Server address or setup"), "input", { target: { value: '{"mcpServers": {"fs": {"command": "npx"}}}' } });
		answer = { error: "This is a stdio server, a program that runs on your computer. bots only adds HTTP servers here: use the server's https address, if it has one." };
		status = 400;
		await p.press("Look");
		await settle();
		expect(pageText(form())).toMatch(/bots only adds HTTP servers here/);
		expect(p.button("Add server")).toBe(undefined);
	}
});

// ---- a plugin's apps tab ----

test("Apps split: MCP & APIs lists only the apps added here and says where the rest are, and the plugin's tab lists its own", async () => {
	const p = await appsPage();
	const plugins = await import("../plugins/host.ts");
	let removed = "";
	plugins.setImporter(async () => ({ view: (ctx: { h: (...a: unknown[]) => unknown }) => ctx.h("p", {}, "the catalogue"), removeApp: (_ctx: unknown, name: string) => { removed = name; return true; } }));
	p.S.connections = [app("linear", { type: "mcp", plugin: null }), app("composio-gmail", { type: "mcp", plugin: "composio" }), app("composio-notion", { type: "mcp", plugin: "composio" })];
	p.S.pages = [{ plugin: "composio", id: "catalogue", label: "Composio", module: "composio.js", styles: [], place: "apps" }];
	const core = pageText(await p.draw());
	expect(core).toMatch(/linear/);
	expect(core).not.toMatch(/composio-gmail/);
	expect(core).toMatch(/2 apps Composio added are on the\s+Composio\s+tab\./);
	const { route } = await p.mod("router");
	p.at("#/settings/plugin/composio/catalogue");
	await act(async () => { await plugins.loadAppsTab(route()); });
	const own = await p.draw("#/settings/plugin/composio/catalogue");
	const text = pageText(own);
	expect(text).toMatch(/composio-gmail/);
	expect(text).toMatch(/composio-notion/);
	expect(text).not.toMatch(/linear/);
	expect(text).toMatch(/the catalogue/);
	expect(text).not.toMatch(/Add MCP server/);
	await fire([...p.row("composio-gmail").querySelectorAll("td.acts button")].find((b) => b.textContent === "Remove")!, "click");
	expect(removed).toBe("composio-gmail");
});

// ---- moved from test/state2-ui.test.ts ----

test("the add-app form's fields each have their own key: its Name and its auth header name differ, and the app: prefix stays", async () => {
	const p = await formPage();
	const keys = async (auth: string) => { await p.set(p.selectFor("oauth2_code"), auth); return [...p.form().querySelectorAll("[data-key]")].map((n) => n.getAttribute("data-key")!); };
	for (const auth of ["header", "query", "basic", "oauth2_code", "oauth2_client"]) {
		const k = await keys(auth);
		expect(new Set(k).size, auth + ": no two fields share a key: " + k.join(",")).toBe(k.length);
		expect(k.every((x) => x.startsWith("app:") || x.startsWith("secret:"))).toBe(true);
	}
	const h = await keys("header");
	expect(h.includes("app:name") && h.includes("app:auth.name")).toBe(true);
});

test("Add app keeps the form, saying it adds, until its secrets are stored, and closes it once they are", async () => {
	const p = await formPage();
	await p.set(p.byKey("app:name"), "cal");
	await p.set(p.byKey("app:url"), "https://api.example.com/v1");
	await p.set(p.byKey("app:opname0"), "get");
	await p.set(p.byKey("app:oppath0"), "/x");
	(p.form().querySelector('input[data-key="secret:new.secret"]') as HTMLInputElement).value = "tok";
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const x = app("cal", { status: "not_set", slots: [] });
	p.on("POST", "/api/connections", () => ({ connection: x, version: "v2" }));
	p.on("POST", "/api/connections/cal/secrets/secret", async () => { await gate; return { connection: { ...x, status: "ready" } }; });
	await fire(p.button("Add app"), "click");
	await settle();
	expect(p.form(), "the form stays while its secrets are still being stored").toBeTruthy();
	expect(p.button("Adding…")).toBeTruthy();
	expect(p.button("Cancel", p.form()), "and cannot be cancelled meanwhile").toBe(undefined);
	release();
	await settle();
	expect(p.form(), "cleared once the secrets are in").toBe(null);
});

test("Apps: a loopback-only sign-in from the tailnet shows Connect, asks for the address the other tab ended on, and Finish sends it", async () => {
	const photos = app("photos", { type: "mcp", auth: "oauth2_code", status: "needs_connect", connect: "studio" });
	const p = await appsPage({ connections: [photos], info: { local: false, here: true } });
	p.on("POST", "/api/connections/photos/connect", () => ({ url: "https://photos.example/authorize?x", paste: true }));
	await fire(findAll(p.row("photos"), (n) => n.tag === "button" && pageText(n).trim() === "Connect")[0], "click");
	await settle();
	await p.draw();
	expect(p.text()).toMatch(/Continue to photos\.example to sign in/);
	expect(p.text()).toMatch(/only returns to the computer bots runs on/);
	const box = p.root.querySelector('[aria-label="The address the sign-in to photos ended on"]') as HTMLInputElement;
	expect(box).toBeTruthy();
	p.on("POST", "/api/connections/photos/finish", () => ({ ok: true, name: "photos" }));
	await fire(box, "input", { target: { value: " http://127.0.0.1:7766/oauth/callback?code=c&state=s " } });
	p.calls.length = 0;
	await p.press("Finish");
	await settle();
	expect(p.calls.find((c) => c.path === "/api/connections/photos/finish")!.body).toEqual({ address: "http://127.0.0.1:7766/oauth/callback?code=c&state=s" });
	await p.draw();
	expect(p.root.querySelector('[aria-label="The address the sign-in to photos ended on"]'), "gone once finished").toBe(null);
});

test("Apps: from this Mac a loopback sign-in comes back by itself, so no paste field", async () => {
	const p = await appsPage({ connections: [app("photos", { type: "mcp", auth: "oauth2_code", status: "needs_connect", connect: "studio" })] });
	p.on("POST", "/api/connections/photos/connect", () => ({ url: "https://photos.example/authorize?x" }));
	await fire(findAll(p.row("photos"), (n) => n.tag === "button" && pageText(n).trim() === "Connect")[0], "click");
	await settle();
	await p.draw();
	expect(p.text()).toMatch(/This tab refreshes when you come back/);
	expect(p.root.querySelector('[aria-label="The address the sign-in to photos ended on"]')).toBe(null);
});

test("Apps: a sign-in finished in the provider's tab drops its link once the apps are read again, on connection.changed or on coming back to the tab; a Reconnect of an app that stays ready keeps it", async () => {
	for (const how of ["event", "return"] as const) {
		const p = await appsPage({ connections: [app("photos", { type: "mcp", auth: "oauth2_code", status: "needs_connect", connect: "home" })] });
		p.on("POST", "/api/connections/photos/connect", () => ({ url: "https://photos.example/authorize?x" }));
		await fire(findAll(p.row("photos"), (n) => n.tag === "button" && pageText(n).trim() === "Connect")[0], "click");
		await settle();
		await p.draw();
		expect(p.text()).toMatch(/Continue to photos\.example to sign in/);
		p.on("GET", "/api/connections", () => ({ connections: [app("photos", { type: "mcp", auth: "oauth2_code", status: "ready", connect: "home" })], ...connInfo() }));
		if (how === "event") (await p.mod("events")).onEvent({ source: "bots", type: "connection.changed", persona: null, data: {} });
		else document.dispatchEvent(new Event("visibilitychange"));
		await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
		await settle();
		expect(p.text(), how + ": the row is connected").toMatch(/Connected/);
		expect(p.text(), how + ": and its link is gone").not.toMatch(/Continue to photos\.example/);
	}
	const p = await appsPage({ connections: [app("photos", { type: "mcp", auth: "oauth2_code", status: "ready", connect: "home" })] });
	p.on("POST", "/api/connections/photos/connect", () => ({ url: "https://photos.example/authorize?y" }));
	await fire(findAll(p.row("photos"), (n) => n.tag === "button" && pageText(n).trim() === "Reconnect")[0], "click");
	await settle();
	(await p.mod("events")).onEvent({ source: "bots", type: "connection.changed", persona: null, data: {} });
	await act(async () => { await new Promise((r) => setTimeout(r, 450)); });
	await settle();
	expect(p.text(), "a reconnect of a ready app keeps its link").toMatch(/Continue to photos\.example to sign in/);
});

test("Apps: Refresh tools on an MCP server lists its tools again and says what changed; an API app has no such button", async () => {
	const p = await appsPage({ connections: [app("notes", { type: "mcp" }), app("cal", { type: "api" })] });
	const refresh = (row: string) => findAll(p.row(row), (n) => n.tag === "button" && pageText(n).trim() === "Refresh tools")[0];
	expect(refresh("cal")).toBe(undefined);
	p.on("POST", "/api/connections/notes/refresh", () => ({ ok: true, tools: 3, added: ["create_note", "tag_note"], removed: [] }));
	await fire(refresh("notes"), "click");
	await settle();
	await p.draw();
	expect(p.calls.some((c) => c.method === "POST" && c.path === "/api/connections/notes/refresh")).toBe(true);
	expect(p.text()).toMatch(/notes lists 3 tools\. New: create_note, tag_note\./);
	const { refreshWords } = await import("./actions.ts");
	expect(refreshWords("notes", { tools: 2, added: [], removed: [], connected: true })).toBe("notes is connected and lists 2 tools.");
	expect(refreshWords("notes", { tools: 1, added: [], removed: ["a"] })).toBe("notes lists 1 tool. Gone: a.");
	p.on("POST", "/api/connections/notes/refresh", () => { throw Object.assign(new Error("notes did not connect"), { status: 409 }); });
	await fire(refresh("notes"), "click");
	await settle();
	await p.draw();
	expect(p.text()).toMatch(/did not connect/);
	expect(p.text()).not.toMatch(/notes lists 3 tools/);
});
