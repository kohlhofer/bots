// `node src/cli.ts browser setup`: checks what the browser needs on this Mac, pulls the pinned image, and runs a smoke test
// with a real container. Prints each step; exit 1 at the first thing that is wrong, with the sentence that says what to do.
import { spawn } from "node:child_process";
import { CMD } from "./cmd-name.ts";
import { Browsers, IMAGE, SENTENCES, SmokeUnsafe, type BrowsersOptions } from "./browser.ts";
import { loadOwner } from "./owner.ts";
import { ensureTools } from "./ws-tools.ts";

const PULL_MS = 15 * 60_000;

export async function browserCommand(houseDir: string, args: string[], opts: Partial<BrowsersOptions> = {}): Promise<number> {
	if (args[0] !== "setup" || args.length > 1) {
		console.error(`usage: ${CMD} browser setup`);
		return 2;
	}
	const b = new Browsers({ root: houseDir, owner: loadOwner(houseDir), log: () => {}, ...opts });
	const state = await b.probe(true);
	// Everything but the image has to be right before there is anything to pull.
	if (state.state === "not_ready" && state.why !== SENTENCES.image) {
		console.error(state.why);
		return 1;
	}
	console.log("container tool: found, running");
	const bin = b.cliPath()!;
	console.log(`Pulling ${IMAGE} ...`);
	const code = await new Promise<number>((resolve) => {
		const child = spawn(bin, ["image", "pull", "--progress", "plain", IMAGE], { stdio: "inherit", env: { HOME: process.env.HOME ?? "/", PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } });
		const timer = setTimeout(() => child.kill("SIGKILL"), PULL_MS);
		child.on("error", () => resolve(1));
		child.on("exit", (c) => (clearTimeout(timer), resolve(c ?? 1)));
	});
	const image = code === 0 ? await b.imageState() : "absent";
	if (image === "shape") {
		console.error(SENTENCES.shape);
		return 1;
	}
	if (image !== "present") {
		console.error("The image did not pull. Check the network, then run this again.");
		return 1;
	}
	console.log("image: present");
	// The installers workspaces carry (src/ws-tools.ts); a workspace also fetches them at its first start, so a failure here stops nothing.
	if (!opts.cli) console.log((await ensureTools()) ? "workspace tools: uv and pixi ready" : "workspace tools: not fetched now; a workspace fetches them at its first start");
	try {
		const product = await b.smoke();
		console.log(`smoke test: ${product} started, DevTools answered, a name that is this Mac was refused, the guest has only lo and no route out of its own, the address guard refused a name that resolves to loopback`);
	} catch (err) {
		console.error(`smoke test failed: ${(err as Error).message.replace(/\.$/, "")}. Run \`container ls -a\` to see what is left, then run this again.${err instanceof SmokeUnsafe ? " Do not give a persona the browser until this passes." : ""}`);
		await b.closeAll();
		return 1;
	}
	await b.closeAll();
	console.log("The browser is ready. The Setup page shows it within a minute; reload it.");
	return 0;
}
