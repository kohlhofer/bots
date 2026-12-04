// Loaded by `npm test` before anything else (node --import): every temp folder a test, a fake or the code under test makes
// with os.tmpdir() lands in one folder for this run, removed when the run ends. A run killed before its end leaves that one
// folder; the next run removes it once the process that made it is gone. The test files run as children of the runner and
// inherit TMPDIR, so they share the runner's folder instead of making their own.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PREFIX = "bots-test-";

if (!process.env.BOTS_TEST_TMP) {
	const base = os.tmpdir();
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === "EPERM";
		}
	};
	for (const name of fs.readdirSync(base)) {
		const pid = Number(/^bots-test-(\d+)-/.exec(name)?.[1]);
		if (pid && pid !== process.pid && !alive(pid)) fs.rmSync(path.join(base, name), { recursive: true, force: true });
	}
	const dir = fs.mkdtempSync(path.join(base, `${PREFIX}${process.pid}-`));
	process.env.TMPDIR = dir;
	process.env.BOTS_TEST_TMP = dir;
	// The system's own temp folder, for a test about it (the shell sandbox's: other programs' scratch is closed).
	process.env.BOTS_TEST_SYSTEM_TMP = base;
	process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
