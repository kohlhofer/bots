// The container system after a reboot (docs/shell.md, In a container): bots starts it when it is only stopped and a persona needs it,
// at its own start and from the Setup page's Start button; it never installs a kernel and never starts it for a house that does not need it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ShellBoxes } from "../src/shell-container.ts";
import { makeHouse, openRuntime, persona } from "./helpers.ts";
import { calls } from "./shell-fake.ts";
import { fakeBox } from "./shell-rig.ts";

const starts = (dir: string) => calls(dir).filter((a) => a[0] === "system" && a[1] === "start");

test("a stopped system is said to be startable, started without a kernel install, and probed again; one that will not start says so", async (t) => {
	const { dir, options } = await fakeBox(t);
	const lines: string[] = [];
	const root = makeHouse({}).root;
	const boxes = new ShellBoxes({ root, ...options, log: (l) => lines.push(l) });
	t.after(() => boxes.closeAll());
	fs.writeFileSync(path.join(dir, "down"), "");
	const before = await boxes.probe(true);
	assert.deepEqual(before.state === "not_ready" && [before.startable, before.why], [true, "In Terminal run `container system start`."]);
	assert.equal((await boxes.startSystem()).state, "ready");
	assert.deepEqual(starts(dir), [["system", "start", "--disable-kernel-install", "--timeout", "30"]]);
	assert.ok(lines.includes("EVENT container system started by bots"));
	// Running already: nothing is started.
	await boxes.startSystem();
	assert.equal(starts(dir).length, 1);
	fs.writeFileSync(path.join(dir, "down"), "");
	fs.writeFileSync(path.join(dir, "nostart"), "");
	const still = await boxes.startSystem();
	assert.equal(still.state, "not_ready");
	assert.ok(lines.some((l) => l.startsWith("WARN container system did not start")));
	// No tool at all: not startable, nothing run.
	const none = new ShellBoxes({ root, ...options, cli: [] });
	const n = await none.startSystem();
	assert.deepEqual(n.state === "not_ready" && n.startable, undefined);
});

test("bots starts a stopped system at its own start when a persona works in a workspace, and the Start route does it on request; a house with no such persona is left alone", async (t) => {
	const box = await fakeBox(t);
	fs.writeFileSync(path.join(box.dir, "down"), "");
	const plain = await openRuntime(makeHouse({ kb: persona("K.", "  tools: [shell]\n") }), [], { container: box.options });
	assert.equal(starts(box.dir).length, 0, "no persona needs it");
	await plain.rt.close();
	const ws = await openRuntime(makeHouse({ kb: persona("K.", "  tools: [shell]\n  runs_on: workspace\n") }), [], { container: box.options });
	assert.equal(starts(box.dir).length, 1, "started at the start");
	assert.equal(ws.rt.boxes.availability().state, "ready");
	fs.writeFileSync(path.join(box.dir, "down"), "");
	assert.equal((await ws.rt.startContainers()).state, "ready");
	assert.equal(starts(box.dir).length, 2);
});
