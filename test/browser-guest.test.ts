// The real guest script (src/browser-guest.js, with only Chromium, its socket path and its proxy port swapped, running on the
// Node of this machine) in a child process against the real host end (src/browser-mux.ts) in this one: no container. "Chromium"
// is a stand-in (test/browser-rig.ts); the tests play the part of the page by connecting to the guest's proxy address, and of
// the site by the server the host's legs connect to. test/browser-real.test.ts runs the same traffic on the image's own Node.
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { serveGuest, type MuxOptions } from "../src/browser-mux.ts";
import { freePort, killGuests, serveM, startGuest, stubChromium } from "./browser-rig.ts";
import { BROWSER_TRANSPORT_MAC_ONLY, GUEST_RSS_NOISY_ON_LINUX, sleep, until } from "./helpers.ts";

const cleanup: (() => void)[] = [];
after(() => (cleanup.forEach((f) => f()), killGuests()));

type Site = { sock: net.Socket; kind: string };
const stopReading = (s: net.Socket) => (s.pause(), (s as unknown as { _handle?: { readStop?: () => void } })._handle?.readStop?.());

async function rig(opts: Partial<MuxOptions> = {}, echo = false, stub = stubChromium(echo)) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bgt-"));
	const sock = path.join(dir, "s.sock");
	const farPath = path.join(dir, "f.sock");
	const port = await freePort();
	// The far end of each leg: the first byte says which kind it is.
	const legs: Site[] = [];
	const far: net.Socket[] = [];
	const farServer = net.createServer({ allowHalfOpen: true }, (s) => {
		s.on("error", () => {});
		far.push(s);
		s.once("readable", () => {
			const b = s.read(1);
			if (b) legs.push({ sock: s, kind: String.fromCharCode(b[0]) });
		});
	});
	await new Promise<void>((r) => farServer.listen(farPath, r));
	const violations: string[] = [];
	let host: ReturnType<typeof serveGuest> | undefined;
	const server = await serveM(sock, (c) => {
		host = serveGuest(c, {
			open: (kind) => {
				const l = net.connect({ path: farPath, allowHalfOpen: true });
				l.on("error", () => {});
				l.write(kind);
				return l;
			},
			maxStreams: 65,
			onViolation: (w) => violations.push(w),
			...opts,
		});
	});
	const guest: ChildProcess = startGuest(sock, port, stub);
	const stop = () => {
		guest.kill("SIGKILL");
		host?.close();
		for (const s of far) s.destroy();
		for (const t of tabs) t.destroy();
		farServer.close();
		server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	};
	cleanup.push(stop);
	const tabs: net.Socket[] = [];
	const tab = async () => {
		const t = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
		t.on("error", () => {});
		tabs.push(t);
		await new Promise<void>((r, j) => (t.once("connect", r), t.once("error", j)));
		return t;
	};
	// DevTools is the first leg; the guest listens for tabs before it connects.
	await until(() => legs.length > 0, 10_000, "the guest's DevTools stream");
	const sites = () => legs.filter((l) => l.kind === "P").map((l) => l.sock);
	return { sites, cdp: () => legs[0].sock, violations, tab, stop, host: () => host!, guest: () => guest };
}

const pattern = (n: number, seed: number) => {
	const b = Buffer.alloc(n);
	for (let i = 0; i < n; i++) b[i] = (i * 7 + seed) % 251;
	return b;
};

test("a 32 MB DevTools message goes to the guest and comes back whole", async () => {
	const r = await rig({}, true);
	const msg = pattern(32 << 20, 9);
	const back: Buffer[] = [];
	let got = 0;
	r.cdp().on("data", (d) => (back.push(d), (got += d.length)));
	r.cdp().write(msg);
	await until(() => got >= msg.length, 30_000, `the echo (got ${got})`);
	assert.ok(Buffer.concat(back).equals(msg));
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: an upload that is still arriving when the page ends the connection arrives whole at a site that reads late", async () => {
	const r = await rig();
	for (const [i, ms] of [0, 1, 2, 4, 8, 16, 32].entries()) {
		const t = await r.tab();
		await until(() => r.sites().length === i + 1, 5000, "a leg for the proxied connection");
		const peer = r.sites()[i];
		let atSite = 0;
		peer.on("data", (d) => (atSite += d.length));
		peer.pause();
		// More than the kernel holds for a leg that is not read, so the host's writes to it stall.
		t.write(Buffer.alloc(24 << 20, 0x41));
		await sleep(300);
		peer.resume();
		await sleep(ms);
		t.end();
		await until(() => atSite === 24 << 20, 20_000, `round ${i}: all the data at the site's end (got ${atSite})`);
		assert.deepEqual(r.violations, [], `round ${i}`);
	}
	r.stop();
});

test("the guest: 3 MB up and 3 MB down one proxied connection arrive whole and in order, then both ends close cleanly", async () => {
	const r = await rig();
	const up = pattern(3 << 20, 1);
	const down = pattern(3 << 20, 2);
	const t = await r.tab();
	await until(() => r.sites().length === 1, 5000, "a leg for the proxied connection");
	const site = r.sites()[0];
	const atSite: Buffer[] = [];
	let siteGot = 0;
	// The site answers once it has all of the upload, so the windows have to open in both directions to finish.
	site.on("data", (d) => {
		atSite.push(d);
		siteGot += d.length;
		if (siteGot === up.length) site.end(down);
	});
	const atTab: Buffer[] = [];
	t.on("data", (d) => atTab.push(d));
	let tabClosed = false;
	t.on("close", () => (tabClosed = true));
	t.write(up);
	await until(() => Buffer.concat(atTab).length === down.length, 20_000, "the download at the tab");
	assert.ok(Buffer.concat(atSite).equals(up), "the upload, in order");
	assert.ok(Buffer.concat(atTab).equals(down), "the download, in order");
	t.end();
	await until(() => tabClosed, 5000, "the tab closed after the site's end");
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: the site hanging up closes the tab, and later connections still work", async () => {
	const r = await rig();
	const t = await r.tab();
	await until(() => r.sites().length === 1, 5000, "a leg");
	let closed = false;
	t.on("close", () => (closed = true));
	// Chromium closes its connection when the other end has ended.
	t.on("end", () => t.end());
	t.write("hello");
	await sleep(100);
	r.sites()[0].destroy();
	await until(() => closed, 5000, "the tab closed");
	const u = await r.tab();
	await until(() => r.sites().length === 2, 5000, "a leg for a second connection");
	let got = "";
	r.sites()[1].on("data", (d) => (got += d));
	u.write("again");
	await until(() => got === "again", 5000, "data on the second stream");
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: a reset or a close from either end reaches the other within a second", async () => {
	for (const who of ["tab-reset", "tab-close", "site"]) {
		const r = await rig();
		const t = await r.tab();
		t.on("data", () => {});
		t.on("end", () => t.end());
		await until(() => r.sites().length === 1, 5000, "a leg");
		const site = r.sites()[0];
		site.on("data", () => {});
		site.on("end", () => site.end());
		let siteClosed = false,
			tabClosed = false;
		site.on("close", () => (siteClosed = true));
		t.on("close", () => (tabClosed = true));
		site.write(pattern(1 << 20, 1));
		t.write(pattern(1 << 20, 2));
		await sleep(100);
		if (who === "tab-reset") t.resetAndDestroy();
		else if (who === "tab-close") t.destroy();
		else site.destroy();
		await until(() => siteClosed && tabClosed, 1000, `${who}: both ends closed`);
		assert.deepEqual(r.violations, [], who);
		r.stop();
	}
});

/** A clean close must not lose the tail: the receiving side finishes what it holds before it ends its connection. */
test("the guest: an upload that ends arrives whole at a site that reads late", async () => {
	const r = await rig();
	const up = pattern(4 << 20, 3);
	const t = await r.tab();
	await until(() => r.sites().length === 1, 5000, "a leg for the proxied connection");
	const site = r.sites()[0];
	const atSite: Buffer[] = [];
	site.pause();
	site.on("data", (d) => atSite.push(d));
	setTimeout(() => site.resume(), 1500);
	t.end(up);
	await until(() => Buffer.concat(atSite).length >= up.length || r.violations.length > 0, 20_000, "the upload at the site");
	await sleep(300);
	assert.ok(Buffer.concat(atSite).equals(up), "every byte the page sent reached the site, in order");
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: a download the site ends arrives whole at a tab that reads late", async () => {
	const r = await rig();
	const down = pattern(4 << 20, 4);
	const t = await r.tab();
	await until(() => r.sites().length === 1, 5000, "a leg for the proxied connection");
	const atTab: Buffer[] = [];
	let got = 0;
	let paused = false;
	t.on("data", (d) => {
		atTab.push(d);
		got += d.length;
		if (!paused && got > down.length - (1 << 20)) {
			paused = true;
			t.pause();
			setTimeout(() => t.resume(), 1500);
		}
	});
	t.write("x");
	r.sites()[0].end(down);
	await until(() => got >= down.length || r.violations.length > 0, 20_000, "the download at the tab");
	await sleep(300);
	assert.ok(Buffer.concat(atTab).equals(down), "every byte the site sent reached the page, in order");
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: half-closes deliver the tail both ways (the tab ends first and the site then sends, and the site ends first and the tab then sends)", async () => {
	const data = pattern(4 << 20, 5);
	for (const first of ["tab", "site"]) {
		const r = await rig();
		const t = await r.tab();
		await until(() => r.sites().length === 1, 5000, "a leg");
		const site = r.sites()[0];
		const atTab: Buffer[] = [];
		const atSite: Buffer[] = [];
		let tabEnd = false,
			siteEnd = false;
		t.on("data", (d) => atTab.push(d));
		t.on("end", () => (tabEnd = true));
		site.on("data", (d) => atSite.push(d));
		site.on("end", () => (siteEnd = true));
		if (first === "tab") {
			t.end("x");
			await until(() => siteEnd, 5000, "the site saw the tab's end");
			site.end(data);
			await until(() => tabEnd, 20_000, "the tab saw the site's end");
			assert.ok(Buffer.concat(atTab).equals(data), "the site's bytes after the tab's end");
		} else {
			site.end();
			await until(() => tabEnd, 5000, "the tab saw the site's end");
			t.end(data);
			await until(() => siteEnd, 20_000, "the site saw the tab's end");
			assert.ok(Buffer.concat(atSite).equals(data), "the tab's bytes after the site's end");
		}
		assert.deepEqual(r.violations, [], first);
		r.stop();
	}
});

test("the guest: both ends dying together leaves no leg on the host but DevTools", async () => {
	const r = await rig();
	const tabs: net.Socket[] = [];
	for (let i = 0; i < 12; i++) {
		const t = await r.tab();
		tabs.push(t);
		await until(() => r.sites().length === i + 1, 5000, "a leg");
		t.write(pattern(300_000, i));
		r.sites()[i].write(pattern(300_000, i + 50));
	}
	await sleep(100);
	tabs.forEach((t, i) => (t.destroy(), r.sites()[i].destroy()));
	await until(() => r.host().legs.size === 1, 5000, `only DevTools left (${r.host().legs.size})`);
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: of 80 tabs at once 64 get a leg, and the rest wait in the guest and get one as others close", async () => {
	const r = await rig();
	const tabs = await Promise.all(Array.from({ length: 80 }, () => r.tab()));
	for (const t of tabs) t.write("x");
	await until(() => r.sites().length >= 64, 10_000, "64 legs");
	await sleep(500);
	assert.equal(r.sites().length, 64, "no more than the stream limit");
	assert.equal(r.host().legs.size, 65);
	for (const t of tabs.slice(0, 16)) t.destroy();
	await until(() => r.sites().length === 80, 10_000, "the waiting tabs' legs");
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: 64 streams of 4 MB each way finish with no violation (the rates sit far above what this takes)", async () => {
	const r = await rig();
	const size = 4 << 20;
	const atSite = new Map<net.Socket, number>();
	let done = 0;
	const tabs = await Promise.all(Array.from({ length: 64 }, () => r.tab()));
	for (const t of tabs) {
		t.on("data", () => {});
		t.on("close", () => done++);
		t.end(Buffer.alloc(size, 7));
	}
	await until(() => r.sites().length === 64, 20_000, "64 legs");
	for (const s of r.sites()) {
		let got = 0;
		s.on("data", (d) => atSite.set(s, (got += d.length)));
		s.write(Buffer.alloc(size, 8));
		s.once("end", () => s.end());
	}
	await until(() => done === 64, 60_000, `all 64 closed (${done})`);
	assert.ok(r.sites().every((s) => atSite.get(s) === size), "every upload whole");
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: a host that holds the guest back for its rate does not let the guest's memory grow without bound: 64 tabs writing a byte at a time for 3 s add under 200 MB to it", { timeout: 60_000, skip: GUEST_RSS_NOISY_ON_LINUX }, async () => {
	// 200 small frames a second: the host reads the socket for a tenth of the time, and a guest that reads its tabs regardless queues it all (measured: 70 MB a second more at 64 tabs, without end until the container's limit).
	const r = await rig({ rates: { small: [100, 200] } });
	const rss = () => Number(execFileSync("ps", ["-o", "rss=", "-p", String(r.guest().pid)]).toString().trim()) / 1024;
	const tabs = await Promise.all(Array.from({ length: 64 }, () => r.tab()));
	for (const t of tabs) t.write("x");
	await until(() => r.sites().length === 64, 20_000, "64 legs");
	for (const s of r.sites()) s.on("data", () => {});
	const before = rss();
	const end = Date.now() + 3000;
	let written = 0;
	for (const t of tabs)
		void (async () => {
			const one = Buffer.from("y");
			while (Date.now() < end && !t.destroyed) {
				let ok = true;
				for (let i = 0; i < 500 && ok; i++) (ok = t.write(one)), written++;
				if (!ok) await new Promise((res) => (t.once("drain", res), t.once("close", res)));
				await new Promise((res) => setImmediate(res));
			}
		})();
	await sleep(3200);
	const grew = rss() - before;
	assert.ok(written > 1_000_000, `the tabs wrote (${written} bytes)`);
	assert.ok(r.host().waited() > 1000, "the host held the guest back");
	assert.ok(grew < 200, `the guest grew ${grew.toFixed(0)} MB`);
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest: at exactly 64 tabs, one that resets and one that opens at once, 200 times, loses no leg and breaks no rule (node counts a reset stream as open until the read it came in is done)", { timeout: 60_000 }, async () => {
	const r = await rig();
	try {
		// A site that ends when the tab does, so the stream is over and its slot free as soon as the tab is gone.
		const seen = new Set<net.Socket>();
		const watch = () => {
			for (const s of r.sites())
				if (!seen.has(s)) {
					seen.add(s);
					s.once("end", () => s.end());
					s.resume();
				}
		};
		const tabs = await Promise.all(Array.from({ length: 64 }, () => r.tab()));
		for (const t of tabs) t.write("x");
		await until(() => r.sites().length === 64, 10_000, "64 legs");
		watch();
		for (let i = 0; i < 200; i++) {
			tabs.shift()!.resetAndDestroy();
			const t = await r.tab();
			t.write("x");
			tabs.push(t);
			await until(() => (watch(), r.sites().length === 65 + i), 5000, `the leg of round ${i} (${r.sites().length} legs, ${r.violations.join()})`);
		}
		assert.deepEqual(r.violations, []);
	} finally {
		r.stop();
	}
});

// A site that never closes: the guest's end reaches it, it answers nothing and ends nothing. The slot is not held for ever.
test("a site that never ends its side after the page's end is cut, and the slot is free again", async () => {
	const r = await rig({ halfMs: 300 });
	const tabs = await Promise.all(Array.from({ length: 64 }, () => r.tab()));
	let closed = 0;
	for (const t of tabs) {
		t.on("close", () => closed++);
		t.on("data", () => {});
		t.end("CONNECT x:443 HTTP/1.1\r\n\r\n");
	}
	await until(() => closed === 64, 10_000, `the 64 tabs closed by the host (${closed})`);
	const before = r.sites().length;
	const more = await Promise.all(Array.from({ length: 32 }, () => r.tab()));
	for (const t of more) t.write("x");
	await until(() => r.sites().length === before + 32, 10_000, "legs for 32 new tabs");
	assert.deepEqual(r.violations, []);
	r.stop();
});

const heap = () => process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
test("a site that never reads while 64 tabs each send 16 MB holds the host to a bounded amount, and the tabs wait", async () => {
	const r = await rig();
	const base = heap();
	const tabs = await Promise.all(Array.from({ length: 64 }, () => r.tab()));
	const chunk = Buffer.alloc(64 * 1024, 0x61);
	for (const t of tabs) {
		let n = 0;
		const pump = () => {
			while (n < 16 << 20 && t.write(chunk)) n += chunk.length;
			if (n < 16 << 20) t.once("drain", pump);
		};
		pump();
	}
	await until(() => r.sites().length === 64, 10_000, "64 legs");
	for (const s of r.sites()) stopReading(s);
	let peak = 0;
	for (let i = 0; i < 6; i++) {
		await sleep(500);
		peak = Math.max(peak, heap() - base);
	}
	assert.ok(peak < 120 << 20, `${(peak / 2 ** 20).toFixed(0)} MB held`);
	assert.deepEqual(r.violations, []);
	assert.equal(r.host().legs.size, 65, "the streams are still there, held by their windows");
	r.stop();
});

test("a site that floods 64 tabs that never read holds the host to a bounded amount", async () => {
	const r = await rig();
	const base = heap();
	const tabs = await Promise.all(Array.from({ length: 64 }, () => r.tab()));
	for (const t of tabs) (t.write("x"), stopReading(t));
	await until(() => r.sites().length === 64, 10_000, "64 legs");
	const chunk = Buffer.alloc(64 * 1024, 0x62);
	for (const s of r.sites()) {
		const pump = () => {
			while (!s.destroyed && s.write(chunk));
		};
		s.on("drain", pump);
		pump();
	}
	let peak = 0;
	for (let i = 0; i < 6; i++) {
		await sleep(500);
		peak = Math.max(peak, heap() - base);
	}
	assert.ok(peak < 120 << 20, `${(peak / 2 ** 20).toFixed(0)} MB held`);
	assert.deepEqual(r.violations, []);
	r.stop();
});

test("the guest kills Chromium before it exits, whichever way it ends", async () => {
	for (const how of ["the host closes", "SIGTERM"]) {
		const pidFile = path.join(os.tmpdir(), `bgt-pid-${process.pid}-${how.length}`);
		// A stand-in that would live for ever: only the guest can end it.
		const r = await rig({}, false, `require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`);
		await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "", 5000, "the stand-in's pid");
		const pid = Number(fs.readFileSync(pidFile, "utf8"));
		const alive = () => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		assert.ok(alive());
		if (how === "SIGTERM") r.guest().kill("SIGTERM");
		else r.host().close();
		await until(() => !alive(), 5000, `the stand-in gone after: ${how}`);
		fs.rmSync(pidFile, { force: true });
		r.stop();
	}
});

test("the guest: a page that opens and resets connections at 800 a second, past the host's 300, does not queue DevTools: round trips stay under 1 s and the host never has to hold the guest back", async () => {
	const r = await rig({}, true);
	const cdp = r.cdp();
	let got = "";
	let answered: (() => void) | undefined;
	cdp.on("data", (d) => {
		got += d;
		if (got.includes("\0")) ((got = ""), answered?.());
	});
	const trip = async () => {
		const t = performance.now();
		await new Promise<void>((resolve, reject) => {
			answered = resolve;
			setTimeout(() => reject(new Error("DevTools did not answer in 20 s")), 20_000);
			cdp.write("{}\0");
		});
		return performance.now() - t;
	};
	let stop = false;
	let opened = 0;
	const churn = (async () => {
		while (!stop) {
			const t = await r.tab().catch(() => undefined);
			opened++;
			t?.resetAndDestroy();
			await sleep(1000 / 800);
		}
	})();
	const times: number[] = [];
	const end = performance.now() + 9000;
	while (performance.now() < end) {
		times.push(await trip());
		await sleep(250);
	}
	stop = true;
	await churn;
	times.sort((a, b) => a - b);
	const p95 = times[Math.floor(times.length * 0.95)];
	assert.ok(opened > 5000, `the page opened ${opened}`);
	assert.ok(p95 < 1000, `DevTools round trip p95 ${Math.round(p95)} ms, max ${Math.round(times.at(-1)!)}`);
	assert.deepEqual(r.violations, []);
	assert.ok(r.host().waited() < 1000, `the host held the guest back for ${Math.round(r.host().waited())} ms`);
});
