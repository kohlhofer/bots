import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEDUPE_MS, identifyLog, LAUNCHD_LOG, ProcessLog } from "../src/log.ts";

const clock = (start = Date.parse("2026-11-24T10:00:00Z")) => {
	let t = start;
	return { now: () => t, step: (ms: number) => (t += ms) };
};

test("an identical ERROR or WARN line is written once per window, then as one count; other lines always", () => {
	const out: string[] = [];
	const c = clock();
	const log = new ProcessLog({ write: (t) => out.push(t), now: c.now });
	for (let i = 0; i < 500; i++) {
		log.line("ERROR model 502");
		log.line("EVENT tick");
		c.step(1000);
	}
	assert.equal(out.filter((l) => l.includes("ERROR model 502")).length, 1, "500 seconds is inside one window");
	assert.equal(out.filter((l) => l.includes("EVENT tick")).length, 500);
	c.step(DEDUPE_MS);
	log.line("ERROR model 502");
	const lines = out.filter((l) => l.includes("ERROR model 502"));
	assert.equal(lines.length, 3);
	assert.match(lines[1], /ERROR model 502 \(repeated 499 more times in \d+ min\)\n$/);
	assert.match(lines[2], /Z ERROR model 502\n$/, "the next window starts with the line itself");
	log.line("WARN other");
	log.line("WARN other");
	assert.equal(out.filter((l) => l.includes("WARN other")).length, 1, "a different line is its own key");
});

test("the sweep writes a count once its window ends, so a failure that stops still says how often it came", () => {
	const out: string[] = [];
	const c = clock();
	const log = new ProcessLog({ write: (t) => out.push(t), now: c.now });
	log.line("WARN disk");
	log.line("WARN disk");
	log.line("WARN once");
	log.sweep();
	assert.equal(out.length, 2, "inside the window nothing is written");
	c.step(DEDUPE_MS);
	log.sweep();
	assert.equal(out.length, 3);
	assert.match(out[2], /WARN disk \(repeated 1 more time in 10 min\)/);
	log.line("WARN disk");
	assert.equal(out.length, 4, "after a sweep the line is new again");
	log.line("WARN disk");
	log.sweep(true);
	assert.match(out[4], /repeated 1 more time/, "the stop writes what is pending");
});

test("a log file past its size is copied to .1 and cut in place, through the same descriptor", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-log-"));
	const file = path.join(dir, "bots.log");
	fs.writeFileSync(file, "x".repeat(900) + "\n");
	const fd = fs.openSync(file, "a");
	try {
		const log = new ProcessLog({ write: (t) => fs.writeSync(fd, t), file: { fd, path: file }, maxBytes: 1000 });
		log.line("EVENT first");
		assert.equal(fs.existsSync(`${file}.1`), false, "under the size nothing moves");
		log.line("EVENT second ".padEnd(200, "y"));
		const old = fs.readFileSync(`${file}.1`, "utf8");
		assert.match(old, /EVENT first/);
		assert.match(old, /EVENT second/);
		const now = fs.readFileSync(file, "utf8");
		assert.match(now, /^\S+ EVENT log rotated: the lines before this are in bots\.log\.1\n$/);
		log.line("EVENT third");
		assert.match(fs.readFileSync(file, "utf8"), /EVENT third\n$/);
		assert.ok(fs.statSync(file).size < 200);
	} finally {
		fs.closeSync(fd);
	}
});

test("a descriptor that does not append stops rotation after one cut, with a WARN, instead of leaving a hole each time", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-log-"));
	const file = path.join(dir, "bots.log");
	fs.writeFileSync(file, "");
	const fd = fs.openSync(file, "w");
	let pos = 0;
	try {
		const log = new ProcessLog({ write: (t) => (pos += fs.writeSync(fd, t, pos)), file: { fd, path: file }, maxBytes: 500 });
		for (let i = 0; i < 20; i++) log.line(`EVENT line ${i}`.padEnd(60, "z"));
		const text = fs.readFileSync(file, "utf8");
		assert.match(text, /WARN log not rotated again until a restart/);
		assert.equal(text.match(/EVENT log rotated/g)?.length, 1);
	} finally {
		fs.closeSync(fd);
	}
});

test("only a regular file this process can name is a log to rotate: the launchd path by inode, never anything else", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-home-"));
	const file = path.join(home, LAUNCHD_LOG);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "");
	const fd = fs.openSync(file, "a");
	const other = fs.openSync(path.join(home, "elsewhere.log"), "a");
	try {
		assert.deepEqual(identifyLog(fd, { HOME: home }, "darwin"), { fd, path: file });
		assert.equal(identifyLog(other, { HOME: home }, "darwin"), undefined, "a file it cannot name is left alone");
		assert.equal(identifyLog(-1, { HOME: home }, "darwin"), undefined);
		if (process.platform === "linux") assert.equal(identifyLog(other, { HOME: home }, "linux")?.path, fs.realpathSync(path.join(home, "elsewhere.log")));
	} finally {
		fs.closeSync(fd);
		fs.closeSync(other);
	}
	// Not a regular file: what a pipe, a socket or a terminal is to fstat. A directory stands in, with no child process.
	const dirFd = fs.openSync(home, "r");
	try {
		assert.equal(identifyLog(dirFd, { HOME: home }, "darwin"), undefined);
	} finally {
		fs.closeSync(dirFd);
	}
});
