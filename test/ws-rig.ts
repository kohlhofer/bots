// What the workspace tests share: a house with a workspace persona, the fake CLI of test/shell-fake.ts running the real workspace guest
// on the host, its /ws a folder of the test's and its slots' ports free on loopback.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { TestContext } from "node:test";
import { ShellBoxes } from "../src/shell-container.ts";
import { SLOTS, Workspaces, type WorkspaceOptions } from "../src/workspace.ts";
import { makeHouse, persona } from "./helpers.ts";
import { fakeBox } from "./shell-rig.ts";

/**
 * A first port with `n` free after it, on loopback: each slot of the guest listens on base + slot, but only while a command runs, so
 * a check that they are free says little. Ranges are below 32768, where neither macOS (49152) nor Linux (32768) hands out ports for
 * outgoing connections; each test process takes them in turn from a band of its own (by pid), so two suites running at once, or two
 * rigs of one test, do not get the same ports.
 */
const BAND = 64;
const BANDS = Math.floor((32768 - 20000) / BAND);
let next = 0;
export async function freeRange(n: number): Promise<number> {
	const band = 20000 + (process.pid % BANDS) * BAND;
	for (let tries = 0; tries < 50; tries++) {
		if (next + n > BAND) next = 0;
		const base = band + next;
		next += n;
		const servers: net.Server[] = [];
		const ok = await (async () => {
			for (let i = 0; i < n; i++) {
				const s = net.createServer();
				const up = await new Promise<boolean>((resolve) => (s.once("error", () => resolve(false)), s.listen(base + i, "127.0.0.1", () => resolve(true))));
				if (!up) return false;
				servers.push(s);
			}
			return true;
		})();
		await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
		if (ok) return base;
	}
	throw new Error("no free port range");
}

export async function wsRig(t: TestContext, over: WorkspaceOptions = {}) {
	const house = makeHouse({ kb: persona("K.", "  tools: [shell]\n  runs_on: workspace\n") });
	// Registered before fakeBox's, since hooks run in order: the guest is stopped before its folder is removed under it.
	let ws: Workspaces | undefined;
	let boxes: ShellBoxes | undefined;
	t.after(async () => {
		await ws?.closeAll();
		await boxes?.closeAll();
		fs.rmSync(house.root, { recursive: true, force: true });
	});
	const { dir, gtmp, options } = await fakeBox(t);
	// One range for both, so the two never overlap.
	const proxyBase = await freeRange(2 * SLOTS);
	const connBase = proxyBase + SLOTS;
	// The fake starts the guest with these as its bases; the guest's /ws is a folder of the test's.
	fs.writeFileSync(path.join(dir, "guest.json"), JSON.stringify({ tmp: gtmp, proxy: proxyBase, conn: connBase }));
	const root = path.join(dir, "ws");
	fs.mkdirSync(root);
	boxes = new ShellBoxes({ root: house.root, ...options });
	ws = new Workspaces(boxes, { guestRoot: root, proxyBase, connBase, ...over });
	return { house, dir, boxes, ws, root, proxyBase, connBase, gtmp };
}
