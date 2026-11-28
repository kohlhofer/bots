// The package file is what a stranger's tooling reads: a license, an exact pin on every dependency, and links that agree.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.join(import.meta.dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

test("every dependency is an exact version, so a clone builds what was tested", () => {
	for (const group of ["dependencies", "devDependencies"]) {
		for (const [name, version] of Object.entries<string>(pkg[group] ?? {})) assert.match(version, /^\d+\.\d+\.\d+$/, `${group}.${name} is ${version}`);
	}
});

test("repository, bugs and homepage name one GitHub project, and the package stays private so it is never published by accident", () => {
	const base = /^https:\/\/github\.com\/([\w.-]+\/[\w-]+)(?:\.git|\/issues|#readme)?$/;
	const found = [pkg.repository.url.replace(/^git\+/, ""), pkg.bugs.url, pkg.homepage].map((u: string) => {
		const m = base.exec(u);
		assert.ok(m, `${u} is not a github.com/<owner>/<repo> link`);
		return m[1];
	});
	assert.equal(new Set(found).size, 1, `the three links name ${found.join(", ")}`);
	assert.equal(pkg.private, true);
	assert.equal(pkg.license, "MIT");
});

test("the license file is MIT and names a holder", () => {
	const text = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8");
	assert.match(text, /^MIT License\n/);
	assert.match(text, /^Copyright \(c\) 2026 \S.*$/m);
});
