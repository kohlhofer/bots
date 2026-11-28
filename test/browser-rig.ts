// Parts shared by the tests that run the real guest (src/browser-guest.js) against the host in this process: no container.
// "Chromium" is a stand-in that reads DevTools on fd 3 and writes on fd 4 (echoing when asked). Nothing a test starts may
// outlive it: the guest exits when its stdin, a pipe to this process, closes; the stand-in exits when the guest's end of its
// fd 3 closes (the guest dying, however it dies) or when it is orphaned; and every child is killed at the end of the run.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

const children = new Set<ChildProcess>();
/** Kills every guest this process started; the end of a run and any teardown call it. */
export const killGuests = () => {
	for (const c of children) {
		try {
			c.kill("SIGKILL");
		} catch {}
	}
	children.clear();
};
process.on("exit", killGuests);

/** The stand-in for Chromium. */
export const stubChromium = (echo = false) =>
	`const net=require("node:net");const r=new net.Socket({fd:3,readable:true,writable:false});const w=new net.Socket({fd:4,readable:false,writable:true});r.on("error",()=>process.exit(0));w.on("error",()=>process.exit(0));${echo ? "r.pipe(w);" : "r.resume();"}r.on("end",()=>process.exit(0));setInterval(()=>process.ppid===1&&process.exit(0),200);`;

export const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

/** The guest with what only exists in the container swapped; each swap must apply, or the test would run something else. */
export function guestSource(sock: string, port: number, stub = stubChromium()): string {
	let src = fs.readFileSync(new URL("../src/browser-guest.js", import.meta.url), "utf8");
	const swap = (re: RegExp | string, to: string) => {
		const next = src.replace(re, to);
		assert.notEqual(next, src, `the guest no longer contains ${re}`);
		src = next;
	};
	swap(/"\/ms-playwright[^"]+"/, JSON.stringify(process.execPath));
	swap(/\["--headless"[^\]]+\]/, JSON.stringify(["-e", stub]));
	swap('"/run/s.sock"', JSON.stringify(sock));
	swap(".listen(3128,", `.listen(${port},`);
	return `process.stdin.on("end",()=>process.exit(0));process.stdin.on("error",()=>process.exit(0));process.stdin.resume();\n` + src;
}

export function startGuest(sock: string, port: number, stub?: string): ChildProcess {
	const guest = spawn(process.execPath, ["-e", guestSource(sock, port, stub)], { stdio: ["pipe", "ignore", "ignore"] });
	children.add(guest);
	guest.once("exit", () => children.delete(guest));
	guest.stdin!.on("error", () => {});
	return guest;
}

/** A server on `path` for the guest's one connection: its first byte "M" is taken, the rest stays unread, and `make` gets the connection paused (as src/browser.ts hands it over). */
export async function serveM(path: string, make: (c: net.Socket) => void): Promise<net.Server> {
	const server = net.createServer((c) => {
		c.on("error", () => {});
		c.once("data", (b) => {
			c.pause();
			if (b.length > 1) c.unshift(b.subarray(1));
			if (b[0] !== 0x4d) return void c.destroy();
			make(c);
		});
	});
	await new Promise<void>((r) => server.listen(path, r));
	return server;
}
