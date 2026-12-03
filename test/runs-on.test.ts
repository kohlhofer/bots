// `bots.runs_on`: the key, who may change it, the prompt line, and the shell tool's dispatch: a persona that works in a container runs
// every command in one (the fake CLI of test/shell-fake.ts runs the real guest agent on the host), never on the Mac, and with the
// network narrowed once its run has read outside text. A persona with no key is the Mac's, as before.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-durable";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { effectiveRunsOn, parsePersona, RUNS_ON_DEFAULT } from "../src/persona.ts";
import { houseSection } from "../src/prompt.ts";
import { check } from "../src/proposal.ts";
import { runsOnSentences } from "../src/runs-on.ts";
import { containerHosts } from "../src/tools/shell.ts";
import { callTools, makeHouse, persona } from "./helpers.ts";
import { uiSource } from "./ui-source.ts";
import { calls } from "./shell-fake.ts";
import { CONNECT, echoServer, fakeBox, script, spec } from "./shell-rig.ts";

const doc = (bots: string) => `---\ndescription: K\nbots:\n${bots}---\nx\n`;

test("bots.runs_on: container, workspace or mac, absent means the code's default, anything else fails the load", () => {
	assert.equal(RUNS_ON_DEFAULT, "mac");
	assert.equal(parsePersona("kb", doc("  tools: [shell]\n")).runsOn, undefined);
	assert.equal(effectiveRunsOn(parsePersona("kb", doc("  tools: [shell]\n"))), "mac", "absent is the default");
	assert.equal(parsePersona("kb", doc("  runs_on: container\n")).runsOn, "container");
	assert.equal(effectiveRunsOn(parsePersona("kb", doc("  runs_on: container\n"))), "container");
	assert.equal(parsePersona("kb", doc("  runs_on: mac\n")).runsOn, "mac");
	assert.equal(parsePersona("kb", doc("  runs_on: workspace\n")).runsOn, "workspace");
	// It does not need shell: it will cover jobs and builds too.
	assert.equal(parsePersona("kb", doc("  runs_on: container\n  tools: []\n")).runsOn, "container");
	for (const bad of ["docker", "Container", "true", "~", "''", "[container]", "{a: 1}", "1"])
		assert.throws(() => parsePersona("kb", doc(`  runs_on: ${bad}\n`)), /bots\.runs_on must be container, workspace or mac/, bad);
	assert.throws(() => parsePersona("kb", doc("  runs_on:\n")), /bots\.runs_on must be container, workspace or mac/, "an empty value is no value");
});

test("an Admin proposal may move where a bot works, and the card says what the move changes", () => {
	const base = "---\ndescription: K\nbots:\n  tools: [oc]\n  runs_on: mac\n---\nx\n";
	const [ws] = check("kb", base.replace("runs_on: mac", "runs_on: workspace"), "because", base);
	assert.match(ws, /^moves kb's shell into its own workspace: a container that keeps \/ws .* none of its listed folders, and reaches any public https site$/);
	assert.match(check("kb", base.replace("runs_on: mac", "runs_on: container"), "because", base)[0], /^moves kb's shell into a throwaway container/);
	const inWs = base.replace("runs_on: mac", "runs_on: workspace");
	assert.match(check("kb", base, "because", inWs)[0], /^moves kb's shell back onto this Mac, in its sandbox: its shell runs commands as you inside these limits: writes work\/ only/, "the widening move says what the Mac's sandbox gives");
	// Removing `mac`, or writing the default, moves nothing: no line.
	assert.deepEqual(check("kb", base.replace("  runs_on: mac\n", "  session: fresh\n"), "because", base), ["changes bots.session"]);
	assert.deepEqual(check("kb", "---\ndescription: K\nbots:\n  tools: [oc]\n---\ny\n", "because", null), ["creates a new persona, kb", "adds tools: oc"], "a new persona at the default says nothing of where");
	assert.match(check("kb", "---\ndescription: K\nbots:\n  runs_on: workspace\n---\nx\n", "because", null).join("\n"), /moves kb's shell into its own workspace/, "a new one that names a place says it");
	// With connections, the reach is theirs.
	const conns = { connections: connectionsOf({ "sites-git": { type: "api", base_url: "https://github.com/acme", auth: { kind: "basic", username: "x-access-token" }, operations: {}, shell: true } }) } as never;
	const git = "---\ndescription: K\nbots:\n  tools: [shell]\n  shell:\n    connections: [sites-git]\n---\nx\n";
	assert.match(check("kb", git.replace("  tools: [shell]\n", "  tools: [shell]\n  runs_on: workspace\n"), "because", git, conns).join("\n"), /reaches only the sites its connections list/);
	// A secret goes along, and the card says the reach narrows to the listed sites.
	const secret = "---\ndescription: K\nbots:\n  tools: [shell]\n  shell:\n    secrets: [TOKEN]\n---\nx\n";
	assert.match(check("kb", secret.replace("  tools: [shell]\n", "  tools: [shell]\n  runs_on: workspace\n"), "because", secret).join("\n"), /reaches only the sites listed for it, since every command gets its secrets \(TOKEN\)/);
	// A computer that runs no shell has nowhere to move it.
	assert.throws(() => check("kb", base.replace("runs_on: mac", "runs_on: container"), "because", base, { notHere: () => "this computer runs no shell." }), /bots\.runs_on: this computer runs no shell\./);
});

test("the prompt: a container shell is described as one, a Mac shell as it always was", () => {
	const sh = spec({ write: ["/x/out"], read: ["/x/in"], connections: ["kb"] });
	const mac = houseSection(LEGACY_OWNER, ["shell"], 1000, undefined, "fresh", sh);
	assert.equal(houseSection(LEGACY_OWNER, ["shell"], 1000, undefined, "fresh", sh, [], "mac"), mac, "the default is the Mac's, and its line is unchanged");
	assert.ok(mac.includes("shell runs code on the computer bots runs on as Alex, one command at a time, in a sandbox that starts in work/."));
	const box = houseSection(LEGACY_OWNER, ["shell"], 1000, undefined, "fresh", sh, [], "container");
	assert.ok(box.includes("shell runs one command at a time in a throwaway Linux container on the computer bots runs on (Ubuntu, node, python3, git), starting in work/."));
	assert.ok(box.includes("It sees only work/, /x/out (writable), /x/in (read-only) and your own folder"));
	assert.ok(box.includes("It reaches any public https site through a proxy; plain http, ssh, other ports, this Mac and the home network are refused, so use https remotes."));
	assert.ok(box.includes('Git over https works for the remotes of kb as they are written') && box.includes('curl -K "$CONNECTIONS_CURLRC"'));
	assert.ok(box.includes("[container] or [sandbox] line"));
	assert.ok(box.includes("slower than on the Mac"));
	assert.ok(!box.includes("as Alex") && !box.includes("Seatbelt"));
	assert.ok(houseSection(LEGACY_OWNER, ["shell"], 1000, undefined, "fresh", spec(), [], "container").includes(" Git over https has no credential."));
	// The guest's home is a scratch folder and only the real path is mounted: the folders are shown as the Mac spells them.
	const homed = spec({ write: ["~/knowledge-bot"], read: ["~/ref/"], connections: ["kb"] });
	const there = houseSection(LEGACY_OWNER, ["shell"], 1000, undefined, "fresh", homed, [], "container");
	assert.ok(there.includes(`${os.homedir()}/knowledge-bot (writable)`) && there.includes(`${os.homedir()}/ref (read-only)`), there);
	assert.ok(!there.includes("~/knowledge-bot") && !there.includes("~/ref"));
	assert.ok(there.includes("at the same path as on the Mac; `~` is a scratch folder in the container, not Alex's home."));
	assert.ok(there.includes("With its connections it reaches only the sites listed for it."));
	assert.ok(!houseSection(LEGACY_OWNER, ["shell"], 1000, undefined, "fresh", spec(), [], "container").includes("With its connections"));
	// A Mac bot's line is byte for byte what it was, `~` and all.
	const macHomed = houseSection(LEGACY_OWNER, ["shell"], 1000, undefined, "fresh", homed, [], "mac");
	assert.ok(macHomed.includes("It writes only work/, ~/knowledge-bot; in /Users it reads only those, ~/ref/, your own folder and git's config; it reaches no network. Git over https works for the remotes of kb as they are written (the runtime adds the credential, which you never see); for anything else use curl -K \"$CONNECTIONS_CURLRC\" \"$CONNECTIONS_URL/<connection>/<path>\". A refusal adds a [sandbox] line to stderr; then tell alex with bots_ask what path or host the task needs, as you would for anything else you cannot do."), macHomed);
	assert.ok(!macHomed.includes("scratch folder") && !macHomed.includes(os.homedir()));
	assert.ok(!houseSection(LEGACY_OWNER, ["oc"], 1000, undefined, "fresh", undefined, [], "container").includes("container"), "no shell, no line");
});

test("the container's confirm sentence says when a run reaches only the listed sites, and adds the connections' sentence when the bot has them", () => {
	const plain = runsOnSentences(parsePersona("kb", doc("  tools: [shell]\n")));
	assert.ok(plain.container.endsWith("A run that read a web page or untrusted text reaches only the sites listed for it."), plain.container);
	assert.ok(!plain.container.includes("With its connections"));
	const conn = runsOnSentences(parsePersona("kb", doc("  tools: [shell]\n  shell: {connections: [kb]}\n")));
	assert.ok(conn.container.endsWith("untrusted text reaches only the sites listed for it. With its connections it reaches only the sites listed for it."), conn.container);
});

test("the Setup row's confirm heading is focusable by the page and shows no focus ring; no other element's outline is touched", () => {
	const html = uiSource();
	assert.ok(html.includes('<p id="runs-on-q" tabIndex={-1}>'), "the question takes the focus the page moves to it (web/setup/Tools.tsx; drawn: web/setup/Setup.test.tsx)");
	assert.ok(/^#runs-on-q \{ outline: none; \}$/m.test(html));
});

test("containerHosts: a run that has read outside text reaches only the persona's own hosts, none listed meaning none", () => {
	assert.equal(containerHosts(undefined, spec({ hosts: ["a.test"] })), undefined);
	assert.equal(containerHosts({}, spec({ hosts: ["a.test"] })), undefined);
	assert.deepEqual(containerHosts({ tainted: true }, spec({ hosts: ["a.test", "*.b.test"] })), ["a.test", "*.b.test"]);
	assert.deepEqual(containerHosts({ browsed: true }, spec({ hosts: ["a.test"] })), ["a.test"]);
	assert.deepEqual(containerHosts({ tainted: true, browsed: true }, undefined), []);
	assert.deepEqual(containerHosts({ tainted: true }, spec()), []);
});

const SHELL = (extra = "") => `  session: fresh\n  runs_on: container\n  tools: [shell]\n  shell: {${extra}}\n`;
const shellCall = (command: string): [string, JsonObject] => ["shell", { command }];
const out = (r: { text: string }) => JSON.parse(r.text) as { stdout: string; stderr: string; exit_code: number | null; timed_out: boolean };

test("shell dispatches by bots.runs_on: a container persona's command runs in a container, with TZ and the proxy; a Mac persona never touches the CLI", async (t) => {
	const box = await fakeBox(t);
	const house = makeHouse({ boxed: persona("B.", SHELL()), plain: persona("P.", "  session: fresh\n  tools: [shell]\n") });
	const r = await callTools(house, "boxed", [shellCall('echo hi; pwd; echo "tz=$TZ"; echo "$HTTPS_PROXY"')], "alex", { container: box.options });
	const j = out(r[0]);
	assert.equal(j.exit_code, 0, r[0].text);
	const lines = j.stdout.split("\n");
	assert.equal(lines[0], "hi");
	assert.ok(lines[1].endsWith("/work"));
	assert.equal(lines[2], `tz=${process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone}`);
	assert.equal(lines[3], `http://127.0.0.1:${box.port}`);
	assert.equal(calls(box.dir).filter((a) => a[0] === "run").length, 1);
	const argv = calls(box.dir).find((a) => a[0] === "run")!;
	assert.ok(argv.includes("bots.persona=boxed"));
	// A persona with no key takes the Mac's path (srt; skipped where there is none), and the CLI hears nothing of it.
	if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") && !process.env.BOTS_BUILD) {
		const m = await callTools(house, "plain", [shellCall("echo on-the-mac")], "alex", { container: box.options });
		assert.equal(out(m[0]).stdout, "on-the-mac");
		assert.equal(calls(box.dir).filter((a) => a[0] === "run").length, 1, "no second container");
	}
});

test("shell dispatches a workspace persona's commands to its workspace: one VM for the run's commands, /ws kept between them, gone at the close", async (t) => {
	const box = await fakeBox(t);
	const root = path.join(box.dir, "ws");
	fs.mkdirSync(root);
	// The guest's slots listen on base + slot: the box's two free ports are the bases, and a command in slot 0 uses only those.
	fs.writeFileSync(path.join(box.dir, "guest.json"), JSON.stringify({ tmp: box.gtmp, proxy: box.port, conn: box.conn }));
	const house = makeHouse({ dev: persona("D.", "  session: fresh\n  runs_on: workspace\n  tools: [shell]\n") });
	const r = await callTools(house, "dev", [shellCall("pwd; echo kept > f"), shellCall("cat f; echo $HOME")], "alex", { container: box.options, workspace: { guestRoot: root, proxyBase: box.port, connBase: box.conn } });
	assert.equal(out(r[0]).stdout, root, r[0].text);
	assert.deepEqual(out(r[1]).stdout.split("\n"), ["kept", `${root}/home`]);
	const vms = calls(box.dir).filter((a) => a[0] === "run" && a.some((x) => x.endsWith(":/run/s.sock")));
	assert.equal(vms.length, 1, "one VM for both commands");
	assert.ok(vms[0].includes("bots.workspace=1") && vms[0].includes("bots.persona=dev"));
	assert.ok(calls(box.dir).some((a) => a[0] === "delete" && a.some((x) => x.startsWith("bots-ws-"))), "the runtime's close removed the VM");
});

test("a container persona whose container is not ready is not run, and never on the Mac instead", async (t) => {
	const box = await fakeBox(t);
	const house = makeHouse({ boxed: persona("B.", SHELL()) });
	const marker = path.join(house.root, "work", "marker");
	fs.writeFileSync(path.join(box.dir, "down"), "");
	// One that bots cannot start either (bots tries at its start: test/container-start.test.ts).
	fs.writeFileSync(path.join(box.dir, "nostart"), "");
	const down = out((await callTools(house, "boxed", [shellCall(`echo ran > ${JSON.stringify(marker)}`)], "alex", { container: box.options }))[0]);
	assert.equal(down.exit_code, null);
	assert.equal(down.stdout, "");
	assert.match(down.stderr, /^Not run: the container is not ready on this Mac; do not retry\. Tell alex with bots_ask; what Alex has to do: In Terminal run `container system start`\.$/);
	assert.ok(!fs.existsSync(marker), "the command did not run on the Mac either");
	fs.rmSync(path.join(box.dir, "down"));
	assert.equal(calls(box.dir).filter((a) => a[0] === "run").length, 0, "no container was started");
	// No ShellBoxes at all (tools built by hand): the same, with a sentence that says so.
	const none = out((await callTools(house, "boxed", [shellCall(`echo ran > ${JSON.stringify(marker)}`)], "alex", { container: { cli: [] } }))[0]);
	assert.match(none.stderr, /^Not run: the container is not ready on this Mac/);
	assert.ok(!fs.existsSync(marker));
});

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));

test("once a run has read through a connection its container reaches only the persona's own hosts; a run that has not reaches any public site", async (t) => {
	const echo = await echoServer(t);
	const api = http.createServer((_q, res) => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
	servers.push(api);
	await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
	const origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
	const def = { type: "api", base_url: `${origin}/api`, auth: { kind: "bearer" }, operations: { get_issue: { method: "GET", path: "/issues/{number}", read: true } } };
	const box = await fakeBox(t);
	const connect = script(box.dir, "connect.cjs", CONNECT);
	const READ: [string, JsonObject] = ["connection_call", { connection: "github", operation: "get_issue", args: { number: 7 } }];
	const options = { ...box.options, egress: { port: echo, allow: ["127.0.0.1"], resolve: (_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } };
	const house = makeHouse({
		dev: persona("D.", `  session: fresh\n  runs_on: container\n  tools: [shell]\n  connections: {github: [get_issue]}\n  shell: {hosts: [listed.test]}\n`),
	});
	const extra = { container: options as never, connections: { config: connectionsOf({ github: def }), secrets: memoryStore({ "github.secret": "ghp_x0123456789abcdef" }) } };
	const open = out((await callTools(house, "dev", [shellCall(`${connect} ${box.port} other.test:${echo} 10`)], "alex", extra))[0]);
	assert.equal(open.stdout, "HTTP/1.1 200 Connection Established\nechoed 10", open.stderr);
	const r = await callTools(house, "dev", [READ, shellCall(`${connect} ${box.port} other.test:${echo} 10; ${connect} ${box.port} listed.test:${echo} 10`)], "alex", extra);
	assert.equal(r[0].isError, false, r[0].text);
	const tainted = out(r[1]);
	assert.deepEqual(tainted.stdout.split("\n").filter((l) => l.startsWith("HTTP/1.1") || l.startsWith("echoed")), ["HTTP/1.1 403 Forbidden", "HTTP/1.1 200 Connection Established", "echoed 10"]);
	assert.match(tainted.stderr, new RegExp(`\\[container\\] refused: other\\.test:${echo} \\(not one of the hosts listed for this persona, 1 request\\)`));
});

test("a container or workspace persona's secrets are in its command's environment, masked in what comes back, a missing one said, and its reach narrowed to its listed hosts", async (t) => {
	const box = await fakeBox(t);
	const secrets = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sec-"));
	fs.writeFileSync(path.join(secrets, "KB_TOKEN"), "tok-1234567890", { mode: 0o600 });
	process.env.BOTS_TEST_SECRETS_DIR = secrets;
	t.after(() => (delete process.env.BOTS_TEST_SECRETS_DIR, fs.rmSync(secrets, { recursive: true, force: true })));
	const house = makeHouse({ secret: persona("S.", SHELL("secrets: [KB_TOKEN, GONE]")) });
	const r = out((await callTools(house, "secret", [shellCall('echo "$KB_TOKEN"; printf %s "$KB_TOKEN" | wc -c; curl -s -o /dev/null https://example.com || true')], "alex", { container: box.options }))[0]);
	assert.equal(r.exit_code, 0, JSON.stringify(r));
	assert.deepEqual(r.stdout.split("\n").map((l: string) => l.trim()), ["[secret KB_TOKEN]", "14"]);
	assert.match(r.stderr, /\[sandbox\] The secret GONE is not set: /);
	assert.match(r.stderr, /refused: example\.com:443 \(not one of the hosts listed for this persona/);
	assert.ok(!JSON.stringify(calls(box.dir)).includes("tok-1234567890"), "never in the container tool's argv");
});
