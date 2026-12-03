// The web page's own files: the list made at start, the ETag and the 304, and that /ui/ opens nothing but that list.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { findAsset, newRelist, sendFile, uiAssets, uiBuild } from "../src/ui-files.ts";
import { pluginFiles } from "../src/plugin.ts";
import { listen } from "../src/web.ts";
import { makeHouse, openRuntime, replier } from "./helpers.ts";
import { uiFile, uiParts } from "./ui-source.ts";

const TOKEN = "t".repeat(64);
const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ui-files-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test("uiAssets lists regular files with a plain name and the folder's own extension, and nothing else", () => {
	const dir = path.join(scratch, "list");
	for (const d of ["css", "app", "app/sub"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
	const outside = path.join(scratch, "outside.js");
	fs.writeFileSync(outside, "x");
	for (const f of ["css/a.css", "app/b.js", "app/sub/c.js", "app/.h.js", "app/x.ts", "css/Up.CSS", "app/a.css", "css/b.js", "app/-x.js", "app/X.js"]) fs.writeFileSync(path.join(dir, f), "x");
	fs.symlinkSync(outside, path.join(dir, "app/link.js"));
	assert.deepEqual([...uiAssets(dir).keys()].sort(), ["/ui/app/a.css", "/ui/app/b.js", "/ui/css/a.css"]);
	assert.equal(uiAssets(dir).get("/ui/css/a.css")?.type, "text/css; charset=utf-8");
	assert.equal(uiAssets(dir).get("/ui/app/b.js")?.type, "text/javascript; charset=utf-8");
});

test("a ui folder with no css or js folder lists nothing, and does not throw", () => {
	assert.deepEqual([...uiAssets(path.join(scratch, "no-such-dir")).keys()], []);
	const bare = path.join(scratch, "bare");
	fs.mkdirSync(bare);
	assert.deepEqual([...uiAssets(bare).keys()], []);
});

test("a file a later deploy adds is served by the process already running: an asset-shaped miss lists that one folder again, at most once a second, and nothing else lists", () => {
	const dir = path.join(scratch, "relist");
	for (const d of ["css", "app"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
	fs.writeFileSync(path.join(dir, "css/a.css"), "x");
	const assets = uiAssets(dir);
	const relist = newRelist(0);
	assert.equal(findAsset(dir, assets, "/ui/css/a.css", relist, 5000)?.type, "text/css; charset=utf-8", "a listed file is a plain lookup");
	assert.equal(relist.count, 0);
	fs.writeFileSync(path.join(dir, "app/late.js"), "x");
	// A name that is not an asset's name, in the wrong folder, deeper, or built from the request lists nothing.
	for (const miss of ["/ui/app/Late.js", "/ui/app/late.ts", "/ui/css/late.js", "/ui/app/sub/late.js", "/ui/app/.late.js", "/ui/app/%2e%2e/late.js", "/ui/app/", "/ui/index.html", "/ui/app/late.js/x", "/ui/app/-late.js", "/ui/js/late.js"]) {
		assert.equal(findAsset(dir, assets, miss, relist, 5000), undefined, miss);
	}
	assert.equal(relist.count, 0, "none of them made a listing");
	assert.equal(findAsset(dir, assets, "/ui/app/late.js", relist, 5000)?.file, path.join(dir, "app/late.js"), "the file added after the list was made is served");
	assert.equal(relist.count, 1);
	// The list is rate-limited: a second miss inside the second does not list again, one after it does.
	fs.writeFileSync(path.join(dir, "app/later.js"), "x");
	assert.equal(findAsset(dir, assets, "/ui/app/later.js", relist, 5500), undefined);
	assert.equal(relist.count, 1);
	assert.ok(findAsset(dir, assets, "/ui/app/later.js", relist, 6100));
	assert.equal(relist.count, 2);
	// A file removed since is gone from the list when its folder is listed again; the other folder is untouched.
	fs.rmSync(path.join(dir, "app/late.js"));
	// A link added since is skipped by the same check as at start: it is listed by neither, and not served.
	fs.symlinkSync(path.join(scratch, "outside.js"), path.join(dir, "app/linked-late.js"));
	assert.equal(findAsset(dir, assets, "/ui/app/linked-late.js", relist, 8000), undefined, "a symlink added after start is not served");
	assert.equal(assets.has("/ui/app/linked-late.js"), false);
	assert.equal(findAsset(dir, assets, "/ui/app/nope.js", relist, 9500), undefined);
	assert.equal(assets.has("/ui/app/late.js"), false);
	assert.equal(assets.has("/ui/css/a.css"), true);
});

async function serve(file: string): Promise<{ base: string; close: () => void }> {
	const server = http.createServer((req, res) => sendFile(req, res, file, "text/css; charset=utf-8"));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { base: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, close: () => server.close() };
}

test("sendFile: 200 with its type, length, no-cache, a strong ETag and nosniff; 304 and no body for a matching validator, 200 for a stale one", async () => {
	const file = path.join(scratch, "one.css");
	fs.writeFileSync(file, "a { color: red; }\n");
	const { base, close } = await serve(file);
	try {
		const first = await fetch(base);
		assert.equal(first.status, 200);
		assert.equal(first.headers.get("content-type"), "text/css; charset=utf-8");
		assert.equal(first.headers.get("content-length"), String(Buffer.byteLength("a { color: red; }\n")));
		assert.equal(first.headers.get("cache-control"), "no-cache");
		assert.equal(first.headers.get("x-content-type-options"), "nosniff");
		const etag = first.headers.get("etag") ?? "";
		assert.match(etag, /^"[A-Za-z0-9_-]{27}"$/);
		assert.equal(await first.text(), "a { color: red; }\n");
		for (const v of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
			const same = await fetch(base, { headers: { "if-none-match": v } });
			assert.equal(same.status, 304, v);
			assert.equal(await same.text(), "");
			assert.equal(same.headers.get("etag"), etag);
		}
		fs.writeFileSync(file, "a { color: blue; }\n");
		const stale = await fetch(base, { headers: { "if-none-match": etag } });
		assert.equal(stale.status, 200);
		assert.notEqual(stale.headers.get("etag"), etag);
	} finally {
		close();
	}
});

test("sendFile: a file deleted after the list was made is a 404 that names no path", async () => {
	const file = path.join(scratch, "gone.css");
	fs.writeFileSync(file, "x");
	const { base, close } = await serve(file);
	try {
		fs.rmSync(file);
		const res = await fetch(base);
		assert.equal(res.status, 404);
		const body = await res.text();
		assert.deepEqual(JSON.parse(body), { error: "not found" });
		assert.ok(!body.includes(scratch));
	} finally {
		close();
	}
});

async function started(attach = false) {
	const house = makeHouse({});
	const rt = attach ? (await openRuntime(house, [replier()])).rt : undefined;
	const config = rt?.config ?? loadConfig(house.root, {});
	const port = await new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});
	const web = await listen({ ...config, port }, TOKEN);
	if (rt) web.attach(rt);
	const call = (route: string, init: RequestInit & { host?: string; token?: boolean } = {}) =>
		fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { host: init.host ?? `127.0.0.1:${port}`, ...(init.token ? { authorization: `Bearer ${TOKEN}` } : {}), ...(init.headers as Record<string, string> | undefined) } });
	/** A path sent as written, which fetch would normalise. */
	const raw = (route: string, token: boolean, extra: Record<string, string> = {}) =>
		new Promise<{ status: number; body: string }>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port, path: route, headers: { ...(token ? { authorization: `Bearer ${TOKEN}` } : {}), ...extra } }, (res) => {
				let body = "";
				res.on("data", (c) => (body += c));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			});
			req.on("error", reject);
			req.end();
		});
	return { web: { close: async () => { await web.close(); await rt?.close(); } }, call, raw };
}

test("the page: / is open before a runtime is attached, with an ETag and a working 304, and every file the shell names is open too", async () => {
	const { web, call } = await started();
	try {
		const page = await call("/");
		assert.equal(page.status, 200);
		assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
		assert.equal(page.headers.get("cache-control"), "no-cache");
		assert.equal(page.headers.get("x-content-type-options"), "nosniff");
		assert.equal(
			page.headers.get("content-security-policy"),
			"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
		);
		assert.equal(await page.text(), uiFile("index.html"));
		const etag = page.headers.get("etag") ?? "";
		assert.equal((await call("/", { headers: { "if-none-match": etag } })).status, 304);
		const { css, js } = uiParts();
		for (const f of [...css, ...js]) {
			const res = await call(`/ui/${f}`);
			assert.equal(res.status, 200, f);
			assert.equal(res.headers.get("content-type"), f.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8", f);
			assert.equal(await res.text(), uiFile(f), f);
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		}
	} finally {
		await web.close();
	}
});

test("/ui/ opens only the list: anything else is 401 without the token and 404 with it, POST is 401, a foreign Host is 403, and a traversal reaches nothing", async () => {
	const { web, call, raw } = await started(true);
	try {
		for (const p of ["/ui/app/nope.js", "/ui/index.html", "/ui/", "/ui/css/nope.css.map", "/ui/CSS/base.css"]) {
			assert.equal((await call(p)).status, 401, p);
			assert.equal((await call(p, { token: true })).status, 404, p);
		}
		const some = [...uiParts().js, ...uiParts().css][0];
		assert.equal((await call(`/ui/${some ?? "app/app.js"}`, { method: "POST" })).status, 401);
		assert.equal((await raw(some ? `/ui/${some}` : "/", false, { host: "evil.example:7799" })).status, 403);
		for (const p of ["/ui/app/%2e%2e/%2e%2e/src/web.ts", "/ui/app/..%2f..%2fsrc%2fweb.ts", "/ui/js/late.js"]) {
			for (const token of [false, true]) {
				const res = await raw(p, token);
				assert.notEqual(res.status, 200, `${p} ${token}`);
				assert.ok(!res.body.includes("timingSafeEqual") && !res.body.includes(TOKEN), `${p} ${token}`);
			}
		}
	} finally {
		await web.close();
	}
});

test("GET /favicon.ico is 204 with no token and no body, so a page load leaves no 401 in the console; nothing else of that shape opens", async () => {
	const { web, call } = await started(true);
	try {
		const icon = await call("/favicon.ico");
		assert.equal(icon.status, 204);
		assert.equal((await icon.text()), "");
		assert.equal((await call("/favicon.ico", { method: "POST" })).status, 401, "only a GET is open");
		assert.equal((await call("/favicon.png")).status, 401);
	} finally {
		await web.close();
	}
});

test("a plugin's ui folder lists only regular files directly in it with a plain lower-case .js or .css name, at /ui/plugins/<plugin>/", () => {
	const dir = path.join(scratch, "plugin-ui");
	fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
	for (const f of ["tap.js", "page.css", "Up.js", ".h.js", "x.html", "sub/deep.js"]) fs.writeFileSync(path.join(dir, f), "x");
	fs.symlinkSync(path.join(dir, "tap.js"), path.join(dir, "link.js"));
	const files = pluginFiles(dir, "voice");
	assert.deepEqual([...files.keys()].sort(), ["/ui/plugins/voice/page.css", "/ui/plugins/voice/tap.js"]);
	assert.equal(files.get("/ui/plugins/voice/tap.js")?.type, "text/javascript; charset=utf-8");
	assert.equal(files.get("/ui/plugins/voice/page.css")?.type, "text/css; charset=utf-8");
	assert.equal(pluginFiles(path.join(scratch, "nowhere"), "voice").size, 0, "a folder that is not there lists nothing");
});

test("uiBuild names the page's code: the same files give the same build in any order, a changed byte or a missing file another", () => {
	const dir = path.join(scratch, "build");
	fs.mkdirSync(dir, { recursive: true });
	const a = path.join(dir, "a.js"), b = path.join(dir, "b.css");
	fs.writeFileSync(a, "one");
	fs.writeFileSync(b, "two");
	const first = uiBuild([a, b]);
	assert.match(first, /^[A-Za-z0-9_-]{16}$/);
	assert.equal(uiBuild([b, a]), first, "the order the files are listed in does not matter");
	fs.writeFileSync(a, "One");
	const edited = uiBuild([a, b]);
	assert.notEqual(edited, first, "an edit is a new build");
	assert.notEqual(uiBuild([a, b, path.join(dir, "gone.js")]), edited, "a file that cannot be read still counts, as empty");
});

test("GET /api/status carries the page's build, the same on every call of one process", async () => {
	const { web, call } = await started(true);
	try {
		const one = (await (await call("/api/status")).json()) as { build: string };
		const two = (await (await call("/api/status")).json()) as { build: string };
		assert.match(one.build, /^[A-Za-z0-9_-]{16}$/);
		assert.equal(two.build, one.build);
	} finally {
		await web.close();
	}
});
