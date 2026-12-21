// Local files. The Settings tab is the owner opt-in. No edits to persona.md and no shell access.
import type { HouseEnv, Plugin, PluginReply, PluginRequest } from "../../src/plugin-api.ts";
import { grantFile, localPaths, ownerFiles, removeFiles, type Store } from "./grants.ts";
import { fileTools } from "./tools.ts";
import path from "node:path";

const houses = new Map<string, HouseEnv & Store>();
function store(work: string) {
	const h = houses.get(work);
	if (!h) throw new Error("Local files could not start.");
	return h;
}

export function route(house: HouseEnv & Store, req: PluginRequest): PluginReply {
	const fail = (status: number, error: string) => ({ status, body: { error } });
	if (req.path !== "grants") return fail(404, "No such route.");
	const bots = house.personas().filter((p) => !p.broken).map(({ id, name }) => ({ id, name }));
	try {
		if (req.method === "POST") {
			if (!req.local) return fail(403, "Change grants on an owner device.");
			const b = (req.body ?? {}) as Record<string, unknown>;
			if (b.action === "grant" && typeof b.path === "string" && (b.persona === null || typeof b.persona === "string")) {
				if (b.persona === null && b.confirmAll !== true) return fail(400, "Confirm access for every current and future bot.");
				if (b.persona !== null && !bots.some((p) => p.id === b.persona)) return fail(404, "Unknown bot.");
				grantFile(house, b.persona, b.path);
			} else if (b.action === "revoke" && typeof b.id === "string") {
				if (!removeFiles(house, (g) => g.id === b.id)) return fail(404, "Grant no longer exists.");
			} else return fail(400, "Choose a file and who can read it, or a grant to revoke.");
			house.emit("changed");
		}
		return { body: { ...ownerFiles(house), bots, local: req.local } };
	} catch (err) {
		return fail(400, (err as Error).message);
	}
}

const plugin: Plugin = {
	name: "local-files",
	api: 18,
	description: "Share selected local files with one bot or every bot.",
	tools: (env) => fileTools(env, () => store(env.work)),
	optIns: [{
		name: "local_files", label: "Local files", line: "Reads files shared in Settings",
		guide: "local_files: use only keys from local_list.",
		tools: ["local_list", "local_read"],
		granted: (env, id) => localPaths(store(env.work), id).length > 0,
	}],
	house(env) {
		const house = { ...env, root: path.dirname(env.work) };
		houses.set(env.work, house);
		return { forget(id) { if (removeFiles(house, (g) => g.persona === id)) env.emit("changed"); } };
	},
	start: (env) => ({ route: (req) => route(store(env.work), req) }),
	ui: "ui",
	pages: [{ id: "access", label: "Local files", module: "files.js", styles: ["files.css"], place: "settings" }],
};
export default plugin;
