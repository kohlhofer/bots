// The local-tools plugin (plugins/local-tools): check, oc, kb_search and vox, and what the six tools declare. Real read-only binaries for the
// checks; stubs (env overrides) for oc, kb-search and vox, so the tests never reach the web or the speaker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Host } from "../src/platform.ts";
import { checkTool, command, description, type LinuxHost } from "../plugins/local-tools/checks.ts";
import { readArticle } from "../plugins/local-tools/kb.ts";
import { linksOf, tokenize } from "../plugins/local-tools/oc.ts";
import { installPlugins, loadPlugins, pluginEnv } from "../src/plugin.ts";
import { reservedNames } from "../src/tools/index.ts";
import { callTools, MAC_ONLY, makeHouse, persona } from "./helpers.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-ext-"));
const stub = (name: string, body: string) => {
	const p = path.join(scratch, name);
	fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return p;
};

test("check: fixed programs, validated arguments", () => {
	assert.deepEqual(command("disk", undefined), { file: "/bin/df", args: ["-h", "/"], lines: undefined });
	assert.deepEqual(command("processes", "oMLX"), { file: "/usr/bin/pgrep", args: ["-l", "--", "oMLX"] }, "process names, not every process's arguments");
	assert.deepEqual(command("power", "batt"), { file: "/usr/bin/pmset", args: ["-g", "batt"] });
	assert.deepEqual(command("launchd", "com.apple.x"), { file: "/bin/launchctl", args: ["list", "com.apple.x"], lines: 200 });
	assert.match(checkTool({} as never).description, /matches process names, not command lines/);
	const ts = command("tailscale", undefined);
	assert.ok("file" in ts && ts.args[0] === "status" && ts.lines === 15);
	if (fs.existsSync("/usr/local/bin/tailscale")) assert.equal((ts as { file: string }).file, "/usr/local/bin/tailscale", "the CLI wrapper, not the GUI binary");
	for (const [what, arg] of [
		["disk", "/etc"],
		["processes", undefined],
		["processes", "-f; rm"],
		["processes", "a b"],
		["power", "-x"],
		["launchd", "a/b"],
		["uptime", "x"],
	] as const)
		assert.ok("error" in command(what, arg), `${what} ${arg}`);
});

/** A Linux computer that has what `have` lists, a fixed clock and the files in `files`. */
const linuxBox = (have: string[], files: Record<string, string> = {}): LinuxHost => ({ exists: (p) => have.includes(p), read: (p) => files[p] ?? "", uptime: () => 3 * 86400 + 4 * 3600 + 5 * 60 + 9, loadavg: () => [0.1, 0.25, 0.3] });

test("check processes on Linux reads /proc: a program is found by the name it runs, a long name works, a miss says so", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
	const proc = (pid: string, exe: string | undefined, cmdline: string) => {
		fs.mkdirSync(path.join(root, pid));
		if (exe) fs.symlinkSync(exe, path.join(root, pid, "exe"));
		fs.writeFileSync(path.join(root, pid, "cmdline"), cmdline);
	};
	const long = "a-program-with-a-long-name-over-fifteen";
	proc("41", "/usr/local/bin/node", "node\0src/cli.ts\0up\0"); // comm would say MainThread
	proc("7", "/usr/bin/oMLX (deleted)", "/usr/bin/oMLX\0");
	proc("300", undefined, "/opt/x/" + long + "\0--flag\0"); // exe closed to us: argv0 decides
	proc("301", "/usr/bin/nodemon", "nodemon\0");
	fs.mkdirSync(path.join(root, "self")); // not a pid
	const box = { ...linuxBox([]), procRoot: root };
	const run = (name: string) => (command("processes", name, "linux", box) as { text(): Promise<string> }).text();
	assert.equal(await run("node"), "41 node");
	assert.equal(await run("oMLX"), "7 oMLX");
	assert.equal(await run(long), `300 ${long}`);
	assert.equal(await run("nod"), "no process matches nod");
	// A process whose exe says the name never has its cmdline read: that file is a fifo here, and reading it would hang.
	const alone = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
	fs.mkdirSync(path.join(alone, "9"));
	fs.symlinkSync("/usr/bin/trapped", path.join(alone, "9", "exe"));
	execFileSync("mkfifo", [path.join(alone, "9", "cmdline")]);
	assert.equal(await (command("processes", "trapped", "linux", { ...linuxBox([]), procRoot: alone }) as { text(): Promise<string> }).text(), "9 trapped");
	assert.ok("error" in command("processes", "a b", "linux", box));
});

test("check os on Linux falls back to /usr/lib/os-release, and says so when neither can be read", () => {
	const files: Record<string, string> = { "/usr/lib/os-release": "ID=nixos\n" };
	const box: LinuxHost = { ...linuxBox([]), read: (p) => { if (p in files) return files[p]; throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } };
	assert.equal((command("os", undefined, "linux", box) as { text(): string }).text(), "ID=nixos");
	delete files["/usr/lib/os-release"];
	assert.throws(() => (command("os", undefined, "linux", box) as { text(): string }).text(), /neither \/etc\/os-release nor \/usr\/lib\/os-release/);
});

test("check on Linux: programs by their first existing place, the rest read in this process, macOS-only checks named, arguments validated as before", () => {
	const box = linuxBox(["/usr/bin/df", "/usr/sbin/pgrep", "/usr/local/bin/tailscale"], {
		"/etc/os-release": 'PRETTY_NAME="Debian GNU/Linux 12"\nID=debian\n',
		"/proc/meminfo": "MemTotal:       16000 kB\nMemFree:         1000 kB\nMemAvailable:    9000 kB\nShmem: 5 kB\nSwapTotal: 0 kB\n",
	});
	assert.deepEqual(command("disk", undefined, "linux", box), { file: "/usr/bin/df", args: ["-h", "/"], lines: undefined });
	assert.deepEqual(command("tailscale", undefined, "linux", box), { file: "/usr/local/bin/tailscale", args: ["status"], lines: 15 });
	const text = (what: "uptime" | "memory" | "os") => (command(what, undefined, "linux", box) as { text(): string }).text();
	assert.equal(text("uptime"), "up 3 days, 4:05, load average: 0.10, 0.25, 0.30");
	assert.equal(text("memory"), "MemTotal:       16000 kB\nMemFree:         1000 kB\nMemAvailable:    9000 kB\nSwapTotal: 0 kB");
	assert.equal(text("os"), 'PRETTY_NAME="Debian GNU/Linux 12"\nID=debian');
	for (const what of ["power", "backup", "launchd"] as const) assert.deepEqual(command(what, undefined, "linux", box), { error: `check ${what} needs macOS; this computer runs Linux` });
	assert.deepEqual(command("disk", undefined, "linux", linuxBox([])), { error: "check disk needs df, which was not found on this computer" });
	assert.deepEqual(command("tailscale", undefined, "linux", linuxBox([])), { error: "check tailscale needs tailscale, which was not found on this computer" });
	for (const [what, arg] of [["disk", "/etc"], ["uptime", "x"], ["memory", "x"], ["os", "x"], ["processes", undefined], ["processes", "-f; rm"], ["processes", "a b"]] as const) assert.ok("error" in command(what, arg, "linux", box), `${what} ${arg}`);
	assert.ok("error" in command("disk", undefined, "other"), "another computer has none of them");
	// A Mac's table is what it was, and the description for each computer says what it checks.
	assert.deepEqual(command("disk", undefined, "darwin"), { file: "/bin/df", args: ["-h", "/"], lines: undefined });
	assert.match(description("linux"), /memory \(\/proc\/meminfo\).*power, backup and launchd need macOS/);
	assert.doesNotMatch(description("linux"), /vm_stat|sw_vers|pmset|tmutil|launchctl list/);
	assert.match(description("darwin"), /memory \(vm_stat\), os \(sw_vers\), power \(pmset -g/);
});

test("check runs for a persona that opted in, and is refused to one that did not", { skip: MAC_ONLY }, async () => {
	const house = makeHouse({ ops: persona("Ops.", "  tools: [check]\n"), example: persona("Example.") });
	const nobody = `nomatch${Date.now()}`;
	const r = await callTools(house, "ops", [
		["check", { what: "uptime" }],
		["check", { what: "os" }],
		["check", { what: "processes", arg: nobody }],
		["check", { what: "processes", arg: "$(reboot)" }],
		["check", { what: "shell" }],
	]);
	assert.match(r[0].text, /load averages?/);
	assert.match(r[1].text, /ProductVersion/);
	assert.equal(r[2].text, `no process matches ${nobody}`);
	assert.ok(r[3].isError && /needs a process name/.test(r[3].text));
	assert.ok(r[4].isError);
	const e = await callTools(house, "example", [["check", { what: "uptime" }]]);
	assert.ok(e[0].isError, e[0].text);
});

test("oc links: the page's links from raw, images and script links out, made absolute, filtered by words", async () => {
	const md = '[![photo](https://img/x.jpg)](/a)\n## [Big story about science](/wissen/one.html "t")\n[Home](/)\n[Again](/wissen/one.html)\n[Menu](javascript:void(0))\n![logo](/l.png)';
	assert.equal(linksOf(md, [], "https://site.example/"), "Big story about science <https://site.example/wissen/one.html>\nHome <https://site.example/>");
	assert.equal(linksOf(md, ["SCIENCE"]), "Big story about science </wissen/one.html>");
	assert.equal(linksOf("no links here"), "");
	const log = path.join(scratch, "oc-links.args");
	fs.writeFileSync(path.join(scratch, "oc-links.mjs"), `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ")); console.log("[One](/one) [Two](/two)");`);
	process.env.BOTS_OC_BIN = path.join(scratch, "oc-links.mjs");
	const house = makeHouse({ news: persona("News.", "  tools: [oc]\n") });
	const r = await callTools(house, "news", [["oc", { command: "links https://site.example/news two" }], ["oc", { command: "links nothing" }]]);
	assert.equal(r[0].text, "Two <https://site.example/two>");
	assert.match(r[1].text, /^No link on the page holds nothing\.$/);
	assert.match(fs.readFileSync(log, "utf8"), /^raw --session bots-[0-9A-Z]{26}$/, "links with no address reads the open page through raw");
	delete process.env.BOTS_OC_BIN;
});

test("oc: read verbs only, one only-cli session per run", async () => {
	assert.deepEqual(tokenize('find "rate limit" now'), ["find", "rate limit", "now"]);
	const log = path.join(scratch, "oc.args");
	// The tool runs only-cli's script with this node, so the stub is a node script.
	fs.writeFileSync(path.join(scratch, "oc.mjs"), `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ")); console.log("page text");`);
	process.env.BOTS_OC_BIN = path.join(scratch, "oc.mjs");
	const house = makeHouse({ news: persona("News.", "  tools: [oc]\n") });
	const r = await callTools(house, "news", [
		["oc", { command: "hn top" }],
		["oc", { command: "login github" }],
		["oc", { command: "session rm x" }],
		["oc", { command: "open https://x --session y --" }],
		["oc", { command: "session ls" }],
		["oc", { command: "find -- x" }],
	]);
	assert.equal(r[0].text, "page text");
	assert.match(fs.readFileSync(log, "utf8"), /^hn top --session bots-[0-9A-Z]{26}$/);
	assert.match(r[1].text, /only reading is/);
	assert.match(r[2].text, /only reading is/);
	assert.match(r[3].text, /^Not run: options are not available here/);
	assert.match(r[4].text, /only reading is/);
	assert.match(r[5].text, /^Not run: options are not available here/);
	assert.match(fs.readFileSync(log, "utf8"), /^hn top --session bots-/, "the refused calls never ran oc");
	delete process.env.BOTS_OC_BIN;
});

test("kb_search: searches through kb-search and reads only Markdown under the KB root", async () => {
	const kb = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-kb-"));
	fs.mkdirSync(path.join(kb, "bin"));
	fs.mkdirSync(path.join(kb, "eng"));
	fs.writeFileSync(path.join(kb, "eng", "a.md"), "# A\n\n## Summary\nshort\n\n## More\nlong\n");
	fs.writeFileSync(path.join(kb, "bin", "kb-search"), `#!/bin/sh\necho '{"query":"x","hits":[{"score":0.9,"kb":"eng","title":"A","heading":"Summary","path":"eng/a.md","status":"established"}]}'\n`, { mode: 0o755 });
	process.env.KB_ROOT = kb;
	assert.match(readArticle("eng/a.md", "summary"), /## Summary\nshort$/);
	assert.match(readArticle("../../etc/hosts"), /^Not (found|read)/);
	assert.match(readArticle("/etc/hosts"), /^Not read/);
	const house = makeHouse({ researcher: persona("R.", "  tools: [kb_search]\n") });
	const PATH = process.env.PATH;
	process.env.PATH = "/usr/bin:/bin";
	const r = await callTools(house, "researcher", [["kb_search", { query: "x" }]]);
	process.env.PATH = PATH;
	assert.match(r[0].text, /^1 hits for: x\n\n1\. 0\.9 \[eng\] A → Summary  \(established\)/);
	delete process.env.KB_ROOT;
});

test("vox speaks through the binary at most once a run, never for a persona without it", async () => {
	const said = path.join(scratch, "vox.out");
	process.env.BOTS_VOX_BIN = stub("vox", `cat > ${said}`);
	const house = makeHouse({ chief: persona("Chief.", "  tools: [vox]\n"), example: persona("Example.") });
	const r = await callTools(house, "chief", [
		["vox", { line: "Bots: the backup is two days old" }],
		["vox", { line: "again" }],
	]);
	assert.equal(r[0].text, "Spoken: Bots: the backup is two days old");
	assert.equal(r[1].text, "Not spoken: one line a run.");
	const written = () => (fs.existsSync(said) ? fs.readFileSync(said, "utf8") : "");
	for (let i = 0; i < 80 && !written().endsWith("\n"); i++) await new Promise((x) => setTimeout(x, 25));
	assert.equal(fs.readFileSync(said, "utf8"), "Bots: the backup is two days old\n");
	const e = await callTools(house, "example", [["vox", { line: "hi" }]]);
	assert.ok(e[0].isError);
	delete process.env.BOTS_VOX_BIN;
});

const LOCAL = path.join(import.meta.dirname, "..", "plugins", "local-tools");

async function installed() {
	const house = makeHouse({});
	return installPlugins(await loadPlugins([LOCAL], house.root), pluginEnv(house, () => {}, Date.now), reservedNames([]));
}

/** Runs `fn` with these variables set (undefined: unset) and restores them. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
	const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
	for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	try {
		return await fn();
	} finally {
		for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	}
}

test("the plugin gives the six tools, in this order, each declaring what the core enforces", async () => {
	const got = await installed();
	assert.equal(got.report[0].state, "loaded", got.report[0].error);
	assert.deepEqual(got.report[0].skipped, []);
	const table = [...got.catalog].map(([n, d]) => [n, d.label, d.effect, d.taints, d.workers, d.minTimeoutMs ?? null, d.warning ?? null]);
	assert.deepEqual(table, [
		["oc", "Web reading", "read", true, true, null, "oc reads any public web page the persona chooses, on this Mac, and can send anything it knows to any public site by choosing a URL"],
		["kb_search", "Knowledge search", "read", false, true, null, null],
		["vox", "Speaker", "read", false, false, null, "vox speaks on your speaker"],
		["check", "Mac checks", "read", false, false, null, null],
		["imagegen", "Images", "read", false, false, null, null],
		["videogen", "Video", "read", false, false, 15 * 60_000, null],
	]);
	// Pi Durable memoizes by name and replay mode: these are what the pins hold, and the plugin must not move them.
	assert.deepEqual(got.tools.map((t) => [t.name, (t.tool as { replay?: string }).replay]), [["oc", "unsafe"], ["kb_search", "safe"], ["vox", "safe"], ["check", "safe"], ["imagegen", "safe"], ["videogen", "safe"]]);
});

test("each tool says what is missing as the Setup page always has, when its program is not there", async () => {
	const got = await installed();
	const gone = "/nonexistent/program";
	await withEnv({ BOTS_OC_BIN: gone, KB_ROOT: "/nonexistent/kb", PATH: "/nonexistent", BOTS_VOX_BIN: gone, BOTS_IMAGEGEN_BIN: gone, BOTS_VIDEOGEN_BIN: gone }, () => {
		// BOTS_OC_BIN names a script that is not there; oc counts as installed when the variable is set, as it always has.
		assert.equal(got.catalog.get("oc")!.available(), undefined);
		assert.equal(got.catalog.get("kb_search")!.available(), "Knowledge search needs kb-search, which is not installed on this Mac.");
		assert.equal(got.catalog.get("vox")!.available(), undefined);
		assert.equal(got.catalog.get("imagegen")!.available(), "Images needs imagegen, which is not installed on this Mac.");
		assert.equal(got.catalog.get("videogen")!.available(), "Video needs videogen, which is not installed on this Mac.");
	});
	// A program that is there reads as available.
	const bin = stub("present", "exit 0");
	await withEnv({ BOTS_IMAGEGEN_BIN: bin, BOTS_VIDEOGEN_BIN: bin }, () => {
		assert.equal(got.catalog.get("imagegen")!.available(), undefined);
		assert.equal(got.catalog.get("videogen")!.available(), undefined);
	});
});

test("check is available on a Mac and on Linux, with the words of each, and says so on anything else; the host is the injected one, never process.platform", async () => {
	const house = makeHouse({});
	const on = async (host: Host) => installPlugins(await loadPlugins([LOCAL], house.root), pluginEnv(house, () => {}, Date.now, host), reservedNames([])).catalog.get("check")!;
	const mac = await on({ os: "darwin", arch: "arm64" });
	const linux = await on({ os: "linux", arch: "x64" });
	assert.equal(mac.available(), undefined);
	assert.equal(linux.available(), undefined);
	assert.equal((await on({ os: "other", arch: "x64" })).available(), "System checks need macOS or Linux.");
	assert.deepEqual([mac.label, linux.label], ["Mac checks", "System checks"]);
	assert.match(mac.line, /power, backups, macOS version, Tailscale, running programs and launch agents$/);
	assert.match(linux.line, /Linux version/);
});

test("the guide lines carry the owner's name and nothing else changes with it", async () => {
	const house = makeHouse({}, "owner:\n  name: Sam\n", { legacy: false });
	const got = installPlugins(await loadPlugins([LOCAL], house.root), pluginEnv(house, () => {}, Date.now), reservedNames([]));
	assert.equal(got.catalog.get("kb_search")!.guide, "kb_search(query) searches Sam's knowledge bases; kb_search(path, heading?) reads an article a hit names.");
	assert.match(got.catalog.get("vox")!.guide, /^vox\(line\): say one short line aloud on Sam's speaker/);
});
