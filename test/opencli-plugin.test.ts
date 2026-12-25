import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { Plugin } from "../src/plugin-api.ts";
import { pluginEnv } from "../src/plugin.ts";
import { makeHouse } from "./helpers.ts";

// Exercise the real child process boundary without installing OpenCLI or contacting a website.
async function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencli-fixture-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const entry = path.join(dir, "index.ts");
	fs.copyFileSync(path.join(import.meta.dirname, "../plugins/opencli/index.ts"), entry);
	const plugin = (await import(pathToFileURL(entry).href)).default as Plugin;
	const [search, feed] = plugin.tools!(pluginEnv(makeHouse({}), () => {}, Date.now));
	const cli = path.join(dir, "node_modules/@jackwener/opencli/dist/src/main.js");
	const install = (script: string) => {
		fs.mkdirSync(path.dirname(cli), { recursive: true });
		fs.writeFileSync(cli, script);
	};
	const call = async (entry: typeof search, args: Record<string, unknown>, abortSignal?: AbortSignal) => {
		const result = await entry.tool.execute(args as never, undefined as never, { abortSignal } as never) as { output: { text: string }[]; isError?: boolean };
		return { text: result.output[0].text, error: !!result.isError };
	};
	return { search, feed, install, call };
}

test("OpenCLI exposes separate read tools, rechecks installation and cleans up the isolated home", async (t) => {
	const { search, feed, install, call } = await fixture(t);
	for (const entry of [search, feed]) {
		assert.equal(entry.effect, "read");
		assert.equal(entry.taints, true);
		assert.equal(entry.tool.replay, "safe");
		assert.match(entry.available!()!, /npm ci/);
	}
	install('console.log(JSON.stringify({ok:true, data:[{argv:process.argv.slice(2),home:process.env.HOME,cwd:process.cwd(),path:process.env.PATH},2,3]}))');
	assert.equal(search.available!(), undefined);
	const query = 'two words "; $(example) --help';
	const result = await call(search, { command: "wikipedia search", query });
	assert.equal(result.error, false, result.text);
	const [first] = JSON.parse(result.text);
	assert.deepEqual(first.argv, ["wikipedia", "search", query, "--limit", "5", "-f", "json"]);
	assert.equal(first.path, undefined);
	assert.notEqual(first.home, os.homedir());
	assert.equal(path.basename(first.cwd), path.basename(first.home));
	assert.equal(fs.existsSync(first.home), false);
	const rows = JSON.parse((await call(feed, { command: "bbc news", limit: 1 })).text);
	assert.equal(rows.length, 1);
	assert.deepEqual(rows[0].argv, ["bbc", "news", "--limit", "1", "-f", "json"]);
	assert.notEqual(rows[0].home, first.home);
});

test("OpenCLI rejects unlisted commands, flags and bad limits before spawning", async (t) => {
	const { search, feed, install, call } = await fixture(t);
	install('console.log(JSON.stringify({ok:true,data:[]}))');
	for (const patch of [
		{ command: "browser eval" }, { command: "plugin install" }, { command: "bbc news" },
		{ query: " --help" }, { query: "a\nb" }, { query: "" }, { query: "a".repeat(301) },
		{ limit: 0 }, { limit: 11 }, { limit: 1.5 }, { limit: "3" }, { format: "csv" },
	]) assert.ok((await call(search, { command: "npm search", query: "example", ...patch })).error);
	assert.ok((await call(feed, { command: "bbc news", query: "unexpected" })).error);
});

test("OpenCLI bounds results, handles cancellation and keeps raw diagnostics out of failures", async (t) => {
	const { feed, install, call } = await fixture(t);
	const args = { command: "hackernews top" };
	for (const output of ["oops", '{"ok":false}', JSON.stringify({ ok: true, data: ["a".repeat(25000)] })]) {
		install(`console.log(${JSON.stringify(output)})`);
		assert.ok((await call(feed, args)).error);
	}
	install('console.error("private details HTTP 429"); process.exitCode=1');
	const result = await call(feed, args);
	assert.ok(result.error);
	assert.match(result.text, /rate limited/);
	assert.doesNotMatch(result.text, /private/);
	assert.match((await call(feed, args, AbortSignal.abort())).text, /cancelled/);
});
