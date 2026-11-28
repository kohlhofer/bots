// The process-level handlers `up` installs: an unhandled rejection or an uncaught exception is logged with its stack and ends the process with 1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import { test } from "node:test";
import { onCrash } from "../src/up.ts";

test("onCrash: a rejection and an exception each log ERROR unhandled with the stack and exit 1", () => {
	const proc = new EventEmitter();
	const lines: string[] = [];
	const codes: number[] = [];
	onCrash(proc as never, (l) => lines.push(l), (c) => codes.push(c));
	proc.emit("unhandledRejection", new Error("lost promise"));
	proc.emit("uncaughtException", new TypeError("bad call"));
	proc.emit("unhandledRejection", "a bare string");
	assert.deepEqual(codes, [1, 1, 1]);
	assert.match(lines[0], /^ERROR unhandled rejection: Error: lost promise\n\s+at /);
	assert.match(lines[1], /^ERROR unhandled exception: TypeError: bad call\n\s+at /);
	assert.equal(lines[2], "ERROR unhandled rejection: a bare string");
});

test("onCrash: in a real process an unhandled rejection ends it with status 1, after the line", () => {
	const up = path.join(import.meta.dirname, "..", "src", "up.ts");
	const script = `import { onCrash } from ${JSON.stringify(up)}; onCrash(); Promise.reject(new Error("nobody waits")); setTimeout(() => console.log("still running"), 2000);`;
	let status = 0;
	let out = "";
	try {
		execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch (err) {
		status = (err as { status: number }).status;
		out = (err as { stdout: string }).stdout;
	}
	assert.equal(status, 1);
	assert.match(out, /ERROR unhandled rejection: Error: nobody waits/);
	assert.doesNotMatch(out, /still running/);
});
