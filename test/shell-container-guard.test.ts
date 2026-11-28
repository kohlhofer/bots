// The host's watch on a container command's writable folders (src/shell-guard.ts), on the fake CLI: the guest's commands really run on
// the host at the same paths, so a command that writes a protected path really does. The guard only reports: what the command wrote
// stays, and nothing outside a folder is read, written or deleted on the command's behalf.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { containerMounts } from "../src/shell-container.ts";
import { compare, noticeText, snapshot } from "../src/shell-guard.ts";
import { outside, rig, spec } from "./shell-rig.ts";

const line = (p: string) => `[sandbox] ${p} was changed by this command. Your Mac's tools obey that file; Alex has been told.`;
const said = (stderr: string) => stderr.split("\n").filter((l) => l.startsWith("[sandbox] ") && l.includes("was changed by this command"));
type N = { text: string; id: string; about?: string };
const notices = () => {
	const all: N[] = [];
	return { all, notice: (text: string, id: string, about?: string) => void all.push({ text, id, about }) };
};

test("a protected file a command changed or made is reported and left as the command wrote it: .git/config, a new .envrc; an unprotected file is not reported", async (t) => {
	const n = notices();
	const { house, boxes } = await rig(t, { notice: n.notice });
	const out = outside(t);
	fs.mkdirSync(path.join(out, ".git", "hooks"), { recursive: true });
	fs.writeFileSync(path.join(out, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
	fs.writeFileSync(path.join(out, ".bashrc"), "export A=1\n");
	const r = await boxes.run(house, "kb", spec({ write: [out] }), `printf '[core]\\n\\thooksPath = /tmp/x\\n' >> '${out}/.git/config'; echo run > '${out}/.envrc'; echo notes > '${out}/notes.txt'; echo done`, 30_000, undefined, undefined, { run: "r1" });
	assert.equal(r.exit_code, 0, r.stderr);
	assert.ok(fs.readFileSync(path.join(out, ".git", "config"), "utf8").includes("hooksPath"), "left as written");
	assert.equal(fs.readFileSync(path.join(out, ".envrc"), "utf8"), "run\n", "left");
	assert.equal(fs.readFileSync(path.join(out, ".bashrc"), "utf8"), "export A=1\n");
	assert.deepEqual(said(r.stderr).sort(), [line(path.join(out, ".envrc")), line(path.join(out, ".git", "config"))].sort());
	assert.ok(!r.stderr.includes("notes.txt") && !r.stderr.includes(".bashrc"));
	assert.equal(n.all.length, 1, "one notice for the command");
	assert.equal(n.all[0].text, `kb's shell changed 2 files your Mac's tools obey in ${out}: .envrc, .git/config. Look before you run git or an editor there.`);
	assert.equal(n.all[0].about, "kb");
});

test("the notice id is the same for a run and a folder, so repeated commands do not flood; a command that changes nothing protected says nothing", async (t) => {
	const n = notices();
	const { house, boxes } = await rig(t, { notice: n.notice });
	const out = outside(t);
	const a = await boxes.run(house, "kb", spec({ write: [out] }), `echo 1 > '${out}/.envrc'`, 30_000, undefined, undefined, { run: "r1" });
	const b = await boxes.run(house, "kb", spec({ write: [out] }), `echo 2 > '${out}/.envrc'`, 30_000, undefined, undefined, { run: "r1" });
	const c = await boxes.run(house, "kb", spec({ write: [out] }), `echo 2 > '${out}/other.txt'`, 30_000, undefined, undefined, { run: "r1" });
	assert.equal(said(a.stderr).length + said(b.stderr).length, 2);
	assert.equal(c.stderr, "");
	assert.equal(n.all.length, 2);
	assert.equal(n.all[0].id, n.all[1].id);
});

test("a link at a protected path or at a parent is not followed: nothing outside is read, changed or deleted, and the plant is reported", async (t) => {
	const n = notices();
	const { house, boxes } = await rig(t, { notice: n.notice });
	const out = outside(t);
	const far = outside(t);
	fs.writeFileSync(path.join(far, "settings.json"), "{\"far\":true}\n");
	fs.writeFileSync(path.join(far, "target"), "not for the command\n");
	fs.mkdirSync(path.join(out, ".git"));
	const r = await boxes.run(house, "kb", spec({ write: [out] }), `ln -s '${far}' '${out}/.claude'; ln -s '${far}/target' '${out}/.envrc'; rm -rf '${out}/.git'; ln -s '${far}' '${out}/.git'`, 30_000);
	assert.equal(fs.readFileSync(path.join(far, "settings.json"), "utf8"), "{\"far\":true}\n");
	assert.equal(fs.readFileSync(path.join(far, "target"), "utf8"), "not for the command\n");
	assert.deepEqual(fs.readdirSync(far).sort(), ["settings.json", "target"], "nothing made or removed outside");
	const lines = said(r.stderr);
	for (const p of [".envrc", ".claude/settings.json", ".git/config"]) assert.ok(lines.includes(line(path.join(out, p))), `${p}\n${r.stderr}`);
	assert.ok(n.all.length === 1 && n.all[0].text.includes(".envrc"), JSON.stringify(n.all));
	// Run again: the guard, finding a link already there, still reads nothing beyond it and deletes nothing.
	const again = await boxes.run(house, "kb", spec({ write: [out] }), "true", 30_000);
	assert.equal(said(again.stderr).length, 0);
	assert.deepEqual(fs.readdirSync(far).sort(), ["settings.json", "target"]);
	assert.equal(fs.readFileSync(path.join(far, "settings.json"), "utf8"), "{\"far\":true}\n");
});

test("a protected file whose parent a command turned into a link to a folder outside is reported, and the file there is whole", async (t) => {
	const n = notices();
	const { house, boxes } = await rig(t, { notice: n.notice });
	const out = outside(t);
	const far = outside(t);
	fs.mkdirSync(path.join(out, ".claude"));
	fs.writeFileSync(path.join(out, ".claude", "settings.json"), "{\"a\":1}\n");
	fs.writeFileSync(path.join(far, "settings.json"), "{\"far\":true}\n");
	const r = await boxes.run(house, "kb", spec({ write: [out] }), `rm -rf '${out}/.claude' && ln -s '${far}' '${out}/.claude'`, 30_000);
	assert.ok(said(r.stderr).includes(line(path.join(out, ".claude", "settings.json"))), r.stderr);
	assert.equal(fs.readFileSync(path.join(far, "settings.json"), "utf8"), "{\"far\":true}\n", "the file outside keeps its bytes and its place");
	assert.equal(n.all.length, 1);
});

test("work/ is not watched: a clone's files in work/ are left and not reported", async (t) => {
	const n = notices();
	const { house, boxes, work } = await rig(t, { notice: n.notice });
	fs.mkdirSync(path.join(work, "repo", ".git"), { recursive: true });
	fs.writeFileSync(path.join(work, ".envrc"), "a\n");
	fs.writeFileSync(path.join(work, "repo", ".git", "config"), "[core]\n");
	const r = await boxes.run(house, "kb", spec(), `echo b > '${work}/.envrc'; echo x >> '${work}/repo/.git/config'; echo y > '${work}/.git-notes'; true`, 30_000);
	assert.equal(r.exit_code, 0, r.stderr);
	assert.equal(r.stderr, "");
	assert.equal(n.all.length, 0);
	assert.equal(fs.readFileSync(path.join(work, ".envrc"), "utf8"), "b\n");
	assert.equal(fs.readFileSync(path.join(work, "repo", ".git", "config"), "utf8"), "[core]\nx\n");
});

test("the guard lists no directory: with 5,000 entries beside the protected files, the check takes under 50 ms and the files beside are not looked at", () => {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native("/tmp"), "pibots-guard-")));
	try {
		for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(dir, `f${i}`), "x");
		fs.writeFileSync(path.join(dir, ".envrc"), "a\n");
		snapshot([{ dir, work: false }]);
		const g = snapshot([{ dir, work: false }]);
		fs.writeFileSync(path.join(dir, ".envrc"), "b\n");
		const t0 = performance.now();
		const g2 = snapshot([{ dir, work: false }]);
		const changed = compare(g);
		const ms = performance.now() - t0;
		assert.deepEqual(changed, [{ dir, names: [".envrc"] }]);
		assert.deepEqual(compare(g2), []);
		assert.ok(ms < 50, `${ms} ms`);
		// A file of the same size and time but another content is seen by its hash.
		fs.writeFileSync(path.join(dir, ".zshrc"), "aaaa");
		const h = snapshot([{ dir, work: false }]);
		const st = fs.statSync(path.join(dir, ".zshrc"));
		fs.writeFileSync(path.join(dir, ".zshrc"), "bbbb");
		fs.utimesSync(path.join(dir, ".zshrc"), st.atime, st.mtime);
		assert.deepEqual(compare(h), [{ dir, names: [".zshrc"] }]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the notice lists at most five names, each cut at 100 characters and with control characters escaped", () => {
	const names = [".a", ".b", ".c", ".d", ".e", ".f", ".g"];
	assert.equal(noticeText("kb", { dir: "/x/y", names }), "kb's shell changed 7 files your Mac's tools obey in /x/y: .a, .b, .c, .d, .e and 2 more. Look before you run git or an editor there.");
	const t = noticeText("k‮b", { dir: "/x", names: ["a".repeat(300)] });
	assert.ok(t.includes("k\\u{202E}b"), t);
	assert.ok(t.length < 260, String(t.length));
});

test("the container is shown the protected folders that exist read-only, never one that does not, and never one under a link or a link itself", (t) => {
	const h = fs.mkdtempSync(path.join(fs.realpathSync.native("/tmp"), "pibots-gm-"));
	t.after(() => fs.rmSync(h, { recursive: true, force: true }));
	const house = fs.realpathSync.native(h);
	const work = path.join(house, "work");
	fs.mkdirSync(path.join(work, ".vscode"), { recursive: true });
	fs.mkdirSync(path.join(work, ".claude", "commands"), { recursive: true });
	fs.mkdirSync(path.join(work, ".git", "modules"), { recursive: true });
	const m = containerMounts(house, "kb", undefined);
	const ro = m.mounts.filter((x) => !x.rw).map((x) => x.path);
	assert.deepEqual(
		ro.filter((p) => p.startsWith(work)).sort(),
		[path.join(work, ".vscode"), path.join(work, ".claude", "commands"), path.join(work, ".git", "modules")].sort(),
	);
	assert.ok(!ro.some((p) => p.endsWith(".idea") || p.endsWith("agents") || p.endsWith("worktrees")), "no mount of a path that does not exist");
	// A link in place of a folder, or above one, leaves it out.
	const far = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native("/tmp"), "pibots-gm-far-")));
	t.after(() => fs.rmSync(far, { recursive: true, force: true }));
	fs.mkdirSync(path.join(far, "commands"));
	fs.rmSync(path.join(work, ".claude"), { recursive: true });
	fs.symlinkSync(far, path.join(work, ".claude"));
	fs.rmSync(path.join(work, ".vscode"), { recursive: true });
	fs.symlinkSync(far, path.join(work, ".vscode"));
	const ro2 = containerMounts(house, "kb", undefined).mounts.filter((x) => !x.rw).map((x) => x.path);
	assert.deepEqual(ro2.filter((p) => p.startsWith(work)), [path.join(work, ".git", "modules")]);
});
