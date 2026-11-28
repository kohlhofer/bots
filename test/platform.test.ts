import assert from "node:assert/strict";
import { test } from "node:test";
import { host, hostUnavailable, NOT_HERE } from "../src/platform.ts";

test("the host maps node's platform names to macOS, Linux and everything else", () => {
	assert.deepEqual(host("darwin", "arm64"), { os: "darwin", arch: "arm64" });
	assert.deepEqual(host("linux", "x64"), { os: "linux", arch: "x64" });
	assert.equal(host("win32", "x64").os, "other");
	assert.equal(host("freebsd", "x64").os, "other");
});

test("macOS contract: a Mac is never told shell or build is unavailable", () => {
	assert.equal(hostUnavailable("shell", { os: "darwin", arch: "arm64" }), undefined);
	assert.equal(hostUnavailable("build", { os: "darwin", arch: "x64" }), undefined);
});

test("Linux and other computers are told the named reason, and a Linux one says there is no container shell either", () => {
	for (const os of ["linux", "other"] as const) {
		assert.equal(hostUnavailable("shell", { os, arch: "x64" }), NOT_HERE[os].shell);
		assert.equal(hostUnavailable("build", { os, arch: "x64" }), NOT_HERE[os].build);
	}
	assert.match(NOT_HERE.linux.shell, /need macOS for now/);
	assert.match(NOT_HERE.linux.shell, /container is not available on Linux either/);
});
