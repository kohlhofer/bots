// imagegen and videogen through stub CLIs (BOTS_IMAGEGEN_BIN, BOTS_VIDEOGEN_BIN, BOTS_FFMPEG_BIN): the output is forced
// into work/<persona>/, inputs are confined to work/, and a rerun after a crash returns the file instead of making another.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { execFileSync } from "node:child_process";
import { imageContent } from "../src/images.ts";
import { slug } from "../plugins/local-tools/media.ts";
import { callTools, makeHouse, message, openRuntime, persona, PNG, sleep, until } from "./helpers.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-media-"));
const log = path.join(scratch, "calls.log");

/** A stub CLI: logs its arguments, writes the 1x1 PNG to the path after -o (or -o's last arg), prints a seed. */
function stub(name: string, opts: { fail?: boolean; sleep?: number; ext?: string } = {}): string {
	const p = path.join(scratch, name);
	const body = [
		"#!/bin/sh",
		`echo "${name} $*" >> '${log}'`,
		'out=""',
		'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done',
		opts.fail ? 'echo "imagegen: cannot reach https://studio:9445 (connection refused)" >&2; exit 1' : "",
		`printf '%s' '${PNG}' | base64 -d > "$out"`,
		opts.sleep ? `sleep ${opts.sleep}` : "",
		'echo "seed 42"',
		'echo "$out"',
	];
	fs.writeFileSync(p, `${body.join("\n")}\n`, { mode: 0o755 });
	return p;
}
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);

type Seen = { name: string; isError: boolean; text: string; images: number };
/** One run in which the model makes these calls; returns each result with how many images it carried. */
async function run(house: ReturnType<typeof makeHouse>, who: string, list: [string, Record<string, unknown>][]): Promise<Seen[]> {
	message(house, who, "make something");
	let seen: Seen[] | undefined;
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage(list.map(([n, a], i) => fauxToolCall(n, a as never, { id: `c${i}` })), { stopReason: "toolUse" }),
		async (ctx) => {
			seen = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => {
					const r = m as unknown as { toolName: string; isError: boolean; content: { type: string; text?: string }[] };
					return { name: r.toolName, isError: r.isError, text: r.content.map((c) => c.text ?? "").join(""), images: r.content.filter((c) => c.type === "image").length };
				});
			return fauxAssistantMessage([fauxText("done")]);
		},
	]);
	rt.start();
	await until(() => seen !== undefined, 15_000, "the tool results");
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	return seen!;
}

test("slug: short ASCII names", () => {
	assert.equal(slug("A paper boat on a pond, at dawn!"), "a-paper-boat-on-a-pond-at-dawn");
	assert.equal(slug("Café ñoño"), "cafe-nono");
	assert.equal(slug("日本"), "untitled");
	assert.ok(slug("x ".repeat(100)).length <= 40);
});

test("imagegen: gen writes into work/<persona>/images/ and shows the image; edit takes work/ images only", async () => {
	process.env.BOTS_IMAGEGEN_BIN = stub("imagegen");
	fs.rmSync(log, { force: true });
	const house = makeHouse({ artist: persona("Artist.", "  tools: [imagegen]\n"), plain: persona("Plain.") });
	fs.mkdirSync(path.join(house.root, "work", "in"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "work", "in", "cat.png"), Buffer.from(PNG, "base64"));
	fs.writeFileSync(path.join(house.root, "work", "in", "notes.txt"), "hi");
	fs.writeFileSync(path.join(os.tmpdir(), "outside.png"), Buffer.from(PNG, "base64"));
	const r = await run(house, "artist", [
		["imagegen", { action: "gen", prompt: "-o /tmp/evil.png a red bike", aspect: "landscape", seed: 7 }],
		["imagegen", { action: "edit", prompt: "make it blue", images: ["work/in/cat.png"] }],
		["imagegen", { action: "edit", prompt: "x", images: ["../../outside.png"] }],
		["imagegen", { action: "edit", prompt: "x", images: ["in/notes.txt"] }],
		["imagegen", { action: "edit", prompt: "x", images: ["in/missing.png"] }],
		["imagegen", { action: "gen", prompt: "   " }],
	]);
	assert.equal(r[0].isError, false, r[0].text);
	const made = /Made (work\/artist\/images\/[0-9A-Z]{26}-o-tmp-evil-png-a-red-bike\.png) \(seed 42\)/.exec(r[0].text);
	assert.ok(made, r[0].text);
	assert.equal(r[0].images, 1, "the image comes back for the model to look at");
	assert.ok(fs.existsSync(path.join(house.root, made[1])));
	assert.match(r[0].text, /bots_send attachments/);
	assert.equal(r[1].isError, false, r[1].text);
	assert.equal(r[1].images, 1);
	for (const i of [2, 3, 4, 5]) assert.ok(r[i].isError && r[i].text.startsWith("Not made:"), r[i].text);
	assert.match(r[2].text, /outside work/);
	assert.match(r[3].text, /is not \.png/);
	assert.match(r[4].text, /does not exist/);
	const lines = calls();
	assert.equal(lines.length, 2, "refused calls never reach the CLI");
	// Options first, then --, so a prompt that looks like an option stays the prompt.
	assert.match(lines[0], /^imagegen gen --model turbo --aspect landscape -o \S+\/bots-media-[^/ ]+\/out\.part\.png --seed 7 -- -o \/tmp\/evil\.png a red bike$/);
	assert.match(lines[1], /^imagegen edit -o \S+ -- \S+\/bots-media-[^/ ]+\/in-[0-9A-Z]{26}\.png make it blue$/);
	assert.ok(!fs.existsSync("/tmp/evil.png"));

	const p = await callTools(house, "plain", [["imagegen", { action: "gen", prompt: "x" }]]);
	assert.ok(p[0].isError, "a persona without the opt-in is refused");
});

test("imagegen: a failure is one line and leaves no file", async () => {
	process.env.BOTS_IMAGEGEN_BIN = stub("imagegen-fail", { fail: true });
	const house = makeHouse({ artist: persona("Artist.", "  tools: [imagegen]\n") });
	const r = await run(house, "artist", [["imagegen", { action: "gen", prompt: "a boat" }]]);
	assert.ok(r[0].isError);
	assert.match(r[0].text, /imagegen failed: imagegen: cannot reach .*\nDo not retry in a loop/);
	const images = path.join(house.root, "work", "artist", "images");
	assert.deepEqual(fs.existsSync(images) ? fs.readdirSync(images) : [], []);
});

test("imagegen: a rerun after a crash returns the image an earlier attempt made", async () => {
	fs.rmSync(log, { force: true });
	process.env.BOTS_IMAGEGEN_BIN = stub("imagegen-slow");
	process.env.BOTS_TEST_MEDIA_PAUSE = "30";
	const house = makeHouse({ artist: persona("Artist.", "  tools: [imagegen]\n") });
	message(house, "artist", "draw");
	const { rt } = await openRuntime(house, [async () => fauxAssistantMessage([fauxToolCall("imagegen", { action: "gen", prompt: "a boat" })], { stopReason: "toolUse" })]);
	rt.start();
	const dir = path.join(house.root, "work", "artist", "images");
	await until(() => fs.existsSync(dir) && fs.readdirSync(dir).some((n) => !n.startsWith(".")), 10_000, "the file");
	await sleep(100);
	await rt.close(); // as a crash: the CLI made the file, the tool never returned
	delete process.env.BOTS_TEST_MEDIA_PAUSE;

	process.env.BOTS_IMAGEGEN_BIN = stub("imagegen-again");
	let result: { text: string; images: number } | undefined;
	const { rt: rt2, logs } = await openRuntime(house, [
		async (ctx) => {
			const m = ctx.messages.filter((x) => x.role === "toolResult").at(-1) as unknown as { content: { type: string; text?: string }[] };
			result = { text: m.content.map((c) => c.text ?? "").join(""), images: m.content.filter((c) => c.type === "image").length };
			return fauxAssistantMessage([fauxText("done")]);
		},
	]);
	rt2.start();
	await until(() => result !== undefined, 15_000, "the rerun's result");
	await until(() => rt2.active.size === 0, 10_000, "the run to end");
	await rt2.close();
	assert.match(result!.text, /^Made work\/artist\/images\/\S+-a-boat\.png\./);
	assert.equal(result!.images, 1);
	assert.deepEqual(
		calls().map((l) => l.split(" ")[0]),
		["imagegen-slow"],
		"the second process did not run the CLI again",
	);
	assert.ok(logs.some((l) => l.includes("imagegen-skip")));
	assert.deepEqual(fs.readdirSync(dir).length, 1, "one image, no part file");
});

test("videogen: a clip in work/<persona>/video/ with a contact sheet; seconds capped; refused when the run is short of time", async () => {
	fs.rmSync(log, { force: true });
	process.env.BOTS_VIDEOGEN_BIN = stub("videogen");
	const ffmpeg = path.join(scratch, "ffmpeg");
	fs.writeFileSync(ffmpeg, `#!/bin/sh\necho "ffmpeg $*" >> '${log}'\nfor a; do last="$a"; done\nprintf '%s' '${PNG}' | base64 -d > "$last"\n`, { mode: 0o755 });
	process.env.BOTS_FFMPEG_BIN = ffmpeg;
	const house = makeHouse({
		film: persona("Film.", "  timeout: 20m\n  tools: [videogen]\n"),
		rushed: persona("Rushed.", "  timeout: 3m\n  tools: [videogen]\n"),
	});
	fs.mkdirSync(path.join(house.root, "work", "in"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "work", "in", "first.png"), Buffer.from(PNG, "base64"));
	const r = await run(house, "film", [
		["videogen", { action: "shot", prompt: "waves roll in, gulls cry", still: "a beach at dawn", seconds: 3, mute: true }],
		["videogen", { action: "gen", prompt: "the camera pushes in", image: "in/first.png" }],
		["videogen", { action: "gen", prompt: "x", seconds: 9 }],
		["videogen", { action: "shot", prompt: "x", image: "in/first.png" }],
		["videogen", { action: "gen", prompt: "x", last: "in/first.png" }],
		["videogen", { action: "gen", prompt: "x", image: "/etc/hosts" }],
	]);
	assert.equal(r[0].isError, false, r[0].text);
	assert.match(r[0].text, /^Made work\/film\/video\/[0-9A-Z]{26}-waves-roll-in-gulls-cry\.mp4 \(3 s, draft\)\. A contact sheet/);
	assert.equal(r[0].images, 1, "the contact sheet");
	assert.equal(r[1].isError, false, r[1].text);
	for (const i of [2, 3, 4, 5]) assert.ok(r[i].isError && r[i].text.startsWith("Not made:"), r[i].text);
	assert.match(r[2].text, /seconds must be 1 to 8/);
	assert.match(r[5].text, /outside work/);
	const lines = calls();
	const vg = lines.filter((l) => l.startsWith("videogen "));
	assert.equal(vg.length, 2);
	assert.match(vg[0], /^videogen shot --still a beach at dawn --aspect landscape --seconds 3 --quality draft --mute -o \S+\/bots-media-[^/ ]+\/out\.part\.mp4 -- waves roll in, gulls cry$/);
	assert.match(vg[1], /^videogen gen --image \S+\/bots-media-[^/ ]+\/in-[0-9A-Z]{26}\.png --aspect landscape --seconds 4 --quality draft -o \S+ -- the camera pushes in$/);
	assert.match(lines.find((l) => l.startsWith("ffmpeg "))!, /select='not\(mod\(n\\,18\)\)',scale=384:-1,tile=4x1/);
	assert.equal(fs.readdirSync(path.join(house.root, "work", "film", "video")).length, 2, "two clips, no part files or sheets left");

	const short = await run(house, "rushed", [["videogen", { action: "shot", prompt: "x" }]]);
	assert.ok(short[0].isError);
	assert.match(short[0].text, /this run has [0-9]+ min left and a clip can take up to 10; ask alex to raise bots.timeout/);
	assert.equal(calls().filter((l) => l.startsWith("videogen ")).length, 2, "the short run never started the CLI");
});

test("imageContent opens without blocking and refuses what is not a regular file: a FIFO or a folder named like an image shows nothing, a real image still shows", async () => {
	const d = fs.mkdtempSync(path.join(scratch, "view-"));
	const fifo = path.join(d, "pipe.png");
	execFileSync("/usr/bin/mkfifo", [fifo]);
	assert.equal(await imageContent(fifo), undefined, "a FIFO nobody writes to does not hold the runtime");
	fs.mkdirSync(path.join(d, "folder.png"));
	assert.equal(await imageContent(path.join(d, "folder.png")), undefined);
	fs.writeFileSync(path.join(d, "real.png"), Buffer.from(PNG, "base64"));
	assert.equal((await imageContent(path.join(d, "real.png")))?.type, "image");
});

test("a HEIC is shown only on a Mac: elsewhere imageContent resolves undefined without trying a conversion", async () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-heic-"));
	const heic = path.join(d, "photo.heic");
	fs.writeFileSync(heic, "not really a heic");
	assert.equal(await imageContent(heic, "linux"), undefined);
	assert.equal(await imageContent(heic, "other"), undefined);
});
