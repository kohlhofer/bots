// What the container shell's tests share: a house, the fake CLI of test/shell-fake.ts and a ShellBoxes that uses it, with the
// guest's listeners on free ports, a guest /tmp of its own and an empty home for git's identity.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { House } from "../src/house.ts";
import type { ShellSpec } from "../src/shell-box.ts";
import { ShellBoxes, type ShellBoxesOptions } from "../src/shell-container.ts";
import { makeHouse, persona } from "./helpers.ts";
import { calls, fakeShellContainer } from "./shell-fake.ts";

export const real = (p: string) => fs.realpathSync.native(p);
export const spec = (over: Partial<ShellSpec> = {}): ShellSpec => ({ write: [], read: [], hosts: [], env: [], secrets: [], connections: [], ...over });
/** A folder outside the house a persona may be given. */
export const outside = (t: TestContext) => {
	const d = real(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sc-out-")));
	t.after(() => fs.rmSync(d, { recursive: true, force: true }));
	return d;
};
export const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer();
		s.listen(0, "127.0.0.1", () => {
			const port = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(port));
		});
	});

export type Rig = { house: House; dir: string; boxes: ShellBoxes; port: number; conn: number; gtmp: string; work: string; home: string; sockets: string };
/** A house with one persona, the fake CLI in its own folder, and a ShellBoxes that uses it. The sockets' folders are made in `sockets`, a short path of its own (a unix socket's path stays under 100 bytes), so another test's are not in the way. */
export async function rig(t: TestContext, over: Partial<ShellBoxesOptions> = {}): Promise<Rig> {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n") });
	const { dir, port, conn, gtmp, home, sockets, options } = await fakeBox(t);
	const boxes = new ShellBoxes({ root: house.root, ...options, ...over });
	t.after(async () => {
		await boxes.closeAll();
		fs.rmSync(house.root, { recursive: true, force: true });
	});
	return { house, dir, boxes, port, conn, gtmp, work: real(path.join(house.root, "work")), home, sockets };
}

/** The last `run` call, without the guest's text (its last argument). */
export const lastRun = (dir: string) => {
	const run = calls(dir).filter((a) => a[0] === "run").at(-1)!;
	return run.slice(0, -1);
};
/** Every value that follows `flag` in an argv. */
export const values = (argv: string[], flag: string) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));
export const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
/** Runs a node script as a command: the CLI is the host's own node, which a command on the host can run. */
export const script = (dir: string, name: string, text: string) => {
	const file = path.join(dir, name);
	fs.writeFileSync(file, text);
	return `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;
};
/** CONNECTs through the guest's proxy to a target, and with `n` bytes sent expects them echoed back. */
export const CONNECT = `
const net = require("node:net");
const [port, target, n, hold] = process.argv.slice(2);
const want = Number(n || 0);
const s = net.connect(Number(port), "127.0.0.1");
let head = "", phase = 0, got = 0;
s.on("data", (d) => {
	if (phase === 0) {
		head += d;
		const i = head.indexOf("\\r\\n\\r\\n");
		if (i < 0) return;
		console.log(head.split("\\r\\n")[0]);
		phase = 1;
		got += head.length - i - 4;
		if (!/ 200 /.test(head.split("\\r\\n")[0]) || !want) return s.end();
		s.write(Buffer.alloc(want, 97));
	} else got += d.length;
	if (phase === 1 && want && got >= want) { console.log("echoed " + got); setTimeout(() => s.end(), Number(hold || 0)); }
});
s.on("close", () => process.exit(0));
s.on("error", (e) => (console.log("error " + e.code), process.exit(0)));
s.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n");
`;
/** A TCP echo server on loopback: its port. */
export async function echoServer(t: TestContext) {
	const s = net.createServer((c) => (c.on("error", () => {}), c.pipe(c)));
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	t.after(() => s.close());
	return (s.address() as net.AddressInfo).port;
}

/**
 * The options of a ShellBoxes (or of a Runtime's `container`) that use the fake CLI in a folder of its own, the guest's listeners on free
 * ports and a guest /tmp, an empty home and a sockets folder of their own; everything is removed when the test ends.
 */
export async function fakeBox(t: TestContext) {
	const dir = real(fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sc-")));
	const bin = fakeShellContainer(dir);
	const port = await freePort();
	const conn = await freePort();
	const gtmp = path.join(dir, "guest-tmp");
	const home = path.join(dir, "home");
	fs.mkdirSync(home);
	fs.writeFileSync(path.join(dir, "guest.json"), JSON.stringify({ tmp: gtmp, proxy: port, conn }));
	const sockets = fs.mkdtempSync("/tmp/pibots-sd-");
	t.after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(sockets, { recursive: true, force: true });
	});
	const options: Omit<ShellBoxesOptions, "root"> = { cli: [bin], platform: "darwin-arm64", proxyPort: port, connPort: conn, guestTmp: gtmp, home, tmp: sockets, stepMs: 3000 };
	return { dir, port, conn, gtmp, home, sockets, options };
}

/** The names the fake lists, hermes included. */
export const listed = (dir: string): string[] => {
	const out = execFileSync(path.join(dir, "container"), ["ls", "-a", "--format", "json"], { encoding: "utf8" });
	return (JSON.parse(out) as { configuration: { id: string } }[]).map((c) => c.configuration.id);
};
