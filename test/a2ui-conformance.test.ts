// What bots makes is a standard A2UI v1.0 message in a standard catalog: the expansions are run through the published schemas (vendored in
// test/fixtures/a2ui-v1, Apache-2.0, github.com/google/A2UI) with a small checker (test/a2ui-schema.ts), against the house catalog and against the
// basic catalog it is cut down from; the catalog file is itself a v1.0 catalog definition; and the policy file the validator reads agrees with it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { LEGACY_OWNER } from "../src/owner.ts";
import { actionRecord, checkChoice, checkForm, CATALOG_ID, describe, expandChoice, expandForm, validate, type ChoiceSpec, type Policy, type FormSpec, type SurfaceFile } from "../src/surface.ts";
import { checker, type Docs } from "./a2ui-schema.ts";

const fixture = (name: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/a2ui-v1/${name}`, import.meta.url), "utf8"));
const house = JSON.parse(fs.readFileSync(new URL("../src/surface-catalog.json", import.meta.url), "utf8"));
const HOUSE_POLICY: Policy = JSON.parse(fs.readFileSync(new URL("../src/surface-policy.json", import.meta.url), "utf8"));
const basic = fixture("basic_catalog.json");
const base = { "agent_to_renderer.json": fixture("agent_to_renderer.json"), "common_types.json": fixture("common_types.json"), "renderer_to_agent.json": fixture("renderer_to_agent.json") };
const against = (catalog: unknown) => checker({ ...base, "catalog.json": catalog } as Docs);
const SID = "s_01JDZK8Q2M0000000000000000";

const choice = checkChoice({ question: "Which day?", options: ["Tuesday", "Wednesday", "Friday"] }, LEGACY_OWNER) as ChoiceSpec;
const forms: FormSpec[] = [
	checkForm({ title: "Dinner on Friday", fields: [{ label: "Where", type: "choice", options: ["Le Bistro", "Chez Paul"], required: true }, { label: "Party size", type: "number", required: true }, { label: "Day", type: "date" }, { label: "Notes", type: "text" }], submit: "Book it" }, LEGACY_OWNER) as FormSpec,
	checkForm({ title: "Nothing required", fields: [{ label: "Notes", type: "text" }, { label: "Size", type: "number" }, { label: "When", type: "date" }, { label: "Pick", type: "choice", options: ["a", "b"] }], submit: "Send" }, LEGACY_OWNER) as FormSpec,
	checkForm({ title: "All required", fields: [{ label: "A", type: "text", required: true }, { label: "B", type: "date", required: true }], submit: "Send" }, LEGACY_OWNER) as FormSpec,
];
const messages = [expandChoice(choice, SID), ...forms.map((f) => expandForm(f, SID))];

test("the checker is not vacuous: it refuses a wrong message with the reasons the schema gives", () => {
	const c = against(house);
	const good = messages[1];
	assert.deepEqual(c.errors("agent_to_renderer.json", good), []);
	const clone = () => JSON.parse(JSON.stringify(good));
	for (const [what, mutate, re] of [
		["a component outside the catalog", (m: any) => m.createSurface.components.push({ id: "x", component: "Image", url: "a" }), /matches 0 of oneOf/],
		["an extra top-level key", (m: any) => (m.theme = {}), /matches 0 of oneOf/],
		["a wrong version", (m: any) => (m.version = "0.9"), /matches 0 of oneOf/],
		["a button with no action", (m: any) => delete m.createSurface.components.find((x: any) => x.id === "submit").action, /matches 0 of oneOf/],
		["a check that is not a call", (m: any) => (m.createSurface.components.find((x: any) => x.id === "submit")["@checks"] = [{ message: "x" }]), /condition is required|matches 0 of oneOf/],
	] as const) {
		const m = clone();
		mutate(m);
		const errs = c.errors("agent_to_renderer.json", m);
		assert.ok(errs.length > 0, `${what} was accepted`);
		assert.match(errs.join("\n"), re, what);
	}
});

test("a choice and every kind of form that bots expands is a valid createSurface message in the house catalog and in the basic catalog", () => {
	for (const catalog of [house, basic]) {
		const c = against(catalog);
		for (const m of messages) assert.deepEqual(c.errors("agent_to_renderer.json", m), [], JSON.stringify(m).slice(0, 80));
	}
	for (const m of messages) assert.deepEqual(validate(m), [], "and bots' own validator agrees");
});

test("a submit carries a required check for each required field, over that field's bound path, and none when no field is required", () => {
	const checks = (m: any) => m.createSurface.components.find((x: any) => x.id === "submit")?.["@checks"];
	assert.deepEqual(checks(messages[1]), [
		{ condition: { "@call": "required", args: { value: { "@path": "/f1" } } }, message: "Where is required." },
		{ condition: { "@call": "required", args: { value: { "@path": "/f2" } } }, message: "Party size is required." },
	]);
	assert.equal(checks(messages[2]), undefined);
	assert.equal(checks(messages[3]).length, 2);
	assert.equal(checks(messages[0]), undefined, "a question has no submit");
	// The validator holds them to what they are: required, over a path some input binds.
	const m = (patch: (x: any) => void) => {
		const x = JSON.parse(JSON.stringify(messages[1]));
		patch(x);
		return validate(x);
	};
	const submit = (x: any) => x.createSurface.components.find((c: any) => c.id === "submit");
	assert.equal(m(() => {}).length, 0);
	assert.ok(m((x) => (submit(x)["@checks"][0].condition.args.value["@path"] = "/f9")).some((e) => /bound by no input/.test(e.message)));
	assert.ok(m((x) => (submit(x)["@checks"][0].condition["@call"] = "regex")).some((e) => /required over a bound path/.test(e.message)));
	assert.ok(m((x) => (submit(x)["@checks"][0].condition.args.value = "literal")).some((e) => /required over a bound path/.test(e.message)));
	assert.ok(m((x) => (submit(x)["@checks"] = Array.from({ length: 13 }, () => submit(x)["@checks"][0]))).some((e) => /at most 12/.test(e.message)));
});

test("the press is a valid renderer-to-agent action", () => {
	const c = against(house);
	const file = (spec: ChoiceSpec | FormSpec, a2ui: any): SurfaceFile => ({ v: 1, id: SID, persona: "chief", kind: spec.kind, run: null, created: "2026-11-21T18:00:00.000Z", updated: "2026-11-21T18:00:00.000Z", rev: 1, title: "t", message: "01JDZK8Q2N0000000000000000", thread: "01JDZK8Q2N0000000000000000", origin: { trusted: true, tainted: false, browsed: false }, state: "open", expires: "2026-11-28T18:00:00.000Z", a2ui, fallback: "x", actions: [] });
	const f1 = file(choice, messages[0]);
	const b1 = describe(f1.a2ui).buttons[1];
	assert.deepEqual(c.errors("renderer_to_agent.json", actionRecord(f1, b1, {}, [], "2026-11-21T18:02:11.000Z").a2ui), []);
	const f2 = file(forms[0], messages[1]);
	const d2 = describe(f2.a2ui);
	assert.deepEqual(c.errors("renderer_to_agent.json", actionRecord(f2, d2.buttons[0], { f1: ["2"], f2: "2", f3: "", f4: "x" }, [], "2026-11-21T18:02:11.000Z").a2ui), []);
});

test("the catalog file is a v1.0 catalog definition: only the keys the definition allows, its components and functions in the definition's shapes", () => {
	const c = checker({ "catalog_definition.json": fixture("catalog_definition.json"), "common_types.json": base["common_types.json"] } as Docs);
	assert.deepEqual(c.errors("catalog_definition.json", house), []);
	assert.equal(house.catalogId, "bots:house@1");
	assert.equal(CATALOG_ID, house.catalogId);
	assert.equal(house.protocolVersion, "1.0");
	assert.deepEqual(Object.keys(house.components).sort(), ["Button", "ChoicePicker", "Column", "DateTimeInput", "Row", "Text", "TextField"]);
	assert.deepEqual(Object.keys(house.functions).sort(), ["length", "regex", "required"]);
	// The control: bots' own keys, which the old file had, are not allowed in a catalog definition.
	for (const key of ["about", "limits", "events", "refused"]) assert.ok(c.errors("catalog_definition.json", { ...house, [key]: {} }).length > 0, key);
	// And what the catalog lists is what the basic catalog it is cut down from lists, with fewer values.
	const props = (def: any): Record<string, any> => Object.assign({}, def.properties, ...(def.allOf ?? []).map(props));
	for (const [name, def] of Object.entries<any>(house.components)) {
		const was = props(basic.components[name]);
		for (const [k, v] of Object.entries<any>(props(def))) {
			assert.ok(k in was, `${name}.${k} is a property of the basic catalog`);
			if (v.enum) assert.ok(v.enum.every((x: string) => was[k].enum.includes(x)), `${name}.${k} has only values the basic catalog has`);
		}
	}
});

test("the policy file the validator reads agrees with the catalog: the same components, properties and required names, the same patterns and call names", () => {
	const props = (def: any): Record<string, any> => Object.assign({}, def.properties, ...(def.allOf ?? []).map(props));
	const required = (def: any): string[] => [...(def.required ?? []), ...(def.allOf ?? []).flatMap(required)];
	assert.deepEqual(Object.keys(HOUSE_POLICY.components).sort(), Object.keys(house.components).sort());
	for (const [name, p] of Object.entries(HOUSE_POLICY.components)) {
		const def = house.components[name];
		const cat = props(def);
		for (const k of Object.keys(p.properties)) assert.ok(k in cat || k === "@checks", `${name}.${k} is in the catalog`);
		for (const k of Object.keys(cat)) assert.ok(k in p.properties || k === "component" || k === "@checks", `${name}.${k} is in the policy`);
		for (const [k, spec] of Object.entries(p.properties)) if (spec.enum) assert.deepEqual([...spec.enum].sort(), [...cat[k].enum].sort(), `${name}.${k}`);
		assert.deepEqual(p.required.sort(), required(def).filter((k) => k !== "component").sort(), `${name} required`);
		// A component that takes checks takes them in the catalog too (through Checkable).
		assert.equal("@checks" in p.properties, JSON.stringify(def).includes("Checkable"), `${name} @checks`);
	}
	assert.deepEqual(Object.keys(HOUSE_POLICY.functions).sort(), Object.keys(house.functions).sort());
	assert.deepEqual(HOUSE_POLICY.functions.regex.patterns, house.functions.regex.properties.args.properties.pattern.enum);
	assert.equal(HOUSE_POLICY.events.namePattern, house.components.Button.allOf[1].properties.action.properties.event.properties.name.pattern);
});
