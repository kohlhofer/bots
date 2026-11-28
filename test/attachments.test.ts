// Attachments: uploads typed by extension and sniffed, confined to work/; the attachments frontmatter on messages from
// Alex and from bots_send; images given to the model with the run's input; files served back with the token.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { checkAttachments, safeName, sniff, storeUpload } from "../src/attachments.ts";
import { parse, render } from "../src/house.ts";
import { listen } from "../src/web.ts";
import { callTools, delivered, makeHouse, message, openRuntime, persona, PNG, replier, until } from "./helpers.ts";

const png = Buffer.from(PNG, "base64");
const TOKEN = "t".repeat(64);

test("sniff and safeName", () => {
	assert.ok(sniff(".png", png));
	assert.ok(!sniff(".jpg", png));
	assert.ok(sniff(".jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])));
	assert.ok(sniff(".pdf", Buffer.from("%PDF-1.7\n")));
	assert.ok(sniff(".md", Buffer.from("# hi\nnaïve\n")));
	assert.ok(!sniff(".txt", Buffer.from([0x68, 0x00, 0x69])), "a NUL byte is not text");
	assert.ok(!sniff(".txt", Buffer.from([0xc3, 0x28])), "invalid UTF-8 is not text");
	assert.ok(sniff(".mp4", Buffer.from("\0\0\0\x18ftypmp42", "latin1")));
	assert.ok(!sniff(".html", Buffer.from("<script>")));
	assert.equal(safeName("Ein Bild für Alex (1).PNG"), "Ein-Bild-fur-Alex-1.png");
	assert.equal(safeName("../../etc/passwd.txt"), "passwd.txt");
	assert.equal(safeName(".hidden.md"), "hidden.md");
	assert.equal(safeName("日本.jpg"), "file.jpg");
	assert.ok(safeName(`${"a".repeat(200)}.png`).length <= 80);
});

test("storeUpload and checkAttachments stay in work/", () => {
	const house = makeHouse({});
	const p = storeUpload(house, "Cat photo.png", png);
	assert.match(p, /^work\/uploads\/[0-9A-Z]{26}\/Cat-photo\.png$/);
	assert.ok(fs.readFileSync(path.join(house.root, p)).equals(png));
	assert.throws(() => storeUpload(house, "x.html", Buffer.from("<b>")), /\.html is not taken/);
	assert.throws(() => storeUpload(house, "x.png", Buffer.from("not a png")), /not a png file/);
	assert.throws(() => storeUpload(house, "x.png", Buffer.alloc(0)), /empty/);

	assert.deepEqual(checkAttachments(house, undefined), []);
	assert.deepEqual(checkAttachments(house, [p, p.replace(/^work\//, "")]), [p], "work/ added, repeats dropped");
	assert.throws(() => checkAttachments(house, ["../bots.yaml"]), /outside work/);
	assert.throws(() => checkAttachments(house, ["work/nope.png"]), /does not exist/);
	assert.throws(() => checkAttachments(house, ["work/uploads"]), /not a file/);
	assert.throws(() => checkAttachments(house, "work/x.png"), /must be a list/);
	assert.throws(() => checkAttachments(house, Array(9).fill(p)), /at most 8/);
	fs.symlinkSync("/etc/hosts", path.join(house.root, "work", "link.txt"));
	assert.throws(() => checkAttachments(house, ["work/link.txt"]), /symlink/);
});

test("the attachments frontmatter renders and parses back", () => {
	const meta = { id: "01A", from: "alex", to: "ops", thread: "01A", hop: 0, created: "2026-11-07T10:00:00Z", kind: "message", attachments: ["work/a b.png", 'work/q"x.md'] };
	const text = render(meta, "hi\n");
	assert.match(text, /^attachments: \["work\/a b.png","work\/q\\"x.md"\]$/m);
	assert.deepEqual(parse(text, "01A", "ops").meta.attachments, meta.attachments);
	assert.throws(() => parse("---\nfrom: alex\nattachments: 3\n---\nx\n", "01B", "ops"), /attachments must be a list/);
});

test("an image Alex attaches is given to the model with the prompt; a missing one is listed as such", async () => {
	const house = makeHouse({ ops: persona("Ops.") });
	const p = storeUpload(house, "cat.png", png);
	fs.writeFileSync(path.join(house.root, "work", "notes.md"), "# notes\n");
	message(house, "ops", "what is this?", "alex", { attachments: [p, "work/notes.md", "work/gone.png"] });
	let seen: { text: string; images: number } | undefined;
	const { rt } = await openRuntime(house, [
		async (ctx) => {
			const u = ctx.messages.find((m) => m.role === "user")!;
			const parts = typeof u.content === "string" ? [{ type: "text", text: u.content }] : u.content;
			seen = { text: parts.map((c) => (c.type === "text" ? c.text : "")).join(""), images: parts.filter((c) => c.type === "image").length };
			return fauxAssistantMessage([fauxText("a cat")]);
		},
	]);
	rt.start();
	await until(() => seen !== undefined, 10_000, "the request");
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	assert.equal(seen!.images, 1);
	assert.ok(seen!.text.includes(`attachments:\n- ${p} (image 1 of those given to you with this prompt)\n- work/notes.md (text: read it with read_file)\n- work/gone.png (not available: work/gone.png does not exist)`), seen!.text);
});

test("bots_send attaches work/ files; a bad path refuses the send", async () => {
	const house = makeHouse({ artist: persona("Artist.") });
	fs.mkdirSync(path.join(house.root, "work", "artist"), { recursive: true });
	fs.writeFileSync(path.join(house.root, "work", "artist", "a.png"), png);
	const r = await callTools(house, "artist", [
		["bots_send", { to: "alex", text: "look", attachments: ["work/artist/a.png"] }],
		["bots_send", { to: "alex", text: "x", attachments: [path.join(os.homedir(), ".ssh", "id_ed25519")] }],
		["bots_send", { to: "alex", text: "x", attachments: ["artist/missing.png"] }],
	]);
	assert.match(r[0].text, /^Sent \S+ to alex with 1 attachment /);
	assert.match(r[1].text, /^Not sent: .* is outside work\/\.$/);
	assert.match(r[2].text, /^Not sent: artist\/missing.png does not exist\.$/);
	const sent = delivered(house, "alex");
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].meta.attachments, ["work/artist/a.png"]);
});

async function web() {
	const house = makeHouse({ example: persona("Example.") });
	const { rt } = await openRuntime(house, [replier(), replier()]);
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const w = await listen({ ...rt.config, port }, TOKEN);
	w.attach(rt);
	const call = (route: string, init: RequestInit = {}, token: string | null = TOKEN) =>
		fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers as Record<string, string>) } });
	return { house, rt, w, call };
}

test("POST /api/files stores an upload; GET /api/files serves work/ files only", async () => {
	const { house, rt, w, call } = await web();
	try {
		const up = (name: string, body: Buffer, token: string | null = TOKEN) => call("/api/files", { method: "POST", body: new Uint8Array(body), headers: { "x-filename": encodeURIComponent(name) } }, token);
		assert.equal((await up("a.png", png, null)).status, 401);
		assert.equal((await up("a.svg", Buffer.from("<svg/>"))).status, 415);
		assert.equal((await up("a.png", Buffer.from("GIF89a"))).status, 415);
		assert.equal((await call("/api/files", { method: "POST", body: new Uint8Array(png) })).status, 400, "no file name");
		assert.equal((await up("big.txt", Buffer.alloc(20 * 1024 * 1024 + 1, 0x61))).status, 413);
		const ok = await up("Fotó 1.png", png);
		assert.equal(ok.status, 201);
		const { path: p } = (await ok.json()) as { path: string };
		assert.match(p, /^work\/uploads\/[0-9A-Z]{26}\/Foto-1\.png$/);

		const got = await call(`/api/files?path=${encodeURIComponent(p)}`);
		assert.equal(got.status, 200);
		assert.equal(got.headers.get("content-type"), "image/png");
		assert.equal(got.headers.get("x-content-type-options"), "nosniff");
		assert.match(got.headers.get("content-disposition")!, /^inline; filename="Foto-1.png"/);
		assert.ok(Buffer.from(await got.arrayBuffer()).equals(png));
		assert.equal((await call(`/api/files?path=${encodeURIComponent(p)}`, {}, null)).status, 401);
		assert.equal((await call("/api/files?path=../bots.yaml")).status, 404);
		assert.equal((await call("/api/files?path=work/../../etc/hosts")).status, 404);
		fs.writeFileSync(path.join(house.root, "work", "page.html"), "<script>alert(1)</script>");
		const html = await call("/api/files?path=work/page.html");
		assert.equal(html.headers.get("content-type"), "application/octet-stream", "never served as HTML");
		assert.match(html.headers.get("content-security-policy")!, /sandbox/);

		const bad = await call("/api/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: "example", text: "x", attachments: ["/etc/hosts"] }) });
		assert.equal(bad.status, 400);
		const sent = await call("/api/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: "example", text: "see", attachments: [p] }) });
		assert.equal(sent.status, 201);
		assert.deepEqual(((await sent.json()) as { attachments: string[] }).attachments, [p]);
		assert.deepEqual(delivered(house, "example")[0].meta.attachments, [p]);
	} finally {
		await w.close();
		await rt.close();
	}
});
