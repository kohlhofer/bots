// Admin asks for a git connection a shell can use: bots_git_propose makes a card holding only the request; the definition is the code's,
// from the GitHub address; the card is approved only once that connection exists as the card defines it and its token is set.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConnection, readConnections, shellAllows, type ApiConnection } from "../src/connections.ts";
import { gitCardHash, gitDefinition, matchesCard, parseGitUrl, readPendingGit } from "../src/git-card.ts";
import { memoryStore } from "../src/keychain.ts";
import { callTools, makeHouse, openRuntime, persona } from "./helpers.ts";

const REQ = { name: "sites-git", url: "https://github.com/acme", description: "The site repos", why: "The owner asked Webmaster to work on the sites in a workspace." };

function connectionsFile(initial: Record<string, unknown> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-gitcard-"));
	const file = path.join(dir, "connections.json");
	fs.writeFileSync(file, JSON.stringify({ connections: initial }), { mode: 0o600 });
	return file;
}

test("a GitHub address is one account or one repository; anything else is refused with the reason", () => {
	assert.deepEqual(parseGitUrl("https://github.com/acme"), { url: "https://github.com/acme", account: "acme" });
	assert.deepEqual(parseGitUrl("https://github.com/acme/site.git/"), { url: "https://github.com/acme/site", account: "acme", repo: "site" });
	assert.deepEqual(parseGitUrl("https://github.com/acme/acme.github.com"), { url: "https://github.com/acme/acme.github.com", account: "acme", repo: "acme.github.com" });
	for (const [bad, why] of [
		["http://github.com/acme", /https/],
		["https://gitlab.com/acme", /on github\.com/],
		["https://github.com:444/acme", /on github\.com/],
		["https://x:y@github.com/acme", /no user name/],
		["https://github.com/acme?a=1", /no user name, password, query/],
		["https://github.com/", /<account>/],
		["https://github.com/a/b/c", /<account>/],
		["https://github.com/acme/..", /<account>/],
		["https://github.com/ac%2Fme", /<account>/],
	] as const)
		assert.match(parseGitUrl(bad) as string, why, bad);
});

test("the definition an account card writes lets a shell reach git's three paths of any repository under it, and nothing else", () => {
	const c = parseConnection("sites-git", gitDefinition({ url: "https://github.com/acme", description: "d" })) as ApiConnection;
	for (const [m, p] of [["GET", "/site/info/refs"], ["POST", "/site/git-upload-pack"], ["POST", "/site.git/git-receive-pack"]]) assert.ok(shellAllows(c, m, p), `${m} ${p}`);
	for (const [m, p] of [["GET", "/info/refs"], ["GET", "/site/settings"], ["POST", "/a/b/git-receive-pack"], ["DELETE", "/site/info/refs"]]) assert.ok(!shellAllows(c, m, p), `${m} ${p}`);
	assert.ok(matchesCard(c, { url: "https://github.com/acme" }));
	const one = parseConnection("site-git", gitDefinition({ url: "https://github.com/acme/site", description: "d" })) as ApiConnection;
	assert.equal(one.shell, true, "a repository card is the `shell: true` of one repository");
	assert.ok(shellAllows(one, "POST", "/git-receive-pack") && !shellAllows(one, "GET", "/other/info/refs"));
	assert.ok(!matchesCard(one, { url: "https://github.com/acme" }), "a connection to one repository is not the account's");
	assert.ok(!matchesCard(parseConnection("x", { type: "api", base_url: "https://github.com/acme", auth: { kind: "bearer" }, operations: { ping: { method: "GET", path: "/info/refs", read: true } }, shell: true }), { url: "https://github.com/acme" }));
});

test("bots_git_propose makes one card with the request and nothing else, and refuses what cannot be one", async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") });
	const file = connectionsFile({ "knowledge-git": { type: "api", base_url: "https://github.com/acme/kb", auth: { kind: "basic", username: "x-access-token" }, operations: { ping: { method: "GET", path: "/info/refs", read: true } }, shell: true } });
	const results = await callTools(
		house,
		"admin",
		[
			["bots_git_propose", REQ],
			["bots_git_propose", { ...REQ, name: "knowledge-git" }],
			["bots_git_propose", { ...REQ, name: "other", url: "https://gitlab.com/acme" }],
			["bots_git_propose", { ...REQ, name: "third", why: " " }],
			["bots_git_propose", REQ],
		],
		house.owner.id,
		{ connections: { config: readConnections(file), secrets: memoryStore(), file } },
	);
	assert.match(results[0].text, /^Proposed as card git_[0-9A-Z]{26}\. Nothing has changed/);
	assert.match(results[0].text, /Never ask .* for a token in a message/);
	assert.match(results[1].text, /^Not proposed: there is already a connection or MCP server called knowledge-git\.$/);
	assert.match(results[2].text, /^Not proposed: the address is on github\.com/);
	assert.match(results[3].text, /^Not proposed: why is one line/);
	assert.match(results[4].text, /^Not proposed: a card for sites-git is already waiting\.$/);
	const [c] = readPendingGit(house);
	assert.deepEqual({ name: c.name, url: c.url, description: c.description, why: c.why, persona: c.persona }, { ...REQ, persona: "admin" });
	assert.equal(c.hash, gitCardHash(c));
	assert.ok(!/token"|secret|shell/.test(JSON.stringify(c)), "the card holds the request only");
});

test("the card is listed, approved only once the connection exists as the card defines it and its token is set, and the answer tells Admin", async () => {
	const house = makeHouse({ admin: persona("Admin."), dev: persona("D.") });
	const file = connectionsFile();
	const secrets = memoryStore();
	await callTools(house, "admin", [["bots_git_propose", REQ]], house.owner.id, { connections: { config: readConnections(file), secrets, file } });
	const { rt } = await openRuntime(house, [], { connections: { config: readConnections(file), secrets, file } });
	try {
		const card = ((await rt.approvals()) as { kind: string; id: string; hash: string; reach: string }[]).find((a) => a.kind === "git")!;
		assert.equal(card.reach, "git fetch and push for every repository of acme that the token you type reaches");
		assert.equal(rt.approvalCount(), 1);
		const err = async () => String(((await rt.answerApproval(card.id, { decision: "once", hash: card.hash })).body as { error: string }).error);
		assert.match(await err(), /sites-git has not been added yet/);
		rt.applyConnection("sites-git", parseConnection("sites-git", { type: "api", base_url: "https://github.com/other", auth: { kind: "basic", username: "x-access-token" }, operations: { ping: { method: "GET", path: "/info/refs", read: true } }, shell: true }), "h1");
		assert.match(await err(), /not the one the card asked for/);
		rt.applyConnection("sites-git", undefined, "h2");
		rt.applyConnection("sites-git", parseConnection("sites-git", gitDefinition({ url: REQ.url, description: REQ.description })), "h3");
		assert.match(await err(), /sites-git has no token yet/);
		await secrets.set("sites-git", "secret", "github_pat_x");
		assert.equal((await rt.answerApproval(card.id, { decision: "once", hash: "x" })).status, 409, "a hash that is not the card's");
		assert.deepEqual(await rt.answerApproval(card.id, { decision: "once", hash: card.hash }), { status: 200, body: { ok: true } });
		assert.equal(rt.approvalCount(), 0);
		const inbox = path.join(house.root, "personas", "admin", "inbox");
		const told = (fs.readdirSync(inbox, { recursive: true }) as string[]).filter((n) => n.endsWith(".md")).map((n) => fs.readFileSync(path.join(inbox, n), "utf8")).join("\n");
		assert.match(told, /added the git connection sites-git .* names sites-git under bots\.shell\.connections: propose that next\. Its clone URLs must start with https:\/\/github\.com\/acme\//);
	} finally {
		await rt.close();
	}
});
