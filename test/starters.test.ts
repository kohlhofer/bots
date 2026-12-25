// The starter bots the page offers (starters/, web/home/starters.ts): each loads as it is, asks for no tool, no connection and no schedule, and
// names no tool a bot does not have.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { parsePersona } from "../src/persona.ts";

const dir = new URL("../starters/", import.meta.url);
const EVERY_BOT_HAS = ["bots_send", "bots_ask", "bots_remember", "bots_rewrite_memory", "bots_schedule_set", "bots_schedule_remove", "bots_show", "bots_ui_choice", "bots_ui_form"];

test("each starter bot loads, and needs nothing but what every bot has", () => {
	const ids = fs.readdirSync(dir);
	assert.equal(ids.length, 4);
	for (const id of ids) {
		const text = fs.readFileSync(new URL(`${id}/persona.md`, dir), "utf8");
		const p = parsePersona(id, text);
		assert.ok(p.name && p.description, `${id} has a name and a description`);
		assert.deepEqual([p.tools, p.mcp, p.schedule], [[], [], []], id);
		for (const t of text.match(/bots_[a-z_]+/g) ?? []) assert.ok(EVERY_BOT_HAS.includes(t), `${id} names ${t}`);
		assert.doesNotMatch(text, /\bpersonas?\b/i, "the owner reads it on its card");
	}
});
