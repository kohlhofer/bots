// bots_show through a run on the faux provider: one message to the owner with the checked block and its plain text, a refusal the model can
// repair, and a worker or another persona never shown anything.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { blockText, EXAMPLE, readBlock, type Block } from "../src/block.ts";
import { parse, type House } from "../src/house.ts";
import { actionId, findMessage, listSurfaces } from "../src/surface.ts";
import openui from "../plugins/openui/index.ts";
import { readShow } from "../src/tools/show.ts";
import { isTrusted } from "../src/gate.ts";
import { callTools, makeHouse, openRuntime, persona } from "./helpers.ts";

/** The owner's messages that carry a block, as the house reads them. */
function blocks(house: House) {
	const dir = house.inbox(house.owner.id);
	return fs.readdirSync(dir).filter((n) => n.endsWith(".md")).map((n) => ({ file: path.join(dir, n), ...parse(fs.readFileSync(path.join(dir, n), "utf8"), n.slice(0, -3), house.owner.id) })).filter((m) => m.meta.block || /^block: /m.test(fs.readFileSync(m.file, "utf8")));
}

const SHOW: [string, JsonObject] = ["bots_show", { block: EXAMPLE, text: "The week, at a glance." }];

test("a persona's call writes one message to the owner: the tree in its block header, the plain text as its body", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const [r] = await callTools(house, "chief", [SHOW]);
	assert.equal(r.isError, false);
	assert.match(r.text, /^Shown as a block in \S+ to alex \(thread \S+, hop 1\)\. End your turn unless you have more to do\.$/);
	const [m] = blocks(house);
	const want = readBlock(EXAMPLE, "The week, at a glance.") as Block;
	assert.deepEqual(m.meta.block, want);
	assert.deepEqual([m.meta.from, m.meta.to, m.meta.kind], ["chief", "alex", "message"]);
	assert.equal(m.body.trim(), blockText(want));
	// What older code would read: the header dropped, the body on its own.
	const file = fs.readFileSync(m.file, "utf8");
	assert.match(file, /^block: \{"v":1,"words":"The week, at a glance\.","root":\{"c":"Card"/m, "one JSON line in the header");
	assert.deepEqual(parse(file.replace(/^block: .*\n/m, ""), m.meta.id, "alex").meta.block, undefined);
});

test("a block that does not check is refused with where and what, and nothing is written", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const [r] = await callTools(house, "chief", [["bots_show", { block: `root = Card("Disk", [Stat("Free", "85%")])` }]]);
	assert.match(r.text, /^Not shown: VALIDATION_FAILED at \/block: a block needs at least two items .* Fix it and call again, or say it in words with bots_send\.$/);
	assert.equal(blocks(house).length, 0);
});

test("a header that was tampered with is read as the plain message it also is", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	await callTools(house, "chief", [SHOW]);
	const [m] = blocks(house);
	fs.writeFileSync(m.file, fs.readFileSync(m.file, "utf8").replace('"c":"Callout"', '"c":"Link","href":"https://x.test"'));
	const [again] = blocks(house);
	assert.equal(again.meta.block, undefined);
	assert.match(again.body, /The laptop missed Tuesday/);
});

const PICK = 'Choice("Which route?", ["Train", "Bus"])';
const ROUTES = `root = Card("Routes", [times, pick])
times = BarChart("Travel", [Bar("Train", 35), Bar("Bus", 50)], "min")
pick = ${PICK}`;

test("without a display plugin bots_show stays display-only", async () => {
	const house = makeHouse({ chief: persona("Chief.") });
	const [r] = await callTools(house, "chief", [["bots_show", { block: ROUTES }]]);
	assert.match(r.text, /Choice is not a component/);
	assert.equal(listSurfaces(house, "chief").length, 0);
	assert.equal(blocks(house).length, 0);
});

const withPlugin = `plugins: [${JSON.stringify(path.resolve("plugins/openui"))}]\n`;

test("one OpenUI report and choice share a message, thread, plain fallback and the standalone tools' cap", async () => {
	const house = makeHouse({ chief: persona("Chief.") }, withPlugin);
	const results = await callTools(house, "chief", [
		["bots_show", { block: ROUTES, text: "Two routes.", thread: "trip" }],
		["bots_ui_choice", { question: "When?", options: ["Now", "Later"] }],
	]);
	assert.match(results[0].text, /^Shown s_/);
	assert.match(results[1].text, /one question or form for each run/);
	const files = listSurfaces(house, "chief");
	assert.equal(files.length, 1);
	const [f] = files;
	const [m] = blocks(house);
	assert.deepEqual([m.meta.id, m.meta.kind, m.meta.surface, m.meta.thread, f.thread], [f.message, "question", f.id, "trip", "trip"]);
	assert.deepEqual(m.meta.block?.root.children.map((c) => c.c), ["BarChart"]);
	assert.equal(m.body.trim(), f.fallback);
	assert.match(m.body, /^Two routes\.[\s\S]*Train: 35 min[\s\S]*Which route\?\n\nAnswers: Train · Bus/);
});

test("an OpenUI form validates required fields, accepts once and sends only an untrusted answer from bots", async () => {
	const house = makeHouse({ chief: persona("Chief.") }, withPlugin);
	const block = `root = Card("Visit", [Stat("Seats left", 3), form])
form = Form("Trip details", [Field("Route", "choice", true, ["Train", "Bus"]), Field("Day", "date", required=true), Field("Seats", "number"), Field("Notes", "text", false)], "Send details")`;
	const [result] = await callTools(house, "chief", [["bots_show", { block }]]);
	assert.match(result.text, /^Shown s_.*as a form/);
	const [f] = listSurfaces(house, "chief");
	const { rt } = await openRuntime(house);
	try {
		const answer = (values: object) => rt.answerSurface(f.id, { persona: "chief", rev: f.rev, component: "submit", values });
		assert.equal(answer({}).status, 400);
		assert.equal(answer({ f1: ["2"], f2: "2027-05-01", f3: "2" }).status, 200);
		assert.equal(answer({}).status, 409);
		const m = findMessage(house, "chief", actionId(f.id))!;
		assert.deepEqual([m.meta.from, m.meta.kind, m.meta.thread], ["bots", "ui-action", f.thread]);
		assert.deepEqual(m.meta.ui?.fields.map((field) => field.value), [["2"], "2027-05-01", "2", ""]);
		assert.equal(isTrusted([m], ["message"], house.owner.id), false);
	} finally {
		await rt.close();
	}
});

test("standalone OpenUI controls use the surface validators and a refused card writes neither half", async () => {
	const house = makeHouse({ chief: persona("Chief.") }, withPlugin);
	for (const [source, kind] of [[PICK, "choice"], ['Form("Trip", [Field("When", "date")], "Send")', "form"]]) {
		const result = readShow("root = " + source, undefined, house.owner, openui.display);
		assert.ok(!("path" in result));
		assert.equal(result.spec?.kind, kind);
		assert.equal(result.block, undefined);
	}
	const bad = [
		['root = Choice("Go?", ["Go", "Approve"])', /approval cards/],
		['root = Form("Details", [Field("Password", "text")], "Send")', /secret/],
		['root = Form("Details", [Field("Name", "text", "true")], "Send")', /true or false/],
		[`root = Card("Enter your PIN", [Tag("Details"), ${PICK}])`, /secret/],
		[`root = Card("Trip", [${PICK}, ${PICK}])`, /only one/],
		[`root = Card("Trip", [Row([${PICK}])])`, /cannot go here/],
		[`root = Card("Trip", [Button("Go", "run"), ${PICK}])`, /not a component/],
	] as const;
	const results = await callTools(house, "chief", bad.map(([block]) => ["bots_show", { block }]));
	for (const [i, [, reason]] of bad.entries()) assert.match(results[i].text, reason);
	assert.equal(listSurfaces(house, "chief").length, 0);
	assert.equal(blocks(house).length, 0);
});
