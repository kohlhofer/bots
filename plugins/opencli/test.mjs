import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import plugin from "./index.ts";

const env = { text: text => ({ output: [{ type: "text", text }] }) };
const searchArgs = { command: "wikipedia search", query: "two words" };

test("each offered command is a public, browser-free read in the pinned package", () => {
	const manifest = JSON.parse(readFileSync(new URL("./node_modules/@jackwener/opencli/cli-manifest.json", import.meta.url)));
	for (const entry of plugin.tools(env)) {
		assert.equal(entry.available(), undefined);
		assert.equal(entry.effect, "read");
		assert.equal(entry.taints, true);
		assert.equal(entry.tool.replay, "safe");
		for (const command of entry.tool.parameters.properties.command.enum) {
			const spec = manifest.find(x => x.site + " " + x.name === command);
			assert.ok(spec, command);
			assert.deepEqual([spec.strategy, spec.access, spec.browser], ["public", "read", false], command);
			assert.ok(spec.args.some(a => a.name === "limit" && a.type === "int"), command);
			const positional = spec.args.filter(a => a.positional);
			if (entry.tool.name === "opencli_search") assert.equal(positional.length, 1, command);
			else assert.ok(!positional.some(a => a.required), command);
		}
	}
});

test("the real runner handles cancellation", async () => {
	const result = await plugin.tools(env)[0].tool.execute(searchArgs, {}, { abortSignal: AbortSignal.abort() });
	assert.equal(result.isError, true);
	assert.match(result.output[0].text, /cancelled/);
});
