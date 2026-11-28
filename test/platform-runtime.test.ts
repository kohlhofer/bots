// What a runtime on another computer says and refuses, with the host injected (never process.platform): a Linux house has no shell and no
// builds, says so on Setup and to the persona, and a Mac's output is the same as a runtime that was never given a host.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { readBuilds, writeBuild } from "../src/build.ts";
import type { House } from "../src/house.ts";
import type { Host } from "../src/platform.ts";
import { NOT_HERE, ownerUnavailable } from "../src/platform.ts";
import { readPending } from "../src/proposal.ts";
import { callTools, delivered, MAC_ONLY, makeHouse, message, openRuntime, persona, until } from "./helpers.ts";

const LINUX: Host = { os: "linux", arch: "x64" };
const DARWIN: Host = { os: "darwin", arch: "arm64" };
type Row = { tool: string; on: boolean; can: boolean; why?: string; unavailable?: string; confirm: boolean; warnings: string[]; notes: string[] };
const rowsOf = async (rt: Awaited<ReturnType<typeof openRuntime>>["rt"], id: string) => ((await rt.toolsSetup(rt.personas.personas.get(id)!)) as { rows: Row[] }).rows;
const withTools = (tools: string) => persona("D.", `  tools: [${tools}]\n`);

test("Setup on Linux: shell and build off cannot be turned on and say why; held, they stay loaded and on, say they cannot run here, and turn off with no confirmation", async () => {
	const house = makeHouse({ plain: persona("P."), holds: withTools("shell, build") });
	const { rt } = await openRuntime(house, [], { host: LINUX });
	assert.equal(rt.personas.errors.size, 0, "persona.md still loads: no new key");
	const plain = await rowsOf(rt, "plain");
	for (const tool of ["shell", "build"] as const) {
		const r = plain.find((x) => x.tool === tool)!;
		assert.deepEqual([r.on, r.can, r.why, r.unavailable], [false, false, ownerUnavailable(tool, LINUX), undefined]);
	}
	assert.ok(!/sandbox|this Mac/.test((plain.find((x) => x.tool === "shell") as Row & { line: string }).line), "an off shell row does not promise a sandbox on this Mac either");
	const holds = await rowsOf(rt, "holds");
	for (const tool of ["shell", "build"] as const) {
		const r = holds.find((x) => x.tool === tool)!;
		assert.deepEqual([r.on, r.can, r.unavailable], [true, true, ownerUnavailable(tool, LINUX)]);
		assert.equal(r.confirm, tool === "build", "off needs a confirm only for the queued-build note that was there before");
	}
	const shell = holds.find((x) => x.tool === "shell")!;
	assert.deepEqual([shell.warnings, shell.notes], [[], []]);
	assert.ok(!/sandbox|this Mac/.test((shell as Row & { line: string }).line), "a shell that cannot run is not described as a sandbox on this Mac");
	assert.ok(ownerUnavailable("shell", LINUX)!.endsWith("docs/linux.md says why.") && !/known-issues/.test(ownerUnavailable("shell", LINUX)!));
	// Turning it off is allowed and writes persona.md.
	const off = await rt.setTool("holds", { tool: "shell", on: false, hash: (await rt.toolsSetup(rt.personas.personas.get("holds")!) as { hash: string }).hash });
	assert.equal(off.status, 200, JSON.stringify(off.body));
	const on = await rt.setTool("plain", { tool: "shell", on: true, hash: (await rt.toolsSetup(rt.personas.personas.get("plain")!) as { hash: string }).hash });
	assert.equal(on.status, 409);
	assert.equal(on.body.error, ownerUnavailable("shell", LINUX));
});

test("Where it works on Linux is one blocked line with the not-here sentence, no sandbox promise, and the POST refuses with it; on a Mac the row is what it was", async () => {
	const house = makeHouse({ holds: withTools("shell") });
	const { rt } = await openRuntime(house, [], { host: LINUX });
	const view = rt.runsOnSetup(rt.personas.personas.get("holds")!)!;
	assert.equal(view.blocked, ownerUnavailable("shell", LINUX));
	const refused = rt.setRunsOn("holds", { value: "container", hash: view.hash, confirm: true });
	assert.deepEqual([refused.status, refused.body.error], [409, ownerUnavailable("shell", LINUX)]);
	assert.equal(fs.readFileSync(path.join(house.personaDir("holds"), "persona.md"), "utf8").includes("runs_on"), false, "nothing was written");
	const mac = await openRuntime(makeHouse({ holds: withTools("shell") }), [], { host: DARWIN });
	assert.equal(mac.rt.runsOnSetup(mac.rt.personas.personas.get("holds")!)!.blocked, undefined);
});

// `host: undefined` is passed on purpose: the helper injects a Mac, and only the runtime's own fallback to the real host (which off a Mac is Linux) is under test.
test("macOS contract: the same houses on a Mac host and on a runtime given no host give the same Setup, and no row has an unavailable key", { skip: MAC_ONLY }, async () => {
	const personas = { plain: persona("P."), holds: withTools("shell, build") };
	const a = await openRuntime(makeHouse(personas), [], { host: DARWIN });
	const b = await openRuntime(makeHouse(personas), [], { host: undefined });
	for (const id of ["plain", "holds"]) {
		const x = await rowsOf(a.rt, id);
		assert.deepEqual(x, await rowsOf(b.rt, id));
		assert.ok(x.every((r) => !("unavailable" in r)));
	}
	assert.equal((await rowsOf(a.rt, "plain")).find((r) => r.tool === "shell")!.can, true);
});

/** The house section and tool descriptions the persona `id` is shown on its first run. */
async function shown(house: House, id: string, extra: Parameters<typeof openRuntime>[2]): Promise<{ house: string; tools: Record<string, string> }> {
	let out: { house: string; tools: Record<string, string> } | undefined;
	message(house, id, "hi");
	const { rt } = await openRuntime(
		house,
		[
			async (ctx) => {
				const sys = ctx.messages.filter((m) => m.role === "system") as unknown as { sections?: Record<string, string>; toolsAdded?: { name: string; description?: string }[] }[];
				out = { house: sys[0]?.sections?.house ?? "", tools: Object.fromEntries(sys.flatMap((m) => m.toolsAdded ?? []).map((t) => [t.name, t.description ?? ""])) };
				return fauxAssistantMessage([fauxText("done")]);
			},
		],
		extra,
	);
	rt.start();
	await until(() => out !== undefined && rt.active.size === 0, 15_000, "the run");
	await rt.close();
	return out!;
}

test("a shell call on Linux is not run, says why and who to tell, and no sandbox was started or written for", async () => {
	const house = makeHouse({ holds: withTools("shell") });
	const [r] = await callTools(house, "holds", [["shell", { command: "echo hi > work/marker" }]], undefined, { host: LINUX });
	const result = JSON.parse(r.text) as { stdout: string; stderr: string; exit_code: number | null; timed_out: boolean };
	assert.equal(result.exit_code, null);
	assert.equal(result.stderr, `Not run: ${NOT_HERE.linux.shell} Do not retry. Tell alex with bots_ask.`);
	assert.ok(result.stderr.startsWith("Not run: Shell commands need macOS"));
	assert.equal(fs.existsSync(path.join(house.runsDir(), ".srt-shell")), false, "no srt was started");
	assert.equal(fs.existsSync(path.join(house.root, "work", "marker")), false);
});

test("a build call on Linux answers Not requested and writes no build; a queued build is refused with that reason and a notice to the owner, whoever holds the tool", async () => {
	const house = makeHouse({ dev: withTools("build"), other: persona("O.") });
	const [r] = await callTools(house, "dev", [["build", { title: "T", brief: "do it" }]], undefined, { host: LINUX });
	assert.equal(r.text, `Not requested: ${NOT_HERE.linux.build} Tell alex with bots_ask.`);
	assert.deepEqual(readBuilds(house), []);
	for (const [id, persona] of [["01KBUILD0000000000000000ZA", "dev"], ["01KBUILD0000000000000000ZB", "other"]]) writeBuild(house, { id, persona, run: "r", title: "T", brief: "b", state: "queued", created: new Date().toISOString() });
	const { rt } = await openRuntime(house, [], { host: LINUX });
	rt.start();
	await until(() => readBuilds(house).every((b) => b.state === "failed"), 10_000, "both queued builds to be refused");
	await rt.close();
	for (const b of readBuilds(house)) assert.equal(b.error, `${NOT_HERE.linux.build} The build did not start.`);
	assert.ok(delivered(house, "alex").some((m) => m.body.includes(NOT_HERE.linux.build)));
});

test("on Linux the house section and the shell description say there is no shell here; on a Mac they say what they always said", async () => {
	const personas = { holds: withTools("shell, build") };
	const linux = await shown(makeHouse(personas), "holds", { host: LINUX });
	assert.ok(linux.house.includes(`shell is one of your tools but cannot run on this computer: ${NOT_HERE.linux.shell} There is no other shell; these tools are the only way to act. If a task needs a command, tell alex with bots_ask.`));
	assert.ok(linux.house.includes(`build(title, brief): cannot run on this computer: ${NOT_HERE.linux.build} Do not call it; tell alex with bots_ask.`));
	assert.ok(!linux.house.includes("in a sandbox that starts in work/") && !linux.house.includes("Git over https"), "no sandbox or git sentence for a shell that cannot run");
	assert.ok(linux.tools.shell.startsWith("A shell command cannot run on this computer: Shell commands need macOS for now"));
	const mac = await shown(makeHouse(personas), "holds", { host: DARWIN });
	assert.ok(mac.house.includes("shell runs code on the computer bots runs on as Alex"));
	assert.ok(mac.tools.shell.startsWith("Run one shell command on the computer bots runs on as Alex"));
	assert.ok(!/cannot run on this computer/.test(mac.house));
});

test("a runtime given no host says on a Mac what a Mac host does", { skip: MAC_ONLY }, async () => {
	const personas = { holds: withTools("shell, build") };
	assert.deepEqual(await shown(makeHouse(personas), "holds", { host: DARWIN }), await shown(makeHouse(personas), "holds", { host: undefined }));
});

test("a proposal that would add shell or build is refused on Linux with the reason, one that leaves them alone is not, and on a Mac either is accepted", async () => {
	const body = (tools: string) => `---\ndescription: D.\nbots:\n  session: fresh\n  tools: [${tools}]\n---\nYou do things.\n`;
	const house = () => makeHouse({ admin: persona("Admin."), plain: persona("P."), holds: withTools("shell") });
	const propose = async (h: House, content: string, host: Host, target = "plain") => (await callTools(h, "admin", [["bots_persona_propose", { persona: target, content, reason: "needed" }]], undefined, { host }))[0];
	for (const tool of ["shell", "build"] as const) {
		const r = await propose(house(), body(tool), LINUX);
		assert.ok(r.text.includes(`bots.tools: ${tool} cannot be added: ${NOT_HERE.linux[tool]}`), r.text);
		assert.equal(readPending(house()).length, 0);
	}
	const h = house();
	const tasks = await propose(h, body("tasks"), LINUX);
	assert.ok(!tasks.text.includes("cannot be added"), tasks.text);
	assert.equal(readPending(h).length, 1);
	const mac = house();
	const ok = await propose(mac, body("shell"), DARWIN);
	assert.ok(!ok.text.includes("cannot be added"), ok.text);
	assert.equal(readPending(mac).length, 1);
	assert.ok(readPending(mac)[0].warnings.some((w) => w.includes("shell runs commands as you")), "the Mac's card keeps its sentence");
	// A persona that already holds shell keeps it through an unrelated edit on Linux.
	const keep = await propose(house(), body("shell, tasks"), LINUX, "holds");
	assert.ok(!keep.text.includes("cannot be added"), keep.text);
});

test("the check tool on Linux is the Linux one: its description, its Setup row and guide line, a check read in this process, and a macOS-only check refused", async () => {
	const house = () => makeHouse({ ops: withTools("check") });
	const linux = await shown(house(), "ops", { host: LINUX });
	assert.ok(linux.tools.check.startsWith("A read-only check of the computer bots runs on: disk (df -h /), uptime (load), memory (/proc/meminfo)"));
	assert.ok(linux.house.includes('check(what: "disk"): this computer\'s read-only checks; what is disk, uptime, memory, os or tailscale, or processes with arg: a process name.'));
	const mac = await shown(house(), "ops", { host: DARWIN });
	assert.ok(mac.tools.check.includes("memory (vm_stat), os (sw_vers), power (pmset -g"));
	assert.ok(mac.house.includes("power, backup or tailscale"));
	const { rt } = await openRuntime(house(), [], { host: LINUX });
	const row = (await rowsOf(rt, "ops")).find((r) => r.tool === "check") as Row & { label: string; line: string };
	assert.deepEqual([row.label, row.line, row.on, row.can], ["System checks", "Reads this computer's disk, memory, uptime, Linux version, Tailscale and running programs", true, true]);
	const macRow = (await rowsOf((await openRuntime(house(), [], { host: DARWIN })).rt, "ops")).find((r) => r.tool === "check") as Row & { label: string };
	assert.equal(macRow.label, "Mac checks");
	const [up, power] = await callTools(house(), "ops", [["check", { what: "uptime" }], ["check", { what: "power" }]], undefined, { host: LINUX });
	assert.match(up.text, /^up .*, load average: \d/);
	assert.ok(power.isError && power.text === "Not run: check power needs macOS; this computer runs Linux.", power.text);
});

test("a persona set to work in a container on Linux is told the same: no shell of any kind, in the house section, the tool description and the call", async () => {
	const container = "---\ndescription: C.\nbots:\n  session: fresh\n  runs_on: container\n  tools: [shell]\n---\nYou work.\n";
	const house = () => makeHouse({ boxed: container });
	const linux = await shown(house(), "boxed", { host: LINUX });
	assert.ok(linux.house.includes(`shell is one of your tools but cannot run on this computer: ${NOT_HERE.linux.shell}`));
	assert.ok(!linux.house.includes("throwaway Linux container"), "no line that promises a container");
	assert.ok(linux.tools.shell.startsWith("A shell command cannot run on this computer"));
	const [r] = await callTools(house(), "boxed", [["shell", { command: "echo hi" }]], undefined, { host: LINUX });
	assert.equal((JSON.parse(r.text) as { stderr: string }).stderr, `Not run: ${NOT_HERE.linux.shell} Do not retry. Tell alex with bots_ask.`);
	// On a Mac the same persona is told what it always was.
	const mac = await shown(house(), "boxed", { host: DARWIN });
	assert.ok(mac.house.includes("throwaway Linux container") && !mac.house.includes("cannot run on this computer"));
});
