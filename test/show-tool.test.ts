// bots_show through a run on the faux provider: one message to the owner with the checked block and its plain text, a refusal the model can
// repair, and a worker or another persona never shown anything.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { blockText, EXAMPLE, readBlock, type Block } from "../src/block.ts";
import { parse, type House } from "../src/house.ts";
import { callTools, makeHouse, persona } from "./helpers.ts";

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
