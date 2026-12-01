// A response of 1 MB and more through the container shell's whole path (guest, mux, egress) arrives whole: a body of about 450 KB or more
// used to lose its last tens of KB (src/egress.ts, the tunnel's early destroy). The fake CLI runs the real guest on this host.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { bigSite, GUEST_CLIENT } from "./big-site.ts";
import { rig, spec } from "./shell-rig.ts";

test("bodies of 500 KB, 1 MB and 8 MB arrive whole through a command's proxy", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sb-"));
	const { site, ca, port } = await bigSite(dir);
	t.after(() => (site.close(), fs.rmSync(dir, { recursive: true, force: true })));
	const r = await rig(t, { egress: { port, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	fs.writeFileSync(path.join(dir, "client.js"), GUEST_CLIENT);
	const out = await r.boxes.run(r.house, "kb", spec({ read: [dir] }), `CA=${path.join(dir, "c.pem")} ${JSON.stringify(process.execPath)} ${path.join(dir, "client.js")} ${r.port} ${port} 500000 1000000 8000000`, 60_000);
	assert.equal(out.exit_code, 0, JSON.stringify(out));
	assert.deepEqual(out.stdout.split("\n"), ["500000 500000 END", "1000000 1000000 END", "8000000 8000000 END"]);
	void ca;
});
