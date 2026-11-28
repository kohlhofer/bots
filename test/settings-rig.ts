// A runtime on a scratch house with a real listener, a clock a test moves, and hooks standing in for what only the real process can do (its
// supervisor, the restart, the child that loads plugins). Shared by the Settings write tests.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { currentSha } from "../src/config-apply.ts";
import { type SettingsHooks } from "../src/settings-write.ts";
import { listen } from "../src/web.ts";
import type { House } from "../src/house.ts";
import { makeHouse, openRuntime } from "./helpers.ts";
import { loadPlugins } from "../src/plugin.ts";

export const TOKEN = "t".repeat(64);
export const MOON = path.join(import.meta.dirname, "..", "plugins", "moon");
export const FIXTURES = path.join(import.meta.dirname, "fixtures", "plugins");

export const freePort = () =>
	new Promise<number>((resolve) => {
		const s = net.createServer().listen(0, "127.0.0.1", () => {
			const p = (s.address() as net.AddressInfo).port;
			s.close(() => resolve(p));
		});
	});

export type Answer = { status: number; body: any; headers: http.IncomingHttpHeaders };

export async function rig(opts: { yaml?: string; personas?: Record<string, string>; hooks?: SettingsHooks; plugins?: string[]; startedAgo?: number; /** Makes fixtures in the house and says where the picker's two folders are. */ prepare?: (root: string) => { house: string; repo: string } } = {}) {
	const house: House = makeHouse(opts.personas ?? {}, opts.yaml ?? "# the house\nconcurrency: 1  # runs at once\nhop_limit: 4\n");
	const clock = { t: Date.now() };
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-sw-home-"));
	const plugins = opts.plugins ? await loadPlugins(opts.plugins, house.root) : undefined;
	const { rt } = await openRuntime(house, [], { now: () => clock.t, env: { HOME: home }, ...(plugins ? { plugins } : {}) });
	const folders = opts.prepare?.(house.root);
	const restarts: string[] = [];
	const hooks: SettingsHooks = { restart: () => restarts.push("restart"), supervisor: () => ({ state: "supervised", sup: { kind: "launchd", label: "local.bots" } }), pluginsJson: async () => ({ ok: true, listed: 0, only: null, plugins: [], persona_errors: [], persona_missing: [], start_refusal: null }), headSha: () => rt.sha, flushMs: 5, home, ...(folders ? { folders } : {}), ...opts.hooks };
	const port = await freePort();
	const web = await listen({ ...rt.config, port }, TOKEN, hooks);
	web.attach(rt);
	/** One request, with the headers a test needs to change (a foreign Host, no token, another type). */
	const call = (method: string, route: string, body?: unknown, o: { headers?: Record<string, string>; raw?: string; token?: boolean } = {}) =>
		new Promise<Answer>((resolve, reject) => {
			const text = o.raw ?? (body === undefined ? undefined : JSON.stringify(body));
			const req = http.request(
				{ host: "127.0.0.1", port, path: route, method, headers: { host: `127.0.0.1:${port}`, ...(o.token === false ? {} : { authorization: `Bearer ${TOKEN}` }), ...(text === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) }), ...o.headers } },
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c) => chunks.push(c));
					res.on("end", () => {
						const t = Buffer.concat(chunks).toString("utf8");
						let b: unknown = t;
						try {
							b = JSON.parse(t);
						} catch {}
						resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers });
					});
				},
			);
			req.on("error", reject);
			req.end(text);
		});
	const root = house.root;
	return {
		house,
		root,
		rt,
		web,
		port,
		clock,
		hooks,
		restarts,
		home,
		call,
		get: () => call("GET", "/api/settings"),
		/** Past the first two minutes, as the restart route wants. */
		age: () => {
			clock.t += 121_000;
		},
		yaml: () => fs.readFileSync(path.join(root, "bots.yaml"), "utf8"),
		sha: () => currentSha(root),
		exists: (name: string) => fs.existsSync(path.join(root, name)),
		close: async () => {
			await web.close();
			await rt.close();
		},
	};
}
export type Rig = Awaited<ReturnType<typeof rig>>;
