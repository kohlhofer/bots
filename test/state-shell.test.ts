// Leftovers of a killed runtime: the container shell's socket folders (bs-*) and the Mac sandbox's srt settings files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { reapStale } from "../src/sandbox.ts";
import { ShellBoxes, STALE_SOCKET_DIR_MS } from "../src/shell-container.ts";
import { makeHouse } from "./helpers.ts";

const age = (p: string, ms: number) => {
	const t = new Date(Date.now() - ms);
	fs.utimesSync(p, t, t);
};

test("reap removes socket folders a killed runtime left; a fresh one, other names and a link are left alone", async (t) => {
	const house = makeHouse({});
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-st-"));
	t.after(() => {
		fs.rmSync(house.root, { recursive: true, force: true });
		fs.rmSync(tmp, { recursive: true, force: true });
	});
	const mk = (name: string, ms: number) => {
		const d = path.join(tmp, name);
		fs.mkdirSync(d);
		fs.writeFileSync(path.join(d, "s.sock"), "");
		age(d, ms);
		return d;
	};
	const stale = mk("bs-stale1", STALE_SOCKET_DIR_MS + 60_000);
	const fresh = mk("bs-fresh1", 60_000);
	const edge = mk("bs-edge", STALE_SOCKET_DIR_MS - 60_000);
	const other = mk("xs-old", STALE_SOCKET_DIR_MS + 60_000);
	const target = mk("target", STALE_SOCKET_DIR_MS + 60_000);
	const link = path.join(tmp, "bs-link");
	fs.symlinkSync(target, link);
	const file = path.join(tmp, "bs-file");
	fs.writeFileSync(file, "");
	age(file, STALE_SOCKET_DIR_MS + 60_000);
	const boxes = new ShellBoxes({ root: house.root, tmp, cli: [] });
	await boxes.reap();
	assert.ok(!fs.existsSync(stale), "the stale folder is removed");
	for (const p of [fresh, edge, other, target, link, file]) assert.ok(fs.existsSync(p), `${path.basename(p)} stays`);
	assert.equal(boxes.sweepSockets(), 0);
	assert.equal(new ShellBoxes({ root: house.root, tmp: path.join(tmp, "missing"), cli: [] }).sweepSockets(), 0, "a missing temp folder is no error");
});

test("reapStale removes settings files with no marker once they are old; a fresh pair, and files that have a marker, are handled by their own rule", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-st-srt-"));
	try {
		const old = 2 * 60 * 60_000;
		const put = (name: string, ms: number, text = "{}") => {
			const p = path.join(dir, name);
			fs.writeFileSync(p, text);
			age(p, ms);
		};
		put("srt-aaaa1111aaaa1111.json", old);
		put("srt-aaaa1111aaaa1111.exec.json", old);
		put("srt-bbbb2222bbbb2222.json", 1000);
		put("srt-bbbb2222bbbb2222.exec.json", 1000);
		put("other.json", old);
		// An old pair whose marker holds a pid that is not ours: the marker rule removes all three.
		put("srt-cccc3333cccc3333.json", old);
		put("srt-cccc3333cccc3333.pgid", old, "999999");
		assert.deepEqual(reapStale(dir), []);
		assert.deepEqual(fs.readdirSync(dir).sort(), ["other.json", "srt-bbbb2222bbbb2222.exec.json", "srt-bbbb2222bbbb2222.json"]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("reapStale: a marker that cannot be read does not stop the others", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-st-srt-"));
	try {
		// A directory named like a marker makes readFileSync throw.
		fs.mkdirSync(path.join(dir, "srt-dddd4444dddd4444.pgid"));
		fs.writeFileSync(path.join(dir, "srt-eeee5555eeee5555.pgid"), "999999");
		fs.writeFileSync(path.join(dir, "srt-eeee5555eeee5555.json"), "{}");
		assert.deepEqual(reapStale(dir), []);
		assert.ok(!fs.existsSync(path.join(dir, "srt-eeee5555eeee5555.pgid")), "the readable marker's files are removed");
		assert.ok(!fs.existsSync(path.join(dir, "srt-eeee5555eeee5555.json")));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
