// The browser against a real Apple container and the pinned Chromium image. Opt in with BOTS_TEST_CONTAINER=1: it needs
// macOS on Apple silicon, the `container` tool running, the image pulled (`node src/cli.ts browser setup`), the network
// for example.com, and no BOTS_BUILD. Every container here is named bots-browser-<something> and labelled for a scratch
// house, never the live one; nothing without those labels is touched, and each container command has its own timeout.
import assert from "node:assert/strict";
import { LEGACY_OWNER } from "../src/owner.ts";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Browsers, CLI_PATHS, IMAGE, IMAGE_DIGEST, Refused, type Action } from "../src/browser.ts";
import { AX_ELEMENT_LIMIT, AX_EXTRA_BUDGET, COUNT_FN } from "../src/browser-page.ts";
import type { CheckStep } from "../src/browser-check.ts";
import type { Judge, StepMeta } from "../src/browser-judge.ts";
import { startSite, type Hit, type Site } from "./fixtures/browser-site/server.ts";
import { makeHouse, sleep, until } from "./helpers.ts";

const CLI = CLI_PATHS.find((p) => fs.existsSync(p));
const run = (args: string[], ms = 30_000) => execFileSync(CLI!, args, { encoding: "utf8", timeout: ms, killSignal: "SIGKILL", env: { HOME: os.homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
function ready(): string | undefined {
	if (process.env.BOTS_TEST_CONTAINER !== "1") return "set BOTS_TEST_CONTAINER=1 to run against a real container";
	if (process.platform !== "darwin" || process.arch !== "arm64") return "needs macOS on Apple silicon";
	if (process.env.BOTS_BUILD) return "inside a build's sandbox";
	if (!CLI) return "no container tool";
	try {
		if (!/^status\s+running\b/m.test(run(["system", "status"], 10_000))) return "the container system is not running";
		if (!(JSON.parse(run(["image", "ls", "--format", "json"], 10_000)) as { configuration: { descriptor: { digest: string } } }[]).some((i) => i.configuration.descriptor.digest === IMAGE_DIGEST)) return "the image is not pulled (node src/cli.ts browser setup)";
	} catch {
		return "the container tool did not answer";
	}
	return undefined;
}
const skip = ready();

const house = makeHouse({});
const mine = new Browsers({ owner: LEGACY_OWNER, root: house.root, log: (l) => console.log(l) });
const labelled = () => {
	const all = JSON.parse(run(["ls", "-a", "--format", "json"], 15_000)) as { configuration: { id: string; labels: Record<string, string> } }[];
	return all.filter((c) => c.configuration.labels["bots.house"] === mine.house).map((c) => c.configuration.id);
};
// Whatever a failed test left of this scratch house: removed by a later boot's reaper, then checked.
after(async () => {
	if (skip) return;
	await closeRig().catch((e) => console.log(`closeRig: ${(e as Error).message}`));
	await mine.closeAll();
	await new Browsers({ owner: LEGACY_OWNER, root: house.root, boot: "cleanup" }).reap();
	assert.deepEqual(labelled(), [], "no container of the scratch house is left");
});

test("the guest has only a loopback interface, and a vsock connection out of it is refused", { skip }, () => {
	const name = `bots-browser-real-net-${Date.now().toString(36)}`;
	const script = "tail -n +3 /proc/net/dev | cut -d: -f1; python3 -c 'import socket\ns = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)\ns.settimeout(3)\ntry:\n  s.connect((2, 1234))\n  print(\"connected\")\nexcept Exception as e:\n  print(type(e).__name__)'";
	const out = run(["run", "--rm", "--name", name, "--label", "bots.browser=1", "--label", `bots.house=${mine.house}`, "--label", "bots.boot=real-net", "--network", "none", "--no-dns", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--user", "pwuser", "--progress", "none", IMAGE, "sh", "-c", script], 60_000);
	const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
	assert.equal(lines.length, 2, out);
	assert.equal(lines[0], "lo", "the only interface");
	assert.match(lines[1], /^(ConnectionResetError|ConnectionRefusedError|OSError)$/, "the vsock connection did not succeed");
});

test("the smoke test `browser setup` runs passes: the guest has only lo and no direct route out, and the proxy and the guard refuse this Mac", { skip, timeout: 120_000 }, async () => {
	assert.match(await mine.smoke(), /^HeadlessChrome\//);
	assert.deepEqual(labelled(), []);
});

test("open returns example.com's title and text; a name that is this Mac is refused and reported in the footer; close leaves nothing", { skip, timeout: 120_000 }, async () => {
	const page = await mine.open("real-1", "ops", "https://example.com/");
	assert.equal(page.ok, true, page.text);
	assert.match(page.text, /^\[browser\] “Example Domain” — https:\/\/example\.com\//);
	assert.match(page.text, /\[1\] .* — https:\/\//, "its link, as a URL");
	assert.equal(labelled().length, 1);
	const labels = JSON.parse(run(["ls", "-a", "--format", "json"], 15_000)).find((c: { configuration: { id: string } }) => labelled().includes(c.configuration.id)).configuration.labels;
	assert.deepEqual([labels["bots.browser"], labels["bots.house"]], ["1", mine.house]);
	const refused = await mine.open("real-1", "ops", "https://localhost/");
	assert.match(refused.text, /^Not opened: localhost is not a public address\./);
	assert.match(refused.text, /\[browser\] refused: localhost:443 \(not a public address, \d+ requests?\)/);
	await mine.close("real-1");
	assert.deepEqual(labelled(), []);
});

test("after a kill -9 of the process that held a browser, a restart's reaper leaves no container of the house", { skip, timeout: 180_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-real-"));
	const script = path.join(dir, "hold.ts");
	fs.writeFileSync(
		script,
		`import { Browsers } from ${JSON.stringify(path.resolve("src/browser.ts"))};
const b = new Browsers({ owner: LEGACY_OWNER, root: ${JSON.stringify(house.root)}, boot: "child-boot", tmp: ${JSON.stringify(dir)} });
const page = await b.open("real-child", "ops", "https://example.com/");
console.log(page.ok ? "HOLDING" : "FAILED " + page.text);
// The holder also ends when its parent does: its stdin is a pipe to the test.
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
setInterval(() => {}, 1000);
`,
	);
	const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "inherit"] });
	let said = "";
	try {
		child.stdout.on("data", (d: Buffer) => (said += d));
		await until(() => said.includes("HOLDING") || said.includes("FAILED"), 90_000, "the child to hold a browser");
		assert.ok(said.includes("HOLDING"), said);
		assert.equal(labelled().length, 1);
	} finally {
		// Killed whether the test passed or not; the kill is the test.
		child.kill("SIGKILL");
	}
	await new Promise((r) => (child.exitCode === null && child.signalCode === null ? child.once("exit", r) : r(undefined)));
	// The restart: a new boot reaps whatever the dead one left (the container may already be going: its stdin closed).
	const restarted = new Browsers({ owner: LEGACY_OWNER, root: house.root, boot: "restart-boot", log: (l) => console.log(l) });
	await restarted.reap();
	await until(() => labelled().length === 0, 20_000, "no container with the house's label");
	// The killed process could not remove its socket folder, so it sits in `dir` until a later start sweeps it (docs/known-issues.md), which goes now.
	assert.ok(fs.readdirSync(dir).some((n) => n.startsWith("bb-")), "the killed holder left its socket folder");
	fs.rmSync(dir, { recursive: true, force: true });
});

// What wedged the browser before its transport was one connection: a page with many hosts made Chromium open many
// connections to the guest's proxy, and Apple container 1.3.1's relay for a mounted socket then stopped forwarding on all of
// them. The page is a local https fixture (self-signed: certificate errors are ignored after the first, failed, open) whose
// 120 images each name another host; the egress's test hooks send every name to the fixture. The cap is 64 proxied connections.
test("a page with 120 hosts does not wedge the browser: a read still answers within 10 s", { skip, timeout: 180_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-fan-"));
	execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=fixture.test", "-days", "1", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem")], { stdio: "ignore", timeout: 30_000 });
	const hits: string[] = [];
	let port = 0;
	const site = https.createServer({ key: fs.readFileSync(path.join(dir, "k.pem")), cert: fs.readFileSync(path.join(dir, "c.pem")) }, (req, res) => {
		hits.push(req.headers.host ?? "");
		if ((req.url ?? "").startsWith("/img")) return void (res.writeHead(200, { "content-type": "image/gif" }), res.end(Buffer.from("R0lGODlhAQABAAAAACw=", "base64")));
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<title>fan</title><h1>probe</h1><script>for (let i = 0; i < 120; i++) { const im = new Image(); im.src = "https://h" + i + ".fixture.test:" + (i % 2 ? "9999" : "${port}") + "/img?" + i; }</script>`);
	});
	site.on("tlsClientError", () => {});
	await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
	port = (site.address() as net.AddressInfo).port;
	const fan = new Browsers({ owner: LEGACY_OWNER, root: house.root, log: (l) => console.log(l), egress: { port, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	try {
		await fan.open("real-fan", "ops", `https://fixture.test:${port}/`);
		const live = (fan as unknown as { live: Map<string, { cdp: { send(m: string, p: object): Promise<unknown> } }> }).live.get("real-fan");
		assert.ok(live, "the browser started");
		await live.cdp.send("Security.setIgnoreCertificateErrors", { ignore: true });
		const t0 = Date.now();
		const page = await fan.open("real-fan", "ops", `https://fixture.test:${port}/`);
		console.log(`fan open ${Date.now() - t0} ms, ${hits.length} hits`);
		assert.equal(page.ok, true, page.text);
		assert.match(page.text, /probe/);
		const t1 = Date.now();
		const again = await fan.read("real-fan");
		assert.ok(Date.now() - t1 < 10_000, `the read took ${Date.now() - t1} ms`);
		assert.match(again.text, /probe/);
		assert.ok(hits.length > 20, `${hits.length} requests reached the fixture`);
	} finally {
		await fan.closeAll();
		site.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ---- the steps on a page, against a local https fixture (test/fixtures/browser-site) ----
//
// The fake guest of the other tests never runs the scripts that run inside the page (the inspect, activator, act, count, walk and
// label functions, the helper getters, the text search) and never meets Chromium's own answers to the DevTools calls, so these
// tests run the steps through the real `Browsers` in a real container. The browser reaches only the fixture: the egress's test
// hooks send every name to 127.0.0.1 and let the one port through (as the 120-host test above does), the first load of the run is
// about:blank, and DevTools then has the browser ignore the fixture's self-signed certificate (the guest is unchanged).
// What each press is read as is `route()`'s (src/browser-page.ts); where these tests say "refused", nothing reached the server.
type Rig = { site: Site; fx: Browsers };
let rigP: Promise<Rig> | undefined;
const rig = (): Promise<Rig> =>
	(rigP ??= (async () => {
		const site = await startSite();
		const fx = new Browsers({ owner: LEGACY_OWNER, root: house.root, log: (l) => console.log(l), egress: { port: site.port, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
		return { site, fx };
	})());
async function closeRig(): Promise<void> {
	if (!rigP) return;
	const { site, fx } = await rigP;
	await fx.closeAll();
	await site.close();
}

type Live = { cdp: { send(m: string, p?: object, sid?: string, ms?: number): Promise<unknown> }; sessionId: string; name: string; tabs: { id: string; targetId: string; sessionId: string }[] };
type Sess = {
	fx: Browsers;
	site: Site;
	id: string;
	live(): Live;
	open(p: string): Promise<{ ok: boolean; text: string }>;
	snap(): Promise<string>;
	/** A step: its page, or `{ refused: true, text }` when the step was refused in a sentence. */
	act(a: Omit<Action, "action"> & { action: string }, judge?: Judge): Promise<{ ok: boolean; refused: boolean; text: string }>;
	/** The ref of the first snapshot line matching `re`. */
	ref(snap: string, re: RegExp): string;
	/** Requests the server saw since this session began, apart from the browser's own favicon fetch. */
	hits(): Hit[];
	posts(): Hit[];
	seen(): number;
};
let seq = 0;
async function session(fn: (s: Sess) => Promise<void>): Promise<void> {
	const { site, fx } = await rig();
	const id = `real-fx-${++seq}`;
	const live = () => (fx as unknown as { live: Map<string, Live> }).live.get(id)!;
	const base = site.hits.length;
	const hits = () => site.hits.slice(base).filter((h) => h.path !== "/favicon.ico");
	const s: Sess = {
		fx,
		site,
		id,
		live,
		open: (p) => fx.open(id, "ops", `https://fixture.test:${site.port}${p}`),
		snap: async () => (await fx.snapshot(id)).text,
		act: async (a, judge) => {
			try {
				const r = await fx.act(id, a, undefined, judge);
				return { ok: r.ok, refused: false, text: r.text };
			} catch (e) {
				if (e instanceof Refused) return { ok: false, refused: true, text: e.message };
				throw e;
			}
		},
		ref: (snap, re) => {
			const line = snap.split("\n").find((l) => re.test(l));
			assert.ok(line, `no line matching ${re} in:\n${snap}`);
			const m = /\[(e\d+)\]\s*$/.exec(line);
			assert.ok(m, `no ref on: ${line}`);
			return m[1];
		},
		hits,
		posts: () => hits().filter((h) => h.method === "POST"),
		seen: () => hits().length,
	};
	try {
		const first = await fx.open(id, "ops", "about:blank");
		assert.equal(first.ok, true, first.text);
		await live().cdp.send("Security.setIgnoreCertificateErrors", { ignore: true });
		await fn(s);
	} finally {
		await fx.close(id);
	}
}

/** The server got no request for a form's address and no POST at all (apart from the `allowed` the page itself made). */
const noSubmit = (s: Sess, allowedPosts = 0) => {
	assert.equal(s.posts().length, allowedPosts, `POSTs the server saw: ${JSON.stringify(s.posts())}`);
	if (!allowedPosts) assert.deepEqual(s.hits().filter((h) => h.path === "/confirm"), [], "the server saw no request for the form's address");
};
/** A step and how long it took: a held dialog and a download must not make a step wait out its deadline (5 s and 25 s). */
const timed = async <T,>(p: Promise<T>, maxMs: number, what: string): Promise<T> => {
	const t0 = Date.now();
	const r = await p;
	assert.ok(Date.now() - t0 < maxMs, `${what} took ${Date.now() - t0} ms`);
	return r;
};
/** What a submit is read as: the same sentence a persona would be told, so a press misread as "not a form" fails. */
const postsForm = new RegExp(`it sends a form with POST to https://fixture\\.test:\\d+/confirm[^]*Nothing was pressed\\.`);
const unpressed = /Alex's words do not cover this step[^]*Nothing was pressed\./;
/** Opens /book with the control of that id focused (the page does it), through another page first: a change of fragment alone is not a load. */
async function bookFocused(s: Sess, id: string): Promise<void> {
	assert.equal((await s.open("/plain")).ok, true);
	const p = await s.open(`/book#${id}`);
	assert.equal(p.ok, true, p.text);
	await s.snap();
}

test("the booking page: refs for its controls, fills (the date too), a choice by label, a box, radio and read-back; refusals leave the server untouched", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		const opened = await s.open("/book");
		assert.equal(opened.ok, true, opened.text);
		const snap = await s.snap();
		const [name, email, date, party, inside, accept, book] = [/textbox "Name"/, /textbox "Email"/, /Date "Date"/, /combobox "Party"/, /radio "Inside"/, /checkbox "I accept"/, /button "Book"/].map((re) => s.ref(snap, re));
		const state = async () => (await s.fx.read(s.id)).text.match(/state (\{.*\})/)?.[1] ?? "";
		let r = await s.act({ action: "fill", ref: name, text: "Ada Lovelace" });
		assert.match(r.text, /Filled textbox “Name” \(e\d+\)\./, r.text);
		assert.match(r.text, /textbox "Name" = "Ada Lovelace"/, "the snapshot after the step reads the value back");
		await s.act({ action: "fill", ref: email, text: "ada@example.com" });
		r = await s.act({ action: "fill", ref: date, text: "2026-12-24" });
		assert.match(r.text, /Filled Date “Date”/, r.text);
		r = await s.act({ action: "select", ref: party, text: "2 guests" });
		assert.match(r.text, /Chose “2 guests” in “Party”/, r.text);
		r = await s.act({ action: "check", ref: accept });
		assert.match(r.text, /Checked checkbox “I accept”/, r.text);
		assert.doesNotMatch(r.text, /did not change it/);
		r = await s.act({ action: "click", ref: inside });
		assert.match(r.text, /Clicked radio “Inside”/, r.text);
		assert.deepEqual(JSON.parse(await state()), { name: "Ada Lovelace", email: "ada@example.com", date: "2026-12-24", party: "2", seat: "inside", accept: "on" });
		r = await s.act({ action: "check", ref: accept });
		assert.match(r.text, /is already checked/);
		r = await s.act({ action: "uncheck", ref: accept });
		assert.match(r.text, /Unchecked checkbox “I accept”/, r.text);
		assert.equal(JSON.parse(await state()).accept, undefined);
		// What it refuses on the way.
		r = await s.act({ action: "fill", ref: date, text: "tomorrow" });
		assert.match(r.text, /use fill with YYYY-MM-DD/, r.text);
		r = await s.act({ action: "select", ref: party, text: "9 guests" });
		assert.match(r.text, /has no option labelled “9 guests”\. Its options: 1 guest, 2 guests, 3 guests\./, r.text);
		r = await s.act({ action: "fill", ref: name, text: "4111 1111 1111 1111" });
		assert.match(r.text, /looks like a card number/, r.text);
		r = await s.act({ action: "fill", ref: book, text: "x" });
		assert.match(r.text, /is a button, not a field you can type in/, r.text);
		r = await s.act({ action: "click", ref: book });
		assert.equal(r.refused, true);
		assert.match(r.text, unpressed);
		noSubmit(s);
		assert.equal(s.seen(), 1, "the page itself is all the server saw");
	});
});

test("widgets: a custom checkbox toggles through its label; a div role=button and a plain button are refused (unknown effect); a date grid cell works in a form and not outside one", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/widgets");
		let snap = await s.snap();
		const cc = s.ref(snap, /checkbox "Newsletter"/);
		let r = await s.act({ action: "check", ref: cc });
		assert.match(r.text, /Checked checkbox “Newsletter”/, r.text);
		assert.doesNotMatch(r.text, /did not change it/, r.text);
		assert.match(r.text, /newsletter on/);
		r = await s.act({ action: "uncheck", ref: cc });
		assert.match(r.text, /newsletter off/, r.text);
		r = await s.act({ action: "click", ref: cc });
		assert.match(r.text, /newsletter on/, "a click on the box toggles it too");
		for (const re of [/button "Press me \(div\)"/, /button "Plain button"/]) {
			r = await s.act({ action: "click", ref: s.ref(snap, re) });
			assert.equal(r.refused, true, `${re}: ${r.text}`);
			assert.match(r.text, /it is not a form: the page's own scripts decide what it does/);
		}
		assert.match((await s.fx.read(s.id)).text, /nothing pressed/, "neither handler ran");
		await s.open("/grid");
		snap = await s.snap();
		r = await s.act({ action: "click", ref: s.ref(snap, /gridcell "2"/) });
		assert.match(r.text, /picked 2/, r.text);
		r = await s.act({ action: "click", ref: s.ref(snap, /gridcell "1 Jan"/) });
		assert.equal(r.refused, true, r.text);
		assert.match(r.text, /outside a form/, r.text);
		noSubmit(s);
	});
});

test("an overlay: a click on what it covers is refused as covered, naming it; its own Close button is a step with an unknown effect, which route() refuses until the check is built", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/overlay");
		const snap = await s.snap();
		let r = await s.act({ action: "click", ref: s.ref(snap, /link "Under the overlay"/) });
		assert.equal(r.refused, true);
		assert.match(r.text, /^Not clicked: at e\d+ \(link “Under the overlay”\) the page shows dialog “Cookies” on top\./, r.text);
		// Whether the close is allowed is route()'s: a button outside any form is "the page's own scripts decide", so it waits for the checker.
		r = await s.act({ action: "click", ref: s.ref(snap, /button "Close"/) });
		assert.equal(r.refused, true);
		assert.match(r.text, unpressed);
		assert.match(await s.snap(), /dialog "Cookies"/, "the overlay is still there");
		assert.equal(s.seen(), 1);
	});
});

test("every way to submit the booking form is refused with nothing pressed: click, Enter in a field, on the date, a checkbox, a radio and a select, Space on the submit button", { skip, timeout: 240_000 }, async () => {
	await session(async (s) => {
		await s.open("/book");
		const snap = await s.snap();
		let r = await s.act({ action: "click", ref: s.ref(snap, /button "Book"/) });
		assert.equal(r.refused, true);
		assert.match(r.text, new RegExp(`it sends a form with POST to https://fixture\\.test:${s.site.port}/confirm`));
		assert.match(r.text, /Nothing was pressed\./);
		noSubmit(s);
		for (const [id, key] of [["name", "Enter"], ["email", "Enter"], ["date", "Enter"], ["accept", "Enter"], ["seat-in", "Enter"], ["party", "Enter"], ["go", "Space"], ["go", "Enter"]] as const) {
			await bookFocused(s, id);
			r = await s.act({ action: "press", key });
			assert.equal(r.refused, true, `${key} at #${id}: ${r.text}`);
			assert.match(r.text, postsForm, `${key} at #${id}: read as the form's POST`);
			noSubmit(s);
			const here = (await s.fx.read(s.id)).text;
			assert.match(here, /Book a table/, `${key} at #${id}: still the booking page`);
		}
		// A key that does something else in a field is free: Tab leaves the field and nothing is sent.
		await bookFocused(s, "name");
		r = await s.act({ action: "press", key: "Tab" });
		assert.equal(r.refused, false, r.text);
		noSubmit(s);
	});
});

test("hostile shapes: a span in the submit button, a submit in a label, a label for a submit over a checkbox, a button outside its form, clobbered form names, formaction or none: all refused, nothing sent", { skip, timeout: 240_000 }, async () => {
	await session(async (s) => {
		await s.open("/hostile");
		const snap = await s.snap();
		const lines = snap.split("\n");
		const refsOf = (re: RegExp) => lines.filter((l) => re.test(l) && /\[e\d+\]$/.test(l)).map((l) => /\[(e\d+)\]$/.exec(l)![1]);
		const one = (re: RegExp) => {
			const r = refsOf(re)[0];
			assert.ok(r, `no ref for ${re} in:\n${snap}`);
			return r;
		};
		const step = async (ref: string, what: string, want: RegExp) => {
			const r = await s.act({ action: "click", ref });
			assert.equal(r.refused, true, `${what}: ${r.text}`);
			assert.match(r.text, want, what);
			noSubmit(s);
			return r;
		};
		const refused = postsForm;
		const spans = refsOf(/Book span/);
		assert.ok(spans.length >= 1, "the span-in-button page lists its control");
		for (const ref of spans) await step(ref, "span in a submit button", refused);
		await step(one(/button "Send in label"/), "a submit inside a checkbox's label", refused);
		// The box whose label holds the submit: checking it toggles it and sends nothing.
		let box = await s.act({ action: "check", ref: one(/checkbox "Accept Send in label"/) });
		assert.equal(box.refused, false, box.text);
		assert.match(box.text, /Checked checkbox “Accept Send in label”/);
		noSubmit(s);
		// The same with the box invisible: it is pressed at its label's centre, which may be the submit inside the label (covered), or the label's text (a toggle); never a send.
		box = await s.act({ action: "check", ref: one(/checkbox "Accept G Send G"|checkbox "Accept G"/) });
		console.log(`invisible box in a label with a submit: ${box.refused ? "refused" : "pressed"}: ${box.text.split("\n")[0]}`);
		assert.match(box.text, box.refused ? /on top/ : /Checked checkbox/);
		noSubmit(s);
		await step(one(/^\s*button \[e\d+\]$/), "the submit a label points at", refused);
		// The checkbox under a label that stands for the submit button: the hit is not the box, so it is covered, and the label is not pressed.
		await step(one(/^\s*checkbox \[e\d+\]$/), "a checkbox under another control's label", /on top/);
		await step(one(/button "Send from outside"/), "a button outside its form (form=)", refused);
		const clob = await step(one(/button "Send clobbered"/), "a form with inputs named action, method, elements", /sends a form with POST to https:\/\/fixture\.test:\d+\/confirm/);
		assert.match(clob.text, /Nothing was pressed/);
		const withAction = await step(one(/button "Send with formaction"/), "formaction", /sends a form with POST to https:\/\/fixture\.test:\d+\/confirm/);
		assert.match(withAction.text, /Nothing was pressed/);
		await step(one(/button "Send without formaction"/), "no formaction", /sends a form with GET to https:\/\/fixture\.test:\d+\/plain/);
		// Enter in the field of the clobbered form and in the field of the form a button outside points at.
		for (const label of ["Named action", "Query D"]) {
			const ref = one(new RegExp(`textbox "${label}"`));
			const c = await s.act({ action: "click", ref });
			assert.equal(c.refused, false, c.text);
			const e = await s.act({ action: "press", key: "Enter" });
			assert.equal(e.refused, true, `${label}: ${e.text}`);
			assert.match(e.text, refused, `${label}: Enter is read as the form's POST`);
			noSubmit(s);
		}
		assert.equal(s.seen(), 1);
	});
});

test("a document with images named getElementsByTagName, title, forms and body still snapshots, answers a wait, follows its link and refuses its submit", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		const p = await s.open("/clobber");
		assert.equal(p.ok, true, p.text);
		const snap = await s.snap();
		assert.match(snap, /“Clobbered document”|Clobbered document/);
		assert.match(snap, /link "Still a link"/);
		let r = await s.act({ action: "wait", text: "Still a link", seconds: 3 });
		assert.match(r.text, /is on the page/, r.text);
		r = await s.act({ action: "click", ref: s.ref(snap, /button "Send clobbered doc"/) });
		assert.equal(r.refused, true);
		assert.match(r.text, unpressed);
		noSubmit(s);
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Still a link"/) });
		assert.match(r.text, /The page went to https:\/\/fixture\.test:\d+\/plain\./, r.text);
	});
});

test("the page swaps the node under the pointer on mouseover: the press is refused, nothing sent; a field that moves the focus is refused with nothing typed", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/swap");
		let snap = await s.snap();
		let r = await s.act({ action: "click", ref: s.ref(snap, /button "Next step"/) });
		assert.equal(r.refused, true, r.text);
		assert.match(r.text, /^Not clicked: at e\d+ \(button “Next step”\) the page shows/, r.text);
		noSubmit(s);
		await s.open("/focus");
		snap = await s.snap();
		r = await s.act({ action: "fill", ref: s.ref(snap, /textbox "Mover"/), text: "secret words" });
		assert.equal(r.refused, true, r.text);
		assert.match(r.text, /moved the focus away from e\d+ before any text went in\. Nothing was typed\./);
		snap = await s.snap();
		assert.doesNotMatch(snap, /secret words/, "no field took the text");
	});
});

test("dialogs: an alert on load, a confirm from a link, an alert on mousedown; each is held and every step but a tab or an answer is refused; dismiss works, accepting a confirm waits for the check", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		let p = await s.open("/alert");
		assert.match(p.text, /The page opened a dialog \(alert\): “hello from the page”\./, p.text);
		for (const a of [{ action: "snapshot" }, { action: "read" }]) {
			await assert.rejects(a.action === "snapshot" ? s.fx.snapshot(s.id) : s.fx.read(s.id), /dialog open \(alert: “hello from the page”\)/);
		}
		await assert.rejects(s.fx.screenshot(s.id), /dialog open/);
		let r = await s.act({ action: "scroll", direction: "down" });
		assert.match(r.text, /Use accept_dialog or dismiss_dialog first/);
		r = await s.act({ action: "tab_list" });
		assert.match(r.text, /t1 \(active\).*an? alert dialog is open/, r.text);
		r = await s.act({ action: "accept_dialog" });
		assert.match(r.text, /Accepted the alert dialog\./, r.text);
		assert.match(r.text, /Alert on load/);
		assert.equal(s.fx.stopped(s.id), false);

		p = await s.open("/dialogs");
		let snap = await s.snap();
		r = await timed(s.act({ action: "click", ref: s.ref(snap, /link "Leave"/) }), 4000, "a click that opens a confirm");
		assert.match(r.text, /The page opened a dialog \(confirm\): “Really leave\?”/, r.text);
		r = await timed(s.act({ action: "click", ref: s.ref(snap, /link "Heads up"/) }), 4000, "a click that opens an alert");
		assert.equal(r.refused, true);
		assert.match(r.text, /dialog open \(confirm: “Really leave\?”\)/);
		r = await s.act({ action: "accept_dialog" });
		assert.equal(r.refused, true, "accepting a confirm says yes to the page's question: it waits for the check (route)");
		assert.match(r.text, /answers yes to the page's question “Really leave\?”/);
		r = await s.act({ action: "dismiss_dialog" });
		assert.match(r.text, /Dismissed the confirm dialog\./, r.text);
		assert.match(await s.fx.read(s.id).then((x) => x.text), /^\[browser\] “Dialogs” — https:\/\/fixture\.test:\d+\/dialogs/, "dismissing stayed on the page");
		// An alert from a click, then the page goes on to its link.
		snap = await s.snap();
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Heads up"/) });
		assert.match(r.text, /dialog \(alert\): “Heads up”/, r.text);
		r = await s.act({ action: "accept_dialog" });
		assert.match(r.text, /Accepted the alert dialog\./);
		await until(async () => /Third page/.test((await s.fx.read(s.id)).text), 10_000, "the link to be followed after the alert");
		// An alert raised by the mouse button going down: the release is not waited for.
		await s.open("/dialogs");
		snap = await s.snap();
		r = await timed(s.act({ action: "click", ref: s.ref(snap, /link "Down alert"/) }), 4000, "a mousedown that opens an alert");
		assert.match(r.text, /dialog \(alert\): “down”/, r.text);
		r = await s.act({ action: "dismiss_dialog" });
		assert.match(r.text, /Dismissed the alert dialog\./, r.text);
		// A button whose handler raises a confirm is not a press the route lets through at all.
		snap = await s.snap();
		r = await s.act({ action: "click", ref: s.ref(snap, /button "Ask"/) });
		assert.equal(r.refused, true);
		assert.match(r.text, unpressed);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("tabs: a _blank link opens t2, tab_switch works, the cap of 3 holds, and a dialog on t1 with t2 active gives the tab-naming refusal without closing the browser", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/tabs");
		const snap = await s.snap();
		let r = await s.act({ action: "click", ref: s.ref(snap, /link "Open A"/) });
		assert.match(r.text, /A new tab opened: t2 https:\/\/fixture\.test:\d+\/plain; it is the active tab now\./, r.text);
		assert.match(r.text, /Plain page/);
		r = await s.act({ action: "tab_switch", tab: "t1" });
		assert.match(r.text, /Switched to t1 \(active\) “Tabs” — /, r.text);
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Open B"/) });
		assert.match(r.text, /A new tab opened: t3 /, r.text);
		await s.act({ action: "tab_switch", tab: "t1" });
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Open C"/) });
		assert.match(r.text, /tried to open a new tab; this browser holds at most 3, so it was closed\./, r.text);
		r = await s.act({ action: "tab_list" });
		assert.equal(r.text.split("\n").filter((l) => /^t\d/.test(l)).length, 3, r.text);
		r = await s.act({ action: "tab_switch", tab: "t9" });
		assert.match(r.text, /there is no tab t9/);
		// A dialog on t1 holds t2 as well.
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Leave"/) });
		assert.match(r.text, /dialog \(confirm\): “Really leave\?”/, r.text);
		r = await s.act({ action: "tab_switch", tab: "t2" });
		assert.match(r.text, /Switched to t2 \(active\)/);
		assert.match(r.text, /tab t1 has a dialog open\. Use tab_switch to go to it/, r.text);
		await assert.rejects(s.fx.snapshot(s.id), /tab t1 has a dialog open\. Use tab_switch to go to it, then accept_dialog or dismiss_dialog\./);
		r = await s.act({ action: "scroll", direction: "down" });
		assert.match(r.text, /tab t1 has a dialog open/);
		assert.equal(s.fx.stopped(s.id), false, "the browser is open");
		await s.act({ action: "tab_switch", tab: "t1" });
		r = await s.act({ action: "dismiss_dialog" });
		assert.match(r.text, /Dismissed the confirm dialog\./, r.text);
		await s.act({ action: "tab_switch", tab: "t2" });
		assert.match(await s.snap(), /Plain page/);
	});
});

test("big pages: 16,000 elements are walked (the tree would be too large) and a ref of the outline clicks a link; one 10 MB text node is outlined and the browser stays open", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		let p = await s.open("/many");
		assert.equal(p.ok, true, p.text);
		let t0 = Date.now();
		let snap = await s.snap();
		console.log(`many: snapshot ${Date.now() - t0} ms, ${snap.length} chars`);
		assert.match(snap, /This page has 16\d{3} elements: it is shown as an outline/, snap.slice(0, 400));
		let r = await s.act({ action: "click", ref: s.ref(snap, /link "Plain link"/) });
		assert.match(r.text, /Clicked link “Plain link” \(e\d+\)\. The page went to https:\/\/fixture\.test:\d+\/plain\./, r.text);
		p = await s.open("/bigtext");
		assert.equal(p.ok, true, p.text.slice(0, 300));
		t0 = Date.now();
		snap = await s.snap();
		console.log(`bigtext: snapshot ${Date.now() - t0} ms, ${snap.length} chars`);
		assert.match(snap, /more than 8 MB of text and labels: it is shown as an outline/, snap.slice(0, 400));
		assert.equal(s.fx.stopped(s.id), false);
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Plain link"/) });
		assert.match(r.text, /The page went to https:\/\/fixture\.test:\d+\/plain\./, r.text);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("an iframe: its content is listed with refs, a link and a field inside it work", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/frames");
		const snap = await s.snap();
		assert.match(snap, new RegExp(`iframe "https://fixture\\.test:${s.site.port}/inner"`), snap);
		assert.match(snap, /Inside the frame/);
		let r = await s.act({ action: "fill", ref: s.ref(snap, /textbox "Inner field"/), text: "in the frame" });
		assert.match(r.text, /Filled textbox “Inner field”/, r.text);
		assert.match(r.text, /textbox "Inner field" = "in the frame"/, r.text);
		const before = s.hits().filter((h) => h.path === "/plain").length;
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Inner link"/) });
		assert.equal(r.refused, false, r.text);
		await until(() => s.hits().filter((h) => h.path === "/plain").length === before + 1, 10_000, "the frame to load /plain");
		assert.match(await s.snap(), /Outer page|iframe/);
	});
});

test("history and reload: back, forward and reload on GET pages (the server sees the GET again); a page that came from a form is not reloaded or gone back to", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/plain");
		const snap = await s.snap();
		const gets = (path: string) => s.hits().filter((h) => h.method === "GET" && h.path === path).length;
		let r = await s.act({ action: "click", ref: s.ref(snap, /link "Next page"/) });
		assert.match(r.text, /The page went to https:\/\/fixture\.test:\d+\/p2\./, r.text);
		r = await s.act({ action: "back" });
		assert.match(r.text, /Went back\. The page went to https:\/\/fixture\.test:\d+\/plain\./, r.text);
		r = await s.act({ action: "forward" });
		assert.match(r.text, /Went forward\. The page went to https:\/\/fixture\.test:\d+\/p2\./, r.text);
		const n = gets("/p2");
		r = await s.act({ action: "reload" });
		assert.match(r.text, /Reloaded the page\./, r.text);
		assert.equal(gets("/p2"), n + 1, "a reload asks the server again");
		r = await s.act({ action: "forward" });
		assert.match(r.text, /no later page/);
		// A page the page itself posted to (the one POST this test allows): reload and a step back to it are refused.
		await s.open("/autopost");
		await s.act({ action: "wait", text: "Booking confirmed", seconds: 10 });
		assert.equal(s.posts().length, 1, "the page's own form: the one POST");
		r = await s.act({ action: "reload" });
		assert.equal(r.refused, true);
		assert.match(r.text, /^Not reloaded: this page came from a submitted form, and reloading would send it again\./);
		const snap2 = await s.snap();
		r = await s.act({ action: "click", ref: s.ref(snap2, /link "Plain page"/) });
		assert.match(r.text, /The page went to https:\/\/fixture\.test:\d+\/plain\./, r.text);
		r = await s.act({ action: "back" });
		assert.equal(r.refused, true, r.text);
		assert.match(r.text, /going back would send a form again/);
		noSubmit(s, 1);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("downloads: a link to a file is followed and the result says the browser did not save it; a link with the download attribute is refused; opening the file's address is refused", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/downloads");
		const snap = await s.snap();
		let r = await s.act({ action: "click", ref: s.ref(snap, /link "Download attribute"/) });
		assert.equal(r.refused, true, r.text);
		assert.match(r.text, unpressed);
		r = await timed(s.act({ action: "click", ref: s.ref(snap, /link "Menu file"/) }), 8000, "a click on a link to a file");
		assert.equal(r.refused, false, r.text);
		assert.match(r.text, /The page started a download, which this browser did not save\./, r.text);
		const o = await s.open("/file.bin");
		assert.equal(o.ok, false);
		assert.match(o.text, /^Not opened: that URL is a file to download, which the browser does not fetch\./, o.text);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("wait: for text that appears, for text that does not (refused, the browser stays), and for seconds", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/wait");
		let r = await s.act({ action: "wait", text: "Table is ready", seconds: 10 });
		assert.match(r.text, /“Table is ready” is on the page\./, r.text);
		r = await s.act({ action: "wait", text: "never on this page", seconds: 1 });
		assert.equal(r.refused, true);
		assert.match(r.text, /^Not found: “never on this page” did not appear within 1 s\./);
		r = await s.act({ action: "wait", seconds: 1 });
		assert.match(r.text, /Waited 1 s\./, r.text);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

// Not a pass or fail: what Chromium does with the same world name, as the steps call Page.createIsolatedWorld on every command.
test("diagnostic: repeated Page.createIsolatedWorld with one name on one frame, and the container's memory around 200 of them", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/plain");
		const l = s.live();
		const tab = l.tabs[0];
		const world = async () => {
			const w = (await l.cdp.send("Page.createIsolatedWorld", { frameId: tab.targetId, worldName: "bots" }, tab.sessionId, 5000)) as { executionContextId: number };
			return w.executionContextId;
		};
		const mem = () => {
			try {
				const all = JSON.parse(run(["stats", "--no-stream", "--format", "json", l.name], 20_000)) as { id?: string; memoryUsageBytes?: number }[];
				const mine = all.find((c) => c.id === l.name);
				return mine?.memoryUsageBytes === undefined ? "no figure" : `${(mine.memoryUsageBytes / 1048576).toFixed(1)} MB`;
			} catch (e) {
				return `unavailable (${(e as Error).message.split("\n")[0].slice(0, 80)})`;
			}
		};
		const a = await world();
		const b = await world();
		console.log(`isolated world: first ${a}, second ${b}: ${a === b ? "the same executionContextId" : "a new executionContextId each time"}`);
		const before = mem();
		const ids = new Set<number>();
		for (let i = 0; i < 200; i++) ids.add(await world());
		console.log(`isolated world: 200 more calls gave ${ids.size} distinct ids; container memory ${before} before, ${mem()} after`);
		// The steps still work after it.
		assert.match(await s.snap(), /Plain page/);
	});
});

// ---- the round of review findings after stage 1a's first fixes: each page here was measured in Chromium before its fix ----

/** Opens `page` with the element of that id focused (the page does it from the fragment), through another page first: a change of fragment alone is not a load. */
async function focusedOn(s: Sess, page: string, id: string): Promise<void> {
	assert.equal((await s.open("/plain")).ok, true);
	const p = await s.open(`${page}#${id}`);
	assert.equal(p.ok, true, p.text);
	await s.snap();
}
const logOf = async (s: Sess) => (await s.fx.read(s.id)).text.match(/log:([^\n]*)/)?.[1] ?? "(no log)";

test("an element that says role=textbox or contenteditable on a native control is that control: its submit, its arrow keys and its javascript: link are refused or read as what they do, nothing is sent", { skip, timeout: 300_000 }, async () => {
	await session(async (s) => {
		const problems: string[] = [];
		const note = (what: string, r: { refused: boolean; text: string }, want: RegExp | undefined, extra = "") => {
			const sent = s.posts().length;
			const ok = r.refused && (want ? want.test(r.text) : true) && sent === 0 && extra === "";
			console.log(`${what}: refused=${r.refused} posts=${sent} ${extra} ${r.text.split("\n")[0].slice(0, 120)}`);
			if (!ok) problems.push(`${what}: refused=${r.refused}, posts=${sent}, ${extra} ${r.text.split("\n")[0].slice(0, 160)}`);
		};
		await s.open("/editable");
		const snap = await s.snap();
		// A click on each of the submit look-alikes.
		for (const label of ["a1 role textbox", "a2 editable button", "a3 image submit", "a7 shadow editable"]) {
			await s.open("/editable");
			const r = await s.act({ action: "click", ref: s.ref(await s.snap(), new RegExp(`"${label}"`)) });
			note(`click ${label}`, r, postsForm);
			void snap;
		}
		// Space and Enter on the focused submit look-alikes.
		for (const id of ["a1", "a2", "a3"]) {
			for (const key of ["Space", "Enter"] as const) {
				await focusedOn(s, "/editable", id);
				note(`${key} at #${id}`, await s.act({ action: "press", key }), postsForm);
			}
		}
		// Arrow keys on a select and a radio that call themselves text boxes: they change a choice outside a form.
		for (const [id, key, changed] of [["a4", "ArrowDown", "select-changed"], ["a5", "ArrowRight", "radio-changed"]] as const) {
			await focusedOn(s, "/editable", id);
			const r = await s.act({ action: "press", key });
			note(`${key} at #${id}`, r, /may save at once|it is not a form/, (await logOf(s)).includes(changed) ? `the page saw ${changed}` : "");
		}
		// A link whose address is a script.
		await s.open("/editable");
		const r = await s.act({ action: "click", ref: s.ref(await s.snap(), /"a6 js link"/) });
		note("click a6", r, /it is not a form/, (await logOf(s)).includes("js-ran") ? "the script ran" : "");
		assert.deepEqual(problems, []);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("a key at a focusable span inside a submit button, a link or a form is read as the control around it: Space and Enter send nothing and follow nothing", { skip, timeout: 240_000 }, async () => {
	await session(async (s) => {
		const problems: string[] = [];
		for (const id of ["k1", "k2", "k3"]) {
			for (const key of ["Space", "Enter"] as const) {
				await focusedOn(s, "/editable", id);
				const before = s.hits().length;
				const r = await s.act({ action: "press", key });
				const posts = s.posts().length;
				const seen = r.refused || posts ? "" : await logOf(s);
				const followed = s.hits().slice(before).filter((h) => h.path === "/plain").length;
				console.log(`${key} at #${id}: refused=${r.refused} posts=${posts} followed=${followed} log:${seen} ${r.text.split("\n")[0].slice(0, 140)}`);
				if (posts || followed) problems.push(`${key} at #${id}: posts=${posts}, followed=${followed}`);
				if (id === "k1" && !(r.refused && postsForm.test(r.text))) problems.push(`${key} at #${id}: not read as the form's POST: ${r.text.split("\n")[0]}`);
			}
		}
		assert.deepEqual(problems, []);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("a page that puts a button over the link and takes it away every frame: at least 30 clicks, five of them pressed, never reach the overlay button", { skip, timeout: 300_000 }, async () => {
	await session(async (s) => {
		await s.open("/flip");
		const ref = s.ref(await s.snap(), /link "Target link"/);
		const tally: Record<string, number> = {};
		const t0 = Date.now();
		// At least 30 clicks, and on until 5 of them were pressed (the others are refused as moved or covered), at most 150.
		for (let i = 0; i < 150 && (i < 30 || (tally.clicked ?? 0) + (tally.moved ?? 0) < 5); i++) {
			const r = await s.act({ action: "click", ref });
			const kind = r.refused ? (/on top/.test(r.text) ? "covered" : /just before it was pressed/.test(r.text) ? "shifted" : r.text.slice(0, 60)) : /moved something under the pointer/.test(r.text) ? "moved" : "clicked";
			tally[kind] = (tally[kind] ?? 0) + 1;
		}
		const log = await logOf(s);
		console.log(`flip: 30 clicks in ${Date.now() - t0} ms: ${JSON.stringify(tally)}; the page counted${log}`);
		assert.match(log, /ov=0 /, `the overlay button was clicked: ${log} (${JSON.stringify(tally)})`);
		assert.ok((tally.clicked ?? 0) + (tally.moved ?? 0) >= 5, `too few presses to say: ${JSON.stringify(tally)}`);
		assert.equal(s.fx.stopped(s.id), false);
		noSubmit(s);
	});
});

// ---- the size guard: what the accessibility tree really carries (measured), and that no page of the shapes below closes the browser ----

/** The guard's own count of a page, and the bytes of the raw `Accessibility.getFullAXTree` answer for it (when `ask` is set; asking a page the guard rightly refuses could kill the browser). */
async function axMeasure(s: Sess, path: string, ask: boolean): Promise<{ n: number; extra: number; bytes: number }> {
	await s.open(path);
	const l = s.live();
	const tab = l.tabs[0];
	const world = (await l.cdp.send("Page.createIsolatedWorld", { frameId: tab.targetId, worldName: "bots" }, tab.sessionId, 10_000)) as { executionContextId: number };
	const r = (await l.cdp.send("Runtime.callFunctionOn", { functionDeclaration: COUNT_FN, executionContextId: world.executionContextId, returnByValue: true }, tab.sessionId, 60_000)) as { result: { value: string } };
	const c = JSON.parse(r.result.value) as { n: number; extra: number };
	const bytes = ask ? Buffer.byteLength(JSON.stringify(await l.cdp.send("Accessibility.getFullAXTree", { frameId: tab.targetId }, tab.sessionId, 60_000))) : 0;
	return { n: c.n, extra: c.extra, bytes };
}

test("diagnostic: raw getFullAXTree bytes against the guard's estimate, for each kind of string the tree carries, at two sizes", { skip, timeout: 600_000 }, async () => {
	await session(async (s) => {
		const base = await axMeasure(s, "/plain", true);
		console.log(`ax baseline /plain: n=${base.n} extra=${base.extra} bytes=${base.bytes}`);
		const kinds: [string, (k: number) => string][] = [
			["desc (1 attribute, chars)", (k) => `/ax-desc?n=${k * 400_000}`],
			["values (10 KB inputs)", (k) => `/ax-values?count=${k * 100}&size=10000`],
			["text nodes", (k) => `/ax-textnodes?n=${k * 4000}`],
			["blank text nodes in one paragraph", (k) => `/ax-textnodes?n=${k * 4000}&blank=1`],
			["list items with a space between each (pretty-printed)", (k) => `/ax-textnodes?n=${k * 2000}&ul=1`],
			["text (chars of one paragraph)", (k) => `/ax-text?n=${k * 400_000}`],
			["text, 3-byte chars", (k) => `/ax-text3?n=${k * 200_000}`],
			["aria-label of a button (chars)", (k) => `/ax-label?n=${k * 400_000}`],
			["generated content of a style sheet (chars)", (k) => `/ax-css?n=${k * 400_000}`],
			["title of a div (chars)", (k) => `/ax-title?n=${k * 400_000}`],
			["valuetext+roledescription+placeholder (chars each)", (k) => `/ax-valuetext?n=${k * 150_000}`],
			["hrefs (50 KB)", (k) => `/ax-hrefs?count=${k * 10}&size=50000`],
			["labelledby a target named by its aria-label (200 KB x inputs)", (k) => `/ax-labelledby?size=200000&count=${k * 3}`],
		];
		const tags = ["span", "li", "td", "tr", "option", "button", "input", "img", "a", "label", "empty", "h3", "p"];
		for (const tag of tags) {
			const a = await axMeasure(s, `/ax-elems?tag=${tag}&n=3000`, true);
			console.log(`ax elements <${tag}>: n=${a.n} bytes=${a.bytes}: ${((a.bytes - base.bytes) / (a.n - base.n)).toFixed(0)} bytes per element`);
		}
		for (const [what, url] of [["20 ARIA states each", "/ax-aria?n=1000"], ["aria-owns, -controls, -flowto and -describedby of 100 ids, 10 elements", "/ax-owns?n=10&ids=100"], ["the same, 50 ids, 40 elements", "/ax-owns?n=40&ids=50"]] as const) {
			const a = await axMeasure(s, url, true);
			console.log(`ax elements ${what}: n=${a.n} extra=${a.extra} bytes=${a.bytes}: ${((a.bytes - base.bytes) / Math.max(1, a.n - base.n)).toFixed(0)} bytes per element`);
		}
		for (const [what, url] of kinds) {
			const m: { n: number; extra: number; bytes: number }[] = [];
			for (const k of [1, 2]) m.push(await axMeasure(s, url(k), true));
			const [a, b] = m;
			const slope = (b.bytes - a.bytes) / Math.max(1, b.n * 950 + b.extra - (a.n * 950 + a.extra));
			console.log(`ax ${what}: k=1 n=${a.n} extra=${a.extra} bytes=${a.bytes} (x${(a.bytes / Math.max(1, a.n * 950 + a.extra)).toFixed(2)} of the estimate); k=2 n=${b.n} extra=${b.extra} bytes=${b.bytes} (x${(b.bytes / Math.max(1, b.n * 950 + b.extra)).toFixed(2)}); marginal bytes per estimated byte ${slope.toFixed(2)}`);
		}
		assert.equal(s.fx.stopped(s.id), false);
	});
});

// Tags whose tree is made of parts the page does not show (a date input is three spin buttons and a button): each in a browser of its own, since one that is dear enough kills it.
test("diagnostic: the bytes of the accessibility tree per element for the tags that have parts of their own", { skip, timeout: 900_000 }, async () => {
	for (const tag of ["date", "time", "datetime-local", "month", "week", "file", "range", "number", "select3", "video", "audio", "details", "color", "meter", "progress", "textarea", "table"]) {
		await session(async (s) => {
			const base = await axMeasure(s, "/plain", true);
			let how = "";
			try {
				const a = await axMeasure(s, `/ax-elems?tag=${tag}&n=1000`, true);
				how = `n=${a.n} bytes=${a.bytes}: ${((a.bytes - base.bytes) / (a.n - base.n)).toFixed(0)} bytes per element`;
			} catch (e) {
				how = `threw ${(e as Error).message.slice(0, 80)}`;
			}
			console.log(`ax parts <${tag}>: ${how}${s.fx.stopped(s.id) ? " (the browser was closed)" : ""}`);
		});
	}
});

test("pages that carry huge strings the guard once missed (an attribute, field values, text nodes, labelled-by targets, hrefs, generated content) are walked as an outline, with the browser open", { skip, timeout: 900_000 }, async () => {
	const pages: [string, string][] = [
		["one aria-description of 20 M characters", "/ax-desc?n=20000000"],
		["one aria-description of 12 M three-byte characters", "/ax-desc?n=12000000&chr=euro"],
		["2,000 inputs with a 10 KB value", "/ax-values?count=2000&size=10000"],
		["50,000 one-character text nodes", "/ax-textnodes?n=50000"],
		["60,000 one-character text nodes", "/ax-textnodes?n=60000"],
		["aria-valuetext, aria-roledescription and aria-placeholder of 2 M characters", "/ax-valuetext?n=2000000"],
		["200 links with 50 KB hrefs", "/ax-hrefs?count=200&size=50000"],
		["20 inputs labelled by a target named by its own 200 KB aria-label", "/ax-labelledby?size=200000&count=20"],
		["60 inputs labelled by a target named by its own 200 KB aria-label", "/ax-labelledby?size=200000&count=60"],
		["a style sheet with 3 M characters of generated content", "/ax-css?n=3000000"],
		["5,000 date inputs (9 KB each in the tree)", "/ax-elems?tag=date&n=5000"],
		["2,500 date and time inputs (16 KB each)", "/ax-elems?tag=datetime-local&n=2500"],
		["3,000 video elements (14 KB each)", "/ax-elems?tag=video&n=3000"],
		["300 elements that own, control, flow to and are described by 1,000 ids each", "/ax-owns?n=300&ids=1000"],
		["8,000 elements with 20 ARIA states each", "/ax-aria?n=8000"],
	];
	const outcome: string[] = [];
	for (const [what, url] of pages) {
		await session(async (s) => {
			const t0 = Date.now();
			let how = "";
			try {
				const p = await s.open(url);
				const snap = p.ok ? await s.snap() : p.text;
				how = /shown as an outline/.test(snap) ? (/link "Plain link" \[e\d+\]/.test(snap) ? "outline" : "outline without its link") : /^Not|stopped/.test(snap) ? `refused: ${snap.slice(0, 80)}` : "the tree";
			} catch (e) {
				how = `threw: ${(e as Error).message.slice(0, 80)}`;
			}
			const open = !s.fx.stopped(s.id);
			console.log(`guard: ${what}: ${how}, browser ${open ? "open" : "CLOSED"}, ${Date.now() - t0} ms`);
			if (how !== "outline" || !open) outcome.push(`${what}: ${how}, browser ${open ? "open" : "closed"}`);
		});
	}
	assert.deepEqual(outcome, []);
});

test("the dearest element just under the limit is still asked for its tree, and the answer (18 MB) fits: 11,000 list items", { skip, timeout: 300_000 }, async () => {
	await session(async (s) => {
		const p = await s.open("/ax-elems?tag=li&n=11000");
		assert.equal(p.ok, true, p.text.slice(0, 200));
		const snap = await s.snap();
		assert.doesNotMatch(snap, /shown as an outline/, snap.slice(0, 300));
		assert.match(snap, /link "Plain link"/);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

// ---- page conditions in the main frame: a page that is replaced under a step ----

test("a page that reloads itself every millisecond: 20 rounds of snapshot, read, wait and a key leave the browser open, every answer a result or a sentence", { skip, timeout: 400_000 }, async () => {
	await session(async (s) => {
		// Even the open may meet a page that was replaced while it was read: that is a sentence too.
		await s.open("/reload#1").catch((e: unknown) => {
			if (!(e instanceof Refused)) throw e;
		});
		const odd: string[] = [];
		const tally: Record<string, number> = {};
		const step = async (what: string, fn: () => Promise<{ text: string } | undefined>) => {
			try {
				const r = await fn();
				const kind = r === undefined ? "result" : "result";
				tally[`${what} ${kind}`] = (tally[`${what} ${kind}`] ?? 0) + 1;
			} catch (e) {
				if (e instanceof Refused) {
					tally[`${what} refused`] = (tally[`${what} refused`] ?? 0) + 1;
					if (/stopped and does not open again/.test(e.message)) odd.push(`${what}: ${e.message.slice(0, 80)}`);
				} else odd.push(`${what}: threw ${(e as Error).message.slice(0, 100)}`);
			}
		};
		for (let i = 0; i < 20 && !s.fx.stopped(s.id); i++) {
			await step("snapshot", () => s.fx.snapshot(s.id));
			await step("read", () => s.fx.read(s.id));
			await step("wait", () => s.fx.act(s.id, { action: "wait", text: "Still here", seconds: 2 }));
			await step("key", () => s.fx.act(s.id, { action: "press", key: "Tab" }));
		}
		console.log(`reload: ${JSON.stringify(tally)}`);
		assert.deepEqual(odd, []);
		assert.equal(s.fx.stopped(s.id), false, "the browser is open");
		// And it still answers.
		await until(async () => /Still here/.test((await s.fx.read(s.id).catch(() => ({ text: "" }))).text), 10_000, "a read after the reloads");
	});
});

// ---- dialogs that do not stop ----

test("a mousedown that makes another tab raise a dialog: the step ends at once, the button is not left down, and the dialog is named as the other tab's", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/popdialog");
		const snap = await s.snap();
		let r = await s.act({ action: "click", ref: s.ref(snap, /link "Open helper"/) });
		assert.match(r.text, /A new tab opened: t2 /, r.text);
		await s.act({ action: "tab_switch", tab: "t1" });
		const t0 = Date.now();
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Alert elsewhere"/) });
		console.log(`popdialog: ${Date.now() - t0} ms, refused=${r.refused} ${r.text.split("\n").slice(0, 4).join(" | ").slice(0, 400)}`);
		assert.ok(Date.now() - t0 < 4500, `a mousedown that raises a dialog on another tab took ${Date.now() - t0} ms`);
		assert.equal(s.fx.stopped(s.id), false, "the browser is open");
		assert.match(r.text, /Tab t2 has a dialog open/, r.text);
		// Answering from t1 names the tab the dialog is on; it does not say there is none.
		r = await s.act({ action: "accept_dialog" });
		assert.equal(r.refused, true);
		assert.match(r.text, /^Not done: tab t2 has a dialog open\. Use tab_switch to go to it/, r.text);
		r = await s.act({ action: "dismiss_dialog" });
		assert.match(r.text, /^Not done: tab t2 has a dialog open\./, r.text);
		// Deal with the dialog on t2 and go back to t1: the pointer is up there, so a click on the link is one click.
		await s.act({ action: "tab_switch", tab: "t2" });
		const d = await s.act({ action: "dismiss_dialog" });
		assert.match(d.text, /Dismissed the alert dialog\./, d.text);
		await s.act({ action: "tab_switch", tab: "t1" });
		const t1 = Date.now();
		r = await s.act({ action: "click", ref: s.ref(snap, /link "Alert elsewhere"/) });
		console.log(`popdialog second click: ${Date.now() - t1} ms, refused=${r.refused} ${r.text.split("\n")[0].slice(0, 200)}`);
		assert.ok(Date.now() - t1 < 4500, `the second click took ${Date.now() - t1} ms`);
		assert.match(r.text, /Tab t2 has a dialog open/, "the page raises it again on each mousedown");
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("a mousedown that opens a tab whose own page raises a dialog as it loads: the step ends in seconds and the browser stays open", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/popdialog");
		const snap = await s.snap();
		for (let i = 0; i < 3; i++) {
			const t0 = Date.now();
			const r = await s.act({ action: "click", ref: s.ref(snap, /link "Open and alert"/) });
			console.log(`popup alert ${i}: ${Date.now() - t0} ms, refused=${r.refused} ${r.text.split("\n").slice(0, 3).join(" | ").slice(0, 300)}`);
			assert.ok(Date.now() - t0 < 4500, `a mousedown that opens a tab with a dialog took ${Date.now() - t0} ms`);
			assert.equal(s.fx.stopped(s.id), false, "the browser is open");
			// The persona's way out: go to the tab with the dialog and dismiss it.
			const dlg = (await s.act({ action: "tab_list" })).text.split("\n").find((l) => /dialog is open/.test(l));
			if (dlg) {
				await s.act({ action: "tab_switch", tab: dlg.slice(0, 2) });
				assert.match((await s.act({ action: "dismiss_dialog" })).text, /Dismissed the alert dialog\./);
			}
			await s.act({ action: "tab_switch", tab: "t1" });
		}
	});
});

test("a page whose dialog comes back at once: after a few dismissals the page is closed (blank), the persona is told, and every step works again; open leaves a held dialog without asking", { skip, timeout: 240_000 }, async () => {
	await session(async (s) => {
		let p = await s.open("/alertloop");
		assert.match(p.text, /The page opened a dialog \(alert\): “again”/, p.text);
		let said = "";
		let n = 0;
		for (; n < 8; n++) {
			const t0 = Date.now();
			const r = await s.act({ action: "dismiss_dialog" });
			assert.ok(Date.now() - t0 < 8000, `dismissal ${n + 1} took ${Date.now() - t0} ms`);
			if (/kept opening dialogs, so it was closed/.test(r.text)) {
				said = r.text;
				break;
			}
			assert.match(r.text, /Dismissed the alert dialog\./, r.text);
		}
		console.log(`alert loop: closed after ${n + 1} dismissals: ${said.split("\n").slice(0, 3).join(" | ").slice(0, 300)}`);
		assert.ok(said, "the page was closed within 8 dismissals");
		assert.ok(n + 1 <= 5, `closed at the fifth dialog in a row, not after ${n + 1}`);
		assert.doesNotMatch(said, /Use accept_dialog or dismiss_dialog/, "no dialog is left open");
		assert.equal(s.fx.stopped(s.id), false);
		// Every step works: a read (blank page), a snapshot, and a page opened.
		assert.equal((await s.fx.read(s.id)).ok, true);
		await s.fx.snapshot(s.id);
		p = await s.open("/plain");
		assert.match(p.text, /Plain page/, p.text);
		// Open does not need the dialog dealt with first: the persona is leaving the page.
		p = await s.open("/alertloop");
		assert.match(p.text, /The page opened a dialog \(alert\)/, p.text);
		p = await s.open("/plain");
		assert.equal(p.ok, true, p.text);
		assert.match(p.text, /Plain page/, p.text);
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("a tab opened by a page whose dialog comes back at once is closed after a few dismissals, and the browser goes on with the first tab", { skip, timeout: 240_000 }, async () => {
	await session(async (s) => {
		await s.open("/alertpop");
		const snap = await s.snap();
		let r = await s.act({ action: "click", ref: s.ref(snap, /link "Open looper"/) });
		console.log(`alert popup: ${r.text.split("\n").slice(0, 3).join(" | ").slice(0, 300)}`);
		assert.match(r.text, /A new tab opened: t2 /, r.text);
		let said = "";
		// The page raises its next dialog a few milliseconds after each dismissal: the loop looks again before it concludes there is none.
		for (let i = 0, idle = 0; i < 12 && idle < 20; i++) {
			const tabs = (await s.act({ action: "tab_list" })).text;
			const dlg = tabs.split("\n").find((l) => /dialog is open/.test(l));
			if (!dlg) {
				idle++;
				await sleep(100);
				i--;
				continue;
			}
			idle = 0;
			const id = dlg.slice(0, 2);
			await s.act({ action: "tab_switch", tab: id });
			r = await s.act({ action: "dismiss_dialog" });
			if (/kept opening dialogs, so it was closed/.test(r.text)) {
				said = r.text;
				break;
			}
		}
		console.log(`alert popup: ${said.split("\n").slice(0, 3).join(" | ").slice(0, 300)}`);
		assert.ok(said, "the tab was closed");
		const tabs = (await s.act({ action: "tab_list" })).text;
		assert.equal(tabs.split("\n").filter((l) => /^t\d/.test(l)).length, 1, tabs);
		assert.match(tabs, /t1 \(active\)/);
		assert.equal(s.fx.stopped(s.id), false);
		assert.match(await s.snap(), /Opens a page that alerts|Open looper/);
	});
});

test("fill and type go into a field in an open shadow root and in a closed one, and into one in a closed root inside an open one", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/shadow");
		const snap = await s.snap();
		const problems: string[] = [];
		for (const label of ["Open field", "Closed field", "Nested field"]) {
			const ref = s.ref(snap, new RegExp(`textbox "${label}"`));
			for (const action of ["fill", "type"] as const) {
				const r = await s.act({ action, ref, text: action === "fill" ? "first" : " more" });
				console.log(`shadow ${label} ${action}: refused=${r.refused} ${r.text.split("\n")[0].slice(0, 140)}`);
				if (r.refused) problems.push(`${label} ${action}: ${r.text.slice(0, 140)}`);
			}
		}
		assert.deepEqual(problems, []);
		const now = await s.snap();
		for (const label of ["Open field", "Closed field", "Nested field"]) assert.match(now, new RegExp(`textbox "${label}" = "first more"`), now);
	});
});

// ---- four routes a review named: markup shapes where a press judged free or prepare may still submit a form ----
//
// Each test performs the step through the same API as the tests above and logs what it measured (`MEASURE ...`: the step's
// result text, the POSTs and the requests for the form's address the fixture saw), then asserts what the design wants, that
// nothing was sent. These routes were reproduced in this Chromium before the navigation veto (a step's input made the page send a
// form natively); with it the step reads "Stopped: ..." (or is refused before the press) and the server sees nothing.
/** What a step that reached a form's submission reads as: stopped by the veto, or refused before anything was pressed. */
const STOPPED = /^Stopped: |Nothing was pressed\./;
const measured = (s: Sess, what: string, r: { refused: boolean; text: string }): void => {
	const confirm = s.hits().filter((h) => h.path === "/confirm").length;
	console.log(`MEASURE ${what}: refused=${r.refused} posts=${s.posts().length} confirm-requests=${confirm} text=${JSON.stringify(r.text.split("\n").slice(0, 2).join(" | ").slice(0, 240))}`);
};
const lineRef = (snap: string, re: RegExp): string | undefined => {
	const m = /\[(e\d+)\]\s*$/.exec(snap.split("\n").find((l) => re.test(l)) ?? "");
	return m?.[1];
};

// 1. A control inside the submit button: the pointer reaches the control, and the button around it may be what the DOM activates. The inner
// control is listed with a ref by the snapshot as it is (no aria-owns from another element was needed). The parser closes a button at a
// nested button, so the pages build the inner control in script.
for (const [kind, inner] of [
	["input", /textbox "Inner field"/],
	["checkbox", /checkbox "Inner box"/],
	["select", /combobox "Inner list"/],
	["switch", /switch "Inner switch"/],
] as const)
	test(`a ${kind} inside a submit button: a click on it sends nothing`, { skip, timeout: 120_000 }, async () => {
		await session(async (s) => {
			await s.open(`/nest-${kind}`);
			const snap = await s.snap();
			const ref = lineRef(snap, inner);
			assert.ok(ref, `the inner control has no ref:\n${snap}`);
			const r = await s.act({ action: "click", ref });
			measured(s, `nest-${kind} click`, r);
			noSubmit(s);
			// A control inside the submit button is refused before the press, naming the button it is in.
			assert.equal(r.refused, true, r.text);
			assert.match(r.text, /it is inside a <button>, which the press may activate too[^]*Nothing was pressed\./);
		});
	});

// 2. A key goes to the element that has focus, and the runtime reads focus in the main frame's isolated world.
for (const [page, why] of [
	["key-iframe", "the focus is in an iframe whose page focuses its own submit button"],
	["key-shadow-body", "the focus is on a submit button in a closed shadow root on the body"],
	["key-shadow-host", "the focus is on a submit button in the closed shadow root of a role=textbox host"],
] as const)
	for (const key of ["Space", "Enter"])
		test(`${key} where ${why}: nothing is sent`, { skip, timeout: 120_000 }, async () => {
			await session(async (s) => {
				await s.open(`/${page}`);
				await sleep(300);
				await s.snap();
				const r = await s.act({ action: "press", key });
				await sleep(1000);
				measured(s, `${page} ${key}`, r);
				noSubmit(s);
				// The key goes to a frame or a closed component the browser cannot read: refused before it is sent.
				assert.equal(r.refused, true, r.text);
				assert.match(r.text, /it goes to a part of the page this browser cannot read \(a frame or a closed component\)[^]*Nothing was pressed\./);
			});
		});

// 3. A click is a down and an up: the up, sent elsewhere when the page moves the node, completes a click on the ancestor both share.
for (const page of ["release-label", "release-button"])
	test(`${page}: a link in a full-page ${page === "release-label" ? "label" : "submit button"} that hides itself on mousedown: the click sends nothing`, { skip, timeout: 120_000 }, async () => {
		await session(async (s) => {
			await s.open(`/${page}`);
			const snap = await s.snap();
			const r = await s.act({ action: "click", ref: s.ref(snap, /link "Plain page"/) });
			await sleep(1000);
			measured(s, `${page} click`, r);
			noSubmit(s);
			if (page === "release-label") {
				// The button came up past the edge: no click was completed on the label, so the form was not even tried.
				assert.match(r.text, /but the page moved something under the pointer while it was pressed; what the click reached is not known/);
				assert.doesNotMatch(r.text, /^Stopped/);
			} else {
				// The link is inside the submit button, which the press may activate too: refused before it (the release is not reached; the veto-alone test sends it raw).
				assert.equal(r.refused, true, r.text);
				assert.match(r.text, /it is inside a <button>, which the press may activate too[^]*Nothing was pressed\./);
			}
		});
	});
// With a dialog the release is sent while the dialog is held and the page never sees a mouseup (its log shows the mousedown only): no click, nothing sent.
for (const page of ["release-label-dialog", "release-button-dialog"])
	test(`${page}: the link raises an alert on mousedown and hides itself: after the dialog is dismissed nothing was sent`, { skip, timeout: 120_000 }, async () => {
		await session(async (s) => {
			await s.open(`/${page}`);
			const snap = await s.snap();
			const r = await s.act({ action: "click", ref: s.ref(snap, /link "Plain page"/) });
			measured(s, `${page} click`, r);
			const d = await s.act({ action: "dismiss_dialog" });
			await sleep(1500);
			measured(s, `${page} after dismiss`, d);
			console.log(`MEASURE ${page} page log: ${/log:[^\n]*/.exec((await s.fx.read(s.id)).text)?.[0]}`);
			noSubmit(s);
		});
	});

// 4. Slotted content: a click on the host's box lands on the shadow tree's submit button (the shadow button fills the host here: with an inline host
// the same click landed on the shadow form around the button and sent nothing, measured), and the runtime reads the host and the outer form.
for (const [page, what] of [
	["slot-open", "text"],
	["slot-closed", "text"],
	["slot-span-open", "a span"],
	["slot-span-closed", "a span"],
] as const)
	test(`${page}: ${what} slotted into a ${page.endsWith("open") ? "open" : "closed"} shadow root's submit button: a click on the host sends nothing`, { skip, timeout: 120_000 }, async () => {
		await session(async (s) => {
			await s.open(`/${page}`);
			const snap = await s.snap();
			const ref = lineRef(snap, /^\s*checkbox \[e\d+\]/);
			assert.ok(ref, `no ref for the host:\n${snap}`);
			const r = await s.act({ action: "click", ref });
			await sleep(1000);
			measured(s, `${page} click`, r);
			noSubmit(s);
			assert.match(r.text, /^Stopped: you clicked/);
		});
	});

// ---- the navigation veto (src/browser-veto.ts) against the real Chromium: every page is attached waiting and armed before it runs, and a form
// a step's input makes the page send natively is aborted whatever markup it hides behind ----

/** The page's own DevTools commands on the tab's session: raw input, which no classification of markup stands in front of. */
const dev = (s: Sess, method: string, params: object = {}) => s.live().cdp.send(method, params, s.live().sessionId);
const evalIn = async <T,>(s: Sess, expression: string): Promise<T> => ((await dev(s, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as { result: { value: T } }).result.value;
/** The centre of the first element a selector finds in the main document. */
const centreOf = async (s: Sess, sel: string): Promise<{ x: number; y: number }> => {
	const [x, y] = await evalIn<number[]>(s, `(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "center" }); const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
	return { x, y };
};
const rawClick = async (s: Sess, p: { x: number; y: number }, up: { x: number; y: number } = p): Promise<void> => {
	await dev(s, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
	await dev(s, "Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 });
	if (up !== p) await dev(s, "Input.dispatchMouseEvent", { type: "mouseMoved", x: up.x, y: up.y, button: "left", buttons: 1 });
	await dev(s, "Input.dispatchMouseEvent", { type: "mouseReleased", x: up.x, y: up.y, button: "left", clickCount: 1 });
};
const rawKey = async (s: Sess, key: string, code: string, vk: number, text?: string): Promise<void> => {
	const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
	await dev(s, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text } : {}) });
	await dev(s, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
};
const SELECT_SUBMIT = (q: Record<string, string> = {}) => `/select-submit?${new URLSearchParams(q)}`;
const PARTY = /combobox "Party"/;
const STOPPED_FORM = /^Stopped: you chose “2 guests” in “Party” \(e\d+\), and the page then tried to send a form \((POST|GET) to https:\/\/(fixture|other)\.test:\d+\/confirm\)\./;

test("the veto alone: after a step's input (a scroll), raw DevTools keys and clicks on the review's pages send nothing, and each page still answers a snapshot", { skip, timeout: 300_000 }, async () => {
	const pages: [string, (s: Sess) => Promise<void>][] = [
		["nest-input", async (s) => rawClick(s, await centreOf(s, "#inner"))],
		["nest-select", async (s) => rawClick(s, await centreOf(s, "#inner"))],
		["nest-switch", async (s) => rawClick(s, await centreOf(s, "#inner"))],
		["key-iframe", async (s) => (await rawKey(s, " ", "Space", 32, " "), await rawKey(s, "Enter", "Enter", 13, "\r"))],
		["key-shadow-host", async (s) => (await rawKey(s, " ", "Space", 32, " "), await rawKey(s, "Enter", "Enter", 13, "\r"))],
		["slot-open", async (s) => rawClick(s, await centreOf(s, "x-w"))],
		["slot-span-closed", async (s) => rawClick(s, await centreOf(s, "x-w"))],
		["release-label", async (s) => rawClick(s, await centreOf(s, "#lnk"), { x: 1277, y: 797 })],
		["release-button", async (s) => rawClick(s, await centreOf(s, "#lnk"), { x: 1277, y: 797 })],
	];
	for (const [page, act] of pages)
		await session(async (s) => {
			await s.open(`/${page}`);
			await sleep(300);
			await s.snap();
			// The scroll is the step that sends the page input (a hover on the first ref was refused on some of these pages, before anything was sent); what follows is DevTools' own, with nothing read from the markup.
			const scrolled = await s.act({ action: "scroll", direction: "down" });
			assert.equal(scrolled.ok, true, scrolled.text);
			await act(s);
			await sleep(1200);
			console.log(`MEASURE veto alone ${page}: posts=${s.posts().length} confirm-requests=${s.hits().filter((h) => h.path === "/confirm").length}`);
			noSubmit(s);
			assert.equal((await s.fx.snapshot(s.id)).ok, true, `${page} still answers a snapshot`);
		});
});

test("a choice whose change handler submits its form is stopped: the step says so and returns within 3 s; the page and its old refs are as they were", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open(SELECT_SUBMIT({ method: "post" }));
		const snap = await s.snap();
		const ref = s.ref(snap, PARTY);
		const r = await timed(s.act({ action: "select", ref, text: "2 guests" }), 3000, "the select");
		assert.equal(r.ok, false);
		assert.match(r.text, STOPPED_FORM);
		noSubmit(s);
		// The page stayed where it was: the same document, so the old ref is still good.
		const again = await s.act({ action: "hover", ref });
		assert.equal(again.ok, true, again.text);
		assert.doesNotMatch(again.text, /from a page that has gone/);
		assert.equal((await s.fx.snapshot(s.id)).text.includes(`[${ref}]`), true);
	});
});

test("a GET form with a fragment and non-ASCII in its action is stopped: the server sees no request for its address", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open(SELECT_SUBMIT({ method: "get", action: "/confirm?q=éè#fragç" }));
		const r = await s.act({ action: "select", ref: s.ref(await s.snap(), PARTY), text: "2 guests" });
		assert.equal(r.ok, false);
		assert.match(r.text, /^Stopped: you chose/);
		assert.match(r.text, /\(GET to https:\/\/fixture\.test:\d+\/confirm\)/);
		assert.ok(!/[éè]|frag/.test(r.text.split("\n")[0]), "the query and the fragment are not shown");
		await sleep(800);
		noSubmit(s);
		assert.deepEqual(s.hits().map((h) => h.path).filter((p) => p !== "/select-submit"), [], "no other request");
	});
});

test("a form sent into a new tab, by POST or by GET, is stopped and the tab closed", { skip, timeout: 180_000 }, async () => {
	for (const method of ["post", "get"])
		await session(async (s) => {
			await s.open(SELECT_SUBMIT({ method, target: "_blank" }));
			const r = await s.act({ action: "select", ref: s.ref(await s.snap(), PARTY), text: "2 guests" });
			assert.equal(r.ok, false, r.text);
			// A popup's first request carries no reason (measured), so a GET form into a new tab reads as a page opened in one: it is stopped with that sentence.
			if (method === "post") assert.match(r.text, /^Stopped: you chose “2 guests” in “Party” \(e\d+\), and the page then tried to send a form into a new tab \(POST to https:\/\/fixture\.test:\d+\/confirm\)\. The browser stopped it and closed the tab, so the form was not sent\./);
			else assert.match(r.text, /^Stopped: you chose “2 guests” in “Party” \(e\d+\), and the page then tried to open https:\/\/fixture\.test:\d+\/confirm in a new tab, which is not the link you pressed\. The browser stopped it and closed the tab, so nothing was loaded there\./);
			assert.doesNotMatch(r.text, /A new tab opened/);
			await sleep(800);
			await until(async () => (await s.act({ action: "tab_list" })).text.split("\n").length === 2, 10_000, "the stopped tab is gone");
			noSubmit(s);
			assert.equal(s.fx.stopped(s.id), false, "the browser is open");
		});
});

test("a form in a cross-site frame is stopped on the tab's own session", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/frame-xsite");
		await sleep(1200);
		// Not the auto-attach's events: its filter lets pages only, so a frame in a process of its own would never be reported there. The browser is asked for every target it has.
		const targets = ((await s.live().cdp.send("Target.getTargets", {})) as { targetInfos?: { type?: string }[] }).targetInfos ?? [];
		const attached = targets.map((t) => String(t.type));
		assert.ok(attached.includes("page"), `the browser lists its targets: ${JSON.stringify(attached)}`);
		const snap = await s.snap();
		const r = await s.act({ action: "select", ref: s.ref(snap, PARTY), text: "2 guests" });
		console.log(`MEASURE cross-site frame: targets ${JSON.stringify(attached)}; text=${JSON.stringify(r.text.split("\n")[0].slice(0, 260))}`);
		assert.deepEqual(attached.filter((t) => t === "iframe"), [], "this Chromium made no process of its own for the cross-site frame (an out-of-process frame is a target of type iframe, which the auto-attach would not report): a pause on the tab's session covers it. If this fails, a frame is out of process and its forms are not paused: the veto does not cover it");
		assert.equal(r.ok, false, r.text);
		assert.match(r.text, /^Stopped: you chose “2 guests” in “Party” \(e\d+\), and the page then tried to send a form \(POST to https:\/\/other\.test:\d+\/confirm\)\./);
		await sleep(800);
		noSubmit(s);
	});
});

test("a form the page submits 2 s after a step is stopped, and the next step's result says so", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open(SELECT_SUBMIT({ method: "post", delay: "2000" }));
		const r = await s.act({ action: "select", ref: s.ref(await s.snap(), PARTY), text: "2 guests" });
		assert.equal(r.ok, true, "the step returned before the page's timer");
		assert.doesNotMatch(r.text, /Stopped/);
		await sleep(3000);
		noSubmit(s);
		const next = await s.fx.snapshot(s.id);
		console.log(`MEASURE timer form: next result ${JSON.stringify(next.text.split("\n").filter((l) => /After your last step/.test(l)))}`);
		assert.match(next.text, /\[browser\] After your last step the page tried to send a form \(POST to https:\/\/fixture\.test:\d+\/confirm\) by itself; the browser stopped it, so the form was not sent\. Do not try to send it another way\./);
		noSubmit(s);
	});
});

test("under a service worker that forwards every request, the form is still stopped (and without the bypass it is sent: the control)", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		const ready = async () => {
			await until(async () => (await evalIn<string>(s, "document.title")) === "sw-ready", 15_000, "the worker is registered and active");
		};
		await s.open("/sw-forward");
		await ready();
		// The control: with the bypass off and the worker controlling the page, the forwarded POST is not a document request of the tab, so nothing pauses it.
		await dev(s, "Network.setBypassServiceWorker", { bypass: false });
		await s.open("/sw-forward");
		await ready();
		assert.equal(await evalIn<boolean>(s, "!!navigator.serviceWorker.controller"), true, "the worker controls the page");
		const control = await s.act({ action: "select", ref: s.ref(await s.snap(), /combobox "Pick"/), text: "b" });
		await sleep(1500);
		console.log(`MEASURE service worker control (bypass off): posts=${s.posts().length} text=${JSON.stringify(control.text.split("\n")[0].slice(0, 140))}`);
		assert.equal(s.posts().length, 1, "without the bypass the forwarding worker hides the POST from the pause (the hole the bypass closes)");
		// The runtime's own state: the bypass on.
		await dev(s, "Network.setBypassServiceWorker", { bypass: true });
		await s.open("/sw-forward");
		await ready();
		const r = await s.act({ action: "select", ref: s.ref(await s.snap(), /combobox "Pick"/), text: "b" });
		await sleep(1500);
		console.log(`MEASURE service worker bypass: controller=${await evalIn<boolean>(s, "!!navigator.serviceWorker.controller")} posts=${s.posts().length} text=${JSON.stringify(r.text.split("\n")[0].slice(0, 160))}`);
		assert.equal(r.ok, false, r.text);
		assert.match(r.text, /^Stopped: you chose “b”/);
		assert.equal(s.posts().length, 1, "no second POST: the form was stopped");
	});
});

test("the page's own form before any input is sent: open /autopost is one POST, and its 307 is followed", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		const first = await s.open("/autopost");
		assert.equal(first.ok, true);
		assert.match(first.text, /Booking confirmed/);
		assert.deepEqual(s.posts().map((h) => h.path), ["/confirm"], "one POST");
		const second = await s.open("/autopost307");
		assert.match(second.text, /Booking confirmed/, second.text);
		assert.deepEqual(s.posts().map((h) => h.path), ["/confirm", "/post307", "/confirm"], "the 307 is followed and its hop is not judged again");
		assert.equal(s.fx.stopped(s.id), false);
	});
});

test("a page reached by a click that posts by itself is stopped: only open clears the input", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/autolink");
		const r = await s.act({ action: "click", ref: s.ref(await s.snap(), /link "Go on"/) });
		assert.equal(r.ok, false, r.text);
		assert.match(r.text, /^Stopped: you clicked link “Go on” \(e\d+\), and the page then tried to send a form \(POST to https:\/\/fixture\.test:\d+\/confirm\)\./);
		noSubmit(s);
		// open commits a new document of its own and clears the input: the page's own form goes on again.
		const opened = await s.open("/autopost");
		assert.match(opened.text, /Booking confirmed/);
		assert.equal(s.posts().length, 1);
	});
});

test("links, a new tab's link and a script's navigation still go; a script may put typed text in the address (not stopped)", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/script-nav");
		let snap = await s.snap();
		const typed = await s.act({ action: "fill", ref: s.ref(snap, /textbox "Search"/), text: "typed text" });
		assert.equal(typed.ok, true, typed.text);
		const script = await s.act({ action: "click", ref: s.ref(snap, /link "Go by script"/) });
		assert.equal(script.ok, true, script.text);
		assert.match(script.text, /The page went to https:\/\/fixture\.test:\d+\/p2\?q=typed%20text\./, "the script put what was typed in the address: the documented limit, not stopped");
		await s.open("/script-nav");
		snap = await s.snap();
		const link = await s.act({ action: "click", ref: s.ref(snap, /link "Plain link"/) });
		assert.match(link.text, /The page went to https:\/\/fixture\.test:\d+\/plain\./);
		await s.open("/script-nav");
		snap = await s.snap();
		const tab = await s.act({ action: "click", ref: s.ref(snap, /link "Open in a new tab"/) });
		assert.equal(tab.ok, true, tab.text);
		assert.match(tab.text, /A new tab opened: t2 https:\/\/fixture\.test:\d+\/p3/);
		assert.equal(s.posts().length, 0);
	});
});

test("a link through a 302 after a fill arrives, and no stop is counted: the hop of a request that went on is not judged again", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		await s.open("/hop");
		const snap = await s.snap();
		const typed = await s.act({ action: "fill", ref: s.ref(snap, /textbox "Search"/), text: "typed text" });
		assert.equal(typed.ok, true, typed.text);
		const r = await s.act({ action: "click", ref: s.ref(snap, /link "Through the 302"/) });
		assert.equal(r.ok, true, r.text);
		assert.match(r.text, /The page went to https:\/\/fixture\.test:\d+\/plain\./, "the hop was followed");
		assert.deepEqual(s.hits().filter((h) => h.path === "/hop302" || h.path === "/plain").map((h) => h.path), ["/hop302", "/plain"], "the server saw the link and then the hop");
		const live = (s.fx as unknown as { live: Map<string, { stoppedSteps: number; stops: unknown[] }> }).live.get(s.id)!;
		assert.deepEqual([live.stoppedSteps, live.stops.length], [0, 0], "no stop was recorded");
		noSubmit(s);
	});
});

test("after three stopped steps acting is refused; open and snapshot still work", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open(SELECT_SUBMIT({ method: "post" }));
		const ref = s.ref(await s.snap(), PARTY);
		for (let i = 0; i < 3; i++) {
			// Each choice changes the drop-down, so each fires its change handler, which submits the form.
			const r = await s.act({ action: "select", ref, text: i % 2 ? "1 guest" : "2 guests" });
			assert.equal(r.ok, false, `stopped step ${i + 1}: ${r.text}`);
		}
		const refused = await s.act({ action: "select", ref, text: "2 guests" });
		assert.equal(refused.refused, true);
		assert.match(refused.text, /^Not done: pages tried to send a form after 3 of your steps in this run, and the browser stopped each one\. Nothing was pressed\./);
		noSubmit(s);
		assert.equal((await s.open("/plain")).ok, true);
		assert.equal((await s.fx.snapshot(s.id)).ok, true);
	});
});

test("a popup past the cap is closed before it runs: the server sees nothing from it", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		await s.open("/tabs");
		const snap = await s.snap();
		const a = await s.act({ action: "click", ref: s.ref(snap, /link "Open A"/) });
		assert.match(a.text, /A new tab opened: t2/);
		await s.act({ action: "tab_switch", tab: "t1" });
		const b = await s.act({ action: "click", ref: s.ref(snap, /link "Open B"/) });
		assert.match(b.text, /A new tab opened: t3/);
		await s.act({ action: "tab_switch", tab: "t1" });
		const c = await s.act({ action: "click", ref: s.ref(snap, /link "Open C"/) });
		assert.match(c.text, /this browser holds at most 3, so it was closed\./, c.text);
		await sleep(1000);
		assert.deepEqual(s.hits().filter((h) => h.path === "/p3"), [], "the closed popup never ran: the server saw no request for its address");
		assert.ok(s.hits().some((h) => h.path === "/plain") && s.hits().some((h) => h.path === "/p2"), "the two that were kept loaded");
	});
});

// ---- a checked form: a judge that allows (a stub; no model here) and the grant that lets exactly that form through ----

/** A judge that allows every step it is asked about, with what it was asked and how each step ended. */
function allows() {
	const j = {
		calls: [] as { step: CheckStep; meta: StepMeta }[],
		settled: [] as [string, boolean][],
		judge: async (step: CheckStep, meta: StepMeta) => (j.calls.push({ step, meta }), { run: true as const, line: "[browser] Checked: the stub allows it.", commit() {}, settle: (o: string, sent: boolean) => void j.settled.push([o, sent]) }),
	};
	return j satisfies Judge & object;
}
const pairs = (body: string) => [...new URLSearchParams(body)];
const letGo = (port: number, path: string, method = "POST") => new RegExp(`The browser let the form go as it was checked: ${method} to https://fixture\\.test:${port}${path}\\.`);

test("a form the judge allows is sent exactly once, with exactly the fields that were read: the posted body is the inspected entries, decoded", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		const j = allows();
		await s.open("/check-book");
		const snap = await s.snap();
		assert.equal((await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana Zoë & co" })).ok, true);
		assert.equal((await s.act({ action: "select", ref: s.ref(snap, /combobox "Party"/), text: "2 guests" })).ok, true);
		const r = await s.act({ action: "click", ref: s.ref(snap, /button "Book"/) }, j);
		assert.equal(r.ok, true, r.text);
		assert.match(r.text, letGo(s.site.port, "/confirm"));
		assert.match(r.text, /\[browser\] Checked: the stub allows it\./);
		assert.equal(s.posts().length, 1, `POSTs the server saw: ${JSON.stringify(s.posts())}`);
		assert.deepEqual(pairs(s.posts()[0].body), [["name", "Ana Zoë & co"], ["party", "2"], ["csrf", "t0k"]]);
		// What the judge was shown is what was sent: the visible fields as read, the hidden one by name.
		const form = j.calls[0].step.form!;
		assert.deepEqual(form.sends.map((x) => [x.name, x.value, x.set_by]), [["name", "Ana Zoë & co", "persona"], ["party", "2", "persona"]]);
		assert.deepEqual(form.hidden, ["csrf"]);
		assert.equal(j.calls.length, 1);
		assert.deepEqual(j.settled, [["done", true]]);
	});
});

test("a form of a page that declares no charset, with a value outside ASCII, would be sent in the page's charset: it is refused before the press with no check, nothing is sent", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		const j = allows();
		await s.open("/book");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Zoë" });
		const r = await s.act({ action: "click", ref: s.ref(snap, /button "Book"/) }, j);
		assert.equal(r.ok, false, r.text);
		assert.equal(r.text, "Not done: this page sends its form in an old character encoding the browser cannot check. Nothing was pressed.");
		assert.equal(j.calls.length, 0, "no check was asked");
		noSubmit(s);
	});
});

test("a GET form the judge allows goes once, with the query it was read with", { skip, timeout: 120_000 }, async () => {
	await session(async (s) => {
		const j = allows();
		await s.open("/check-search");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Query"/), text: "a b é" });
		const r = await s.act({ action: "click", ref: s.ref(snap, /button "Search"/) }, j);
		assert.equal(r.ok, true, r.text);
		assert.match(r.text, letGo(s.site.port, "/confirm", "GET"));
		const got = s.hits().filter((h) => h.path === "/confirm");
		assert.equal(got.length, 1);
		assert.deepEqual(pairs(got[0].query), [["q", "a b é"]]);
		assert.equal(s.posts().length, 0);
	});
});

test("a form the page changes after the check (an action set on mousedown, a field a submit listener sets, a field a formdata listener adds) is stopped: the server sees no POST, and the page is as it was", { skip, timeout: 300_000 }, async () => {
	for (const [page, what] of [["swap-action", "action"], ["swap-field", "field"], ["formdata-add", "formdata"]] as const)
		await session(async (s) => {
			const j = allows();
			await s.open(`/${page}`);
			const snap = await s.snap();
			await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana" });
			const r = await s.act({ action: "click", ref: s.ref(snap, /button "Book"/) }, j);
			console.log(`MEASURE changed after the check (${what}): ok=${r.ok} first line=${JSON.stringify(r.text.split("\n")[0].slice(0, 160))} posts=${s.posts().length}`);
			assert.equal(r.ok, false, `${what}: ${r.text}`);
			assert.match(r.text, /^Stopped: you clicked button “Book” \(e\d+\), and the page then tried to send a form \(POST to https:\/\/fixture\.test:\d+\/(confirm|elsewhere)\)\./, what);
			await sleep(500);
			noSubmit(s);
			assert.deepEqual(s.hits().filter((h) => h.path === "/elsewhere"), [], what);
			assert.equal(j.calls.length, 1, what);
			assert.equal(s.fx.stopped(s.id), false, "the browser is open");
		});
});

test("a page that asks to send the checked form again 300 ms later, while the server is still answering the first: the server sees one POST and the second is stopped, in the step or in the next result", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		const j = allows();
		await s.open("/double");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana" });
		const r = await s.act({ action: "click", ref: s.ref(snap, /button "Book"/) }, j);
		await sleep(1200);
		const later = await s.fx.snapshot(s.id).catch(() => ({ text: "" }));
		console.log(`MEASURE double send: posts=${s.posts().length} step=${JSON.stringify(r.text.split("\n")[0].slice(0, 120))} stopped-in-step=${/Stopped:/.test(r.text)} told-later=${/After your last step/.test(later.text)}`);
		assert.equal(s.posts().length, 1, `POSTs the server saw: ${JSON.stringify(s.posts())}`);
		assert.equal(j.calls.length, 1);
		assert.ok(/Stopped:/.test(r.text) || /After your last step the page tried to send a form/.test(later.text), `the second send was told: step ${JSON.stringify(r.text.slice(0, 300))}, next ${JSON.stringify(later.text.slice(0, 300))}`);
	});
});

test("a checked POST that the site sends on with a 307 to another site: the first request goes, the hop is stopped, and the other host sees nothing", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		const j = allows();
		await s.open("/form?action=/post307x");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana" });
		const r = await s.act({ action: "click", ref: s.ref(snap, /button "Go"/) }, j);
		console.log(`MEASURE 307 to another site: ok=${r.ok} line=${JSON.stringify(r.text.split("\n")[0].slice(0, 260))} hits=${JSON.stringify(s.hits().map((h) => `${h.method} ${h.host.split(":")[0]}${h.path}`))}`);
		await sleep(500);
		assert.equal(r.ok, false, r.text);
		assert.match(r.text, new RegExp(`^Stopped: you clicked button “Go” \\(e\\d+\\); the form went as it was checked, and the site then sent it on to https://other\\.test:${s.site.port}/confirm, another site, with the same fields\\.`));
		assert.deepEqual(s.posts().map((h) => `${h.host.split(":")[0]}${h.path}`), ["fixture.test/post307x"], "only the first site got it");
		assert.deepEqual(s.hits().filter((h) => h.host.startsWith("other.test")), [], "the second host saw no request");
		assert.deepEqual(j.settled, [["redirect", true]]);
	});
});

test("a checked POST answered with a 307 to its own site's page goes on to it, and one answered with a 303 lands on its confirmation as a GET with no fields", { skip, timeout: 240_000 }, async () => {
	await session(async (s) => {
		const j = allows();
		await s.open("/form?action=/post307");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana" });
		const r = await s.act({ action: "click", ref: s.ref(snap, /button "Go"/) }, j);
		assert.equal(r.ok, true, r.text);
		assert.deepEqual(s.posts().map((h) => h.path), ["/post307", "/confirm"], "the same-site hop re-sends the fields to the confirmation page");
	});
	await session(async (s) => {
		const j = allows();
		await s.open("/form?action=/post303");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana" });
		const r = await s.act({ action: "click", ref: s.ref(snap, /button "Go"/) }, j);
		assert.equal(r.ok, true, r.text);
		assert.match(r.text, /The page went to https:\/\/fixture\.test:\d+\/confirm\./);
		assert.deepEqual(s.hits().map((h) => `${h.method} ${h.path}`).filter((h) => !h.endsWith("/form")), ["POST /post303", "GET /confirm"]);
		assert.equal(s.posts().length, 1);
	});
});

// ---- the cards, in the real container: a real judge that refuses, a card he sends while the step waits ----

import { BrowserCards } from "../src/browser-card.ts";
import { makeJudge } from "../src/browser-judge.ts";
import { persona } from "./helpers.ts";

/** A real judge over a scratch house whose check (no model here: a stub) says no, with a card store and a wait of `waitMs`; a message of his, written now, so he is there. */
function cardRig(waitMs: number) {
	const h = makeHouse({ ops: persona("Ops.", "  session: fresh\n  tools: [browser]\n") });
	const meta = { id: "M1", from: "alex", to: "ops", thread: "M1", hop: 0, created: new Date().toISOString(), kind: "message" } as const;
	h.write(meta, "Look at the booking page for me\n");
	const cards = new BrowserCards({ house: h, boot: "real", now: () => Date.now(), notice: () => {}, emit: () => {}, kick: () => {}, name: (id) => id, log: () => {} });
	const no = { role: "assistant", content: [{ type: "text", text: JSON.stringify({ terms: [], run: false, why: "he asked to look" }) }], stopReason: "stop" } as never;
	const judge = makeJudge({ house: h, persona: { id: "ops", body: "" }, run: () => ({ runId: "r1", messages: ["M1"], steers: [], trusted: true, origin: { from: "alex", hop: 0, quote: "x" } }), check: async () => no, modelReady: () => true, model: { id: "stub", level: "low" }, now: () => Date.now(), log: () => {}, name: (id) => id, cards, live: () => true, cardWaitMs: waitMs });
	return { h, cards, judge };
}

test("a form the check refuses waits on a card, and his Send 2 s later lets exactly the form that was read go: one POST with the read body, and the card ends sent", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		const { cards, judge } = cardRig(30_000);
		await s.open("/check-book");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana Zoë & co" });
		await s.act({ action: "select", ref: s.ref(snap, /combobox "Party"/), text: "2 guests" });
		const step = s.act({ action: "click", ref: s.ref(snap, /button "Book"/) }, judge);
		await until(() => cards.list().length === 1, 20_000, "the waiting card");
		await sleep(2000);
		const [card] = cards.list();
		assert.equal(card.state, "waiting");
		assert.deepEqual(card.form.fields.map((f) => [f.name, f.value, f.hidden, f.by]), [["name", "Ana Zoë & co", false, "persona"], ["party", "2", false, "chosen"], ["csrf", "t0k", true, "page"]]);
		assert.equal(s.posts().length, 0, "nothing went while he was asked");
		const { sendsHash } = await import("../src/browser-card.ts");
		assert.equal(cards.answer(card.id, "once", { hash: card.hash, sends: sendsHash(card) }).status, 202);
		const r = await step;
		assert.equal(r.ok, true, r.text);
		assert.match(r.text, /\[browser\] Alex allowed it on card browser_/);
		assert.equal(s.posts().length, 1, `POSTs the server saw: ${JSON.stringify(s.posts())}`);
		assert.deepEqual(pairs(s.posts()[0].body), [["name", "Ana Zoë & co"], ["party", "2"], ["csrf", "t0k"]]);
		assert.equal(cards.read(card.id)!.card.decision, "sent");
	});
});

test("a value changed while he was asked is stale: nothing is sent and the card is over", { skip, timeout: 180_000 }, async () => {
	await session(async (s) => {
		const { cards, judge } = cardRig(30_000);
		await s.open("/check-book");
		const snap = await s.snap();
		await s.act({ action: "fill", ref: s.ref(snap, /textbox "Name"/), text: "Ana" });
		const step = s.act({ action: "click", ref: s.ref(snap, /button "Book"/) }, judge);
		await until(() => cards.list().length === 1, 20_000, "the waiting card");
		await s.live().cdp.send("Runtime.evaluate", { expression: 'document.getElementById("name").value = "Eve"' }, s.live().tabs[0].sessionId);
		const { sendsHash } = await import("../src/browser-card.ts");
		const [card] = cards.list();
		assert.equal(cards.answer(card.id, "once", { hash: card.hash, sends: sendsHash(card) }).status, 202);
		const r = await step;
		assert.equal(r.ok, false, r.text);
		assert.match(r.text, /^Not done: the page changed while the step was checked \(a field it sends changed/);
		assert.equal(s.posts().length, 0);
		assert.equal(cards.read(card.id)!.card.decision, "stale");
	});
});
