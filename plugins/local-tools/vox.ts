// vox: one line on the owner's speaker. A port of ~/.config/opencode/plugins/vox.js.
import { spawn } from "node:child_process";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { PluginEnv } from "../../src/plugin-api.ts";
import { HIDDEN } from "../../src/plugin-util.ts";
import { first, HOME, onPath, runOf } from "./exec.ts";

/** The vox program, or undefined when it is not installed here. */
export const voxBin = (): string | undefined => process.env.BOTS_VOX_BIN ?? first([...onPath("vox"), path.join(HOME, ".local", "bin", "vox"), "/opt/homebrew/bin/vox"]);

export function voxTool(env: PluginEnv) {
	const n = env.owner.name;
	const { text } = env;
	const spokenIn = new Set<string>();
	const vox = defineTool({
		name: "vox",
		description: `Say one short line aloud on ${n}'s speaker, when it needs attention now. At most once a run; never for routine news.`,
		parameters: obj({ line: str({ description: "One sentence, 6 to 14 words, leading with what it is about." }) }),
		replay: "safe",
		execute: async ({ line }, api, context) => {
			const c = await env.caller(api, context);
			if (c.kind !== "persona") return text("Not spoken: workers do not speak.");
			const said = String(line ?? "").replace(/\s+/g, " ").trim();
			if (!said) return text("Not spoken: the line is empty.");
			if (said.length > 300 || HIDDEN.test(said)) return text("Not spoken: keep it to one plain sentence.");
			// At most once: an earlier attempt of this call that got this far may have spoken already.
			if ((await api.memo<string>("spoken", context)) !== undefined) return text(`Spoken: ${said}`);
			const run = runOf(c)?.id ?? "";
			if (spokenIn.has(run)) return text("Not spoken: one line a run.");
			const bin = voxBin();
			if (!bin) return text("Not spoken: vox is not installed on this machine.");
			await api.memo<string>("spoken", said, context);
			spokenIn.add(run);
			const child = spawn(bin, [], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
			child.on("error", () => {});
			child.stdin?.end(`${said}\n`);
			child.unref();
			env.log(`EVENT vox`);
			return text(`Spoken: ${said}`);
		},
	});
	return vox;
}
