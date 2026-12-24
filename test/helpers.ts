// A scratch house and a runtime on the faux provider, for integration tests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { envelope, memoryStore } from "../src/keychain.ts";
import { loadConfig } from "../src/config.ts";
import { House, ulid } from "../src/house.ts";
import { loadAll } from "../src/persona.ts";
import type { Owner } from "../src/owner.ts";
import { installPlugins, loadPlugins, pluginEnv, type ToolCatalog } from "../src/plugin.ts";
import { Runtime, type RuntimeOptions } from "../src/runtime.ts";
import { reservedNames } from "../src/tools/index.ts";
import { after } from "node:test";

// A test that fails before it closes its runtime would keep the file's process alive; close what is left.
const opened: Runtime[] = [];
after(async () => {
	for (const rt of opened) await rt.close().catch(() => {});
});

/** The owner of a legacy house (what makeHouse makes by default) and of a new one. */
export const ALEX: Owner = { id: "alex", name: "Alex", named: true, why: "legacy" };
export const NEW_OWNER: Owner = { id: "owner", name: "the owner", named: false, why: "new" };

/** A test that runs a macOS program (sw_vers, sandbox-exec) names why it skips elsewhere. Prefer injecting the host (docs/testing.md) over skipping; the Linux contract is test/platform-runtime.test.ts. */
export const MAC_ONLY: string | false = process.platform !== "darwin" && "runs a macOS program; the Linux contract is in test/platform-runtime.test.ts";

/** The browser (Apple's `container`, a macOS-only tool) and its host's node:http2 over unix sockets are measured on a Mac; on Linux the transport differs (docs/known-issues.md), so the cases that pin that behaviour skip there. */
export const BROWSER_TRANSPORT_MAC_ONLY: string | false = process.platform !== "darwin" && "the browser is macOS-only, and node:http2 over unix sockets behaves differently on Linux (docs/known-issues.md)";

/** The guest's 64-tab memory test reads the guest's resident set with ps. src/browser-guest.js runs inside the Linux container in production, so Linux is the realistic place for it, and there the resident set swings by about 100 MB between samples (measured in Apple's `container`, Node 24, arm64: 197 to 215 MB at 3 s, 112 at 1 s, 124 to 126 at 9 s, 186 at 15 s; a guest that grew without bound would add 70 MB a second), so the 200 MB bound is inside the noise. Skipped off a Mac under this name until the test measures something steadier (docs/known-issues.md). */
export const GUEST_RSS_NOISY_ON_LINUX: string | false = process.platform !== "darwin" && "the guest's resident set swings by 100 MB on Linux, around the 200 MB bound (docs/known-issues.md); the guest itself is bounded";

/** A build copies its workspace with `cp -cR`, an APFS clone, and builds are refused off a Mac (docs/linux.md), so the build's happy path runs only on a Mac. */
export const BUILD_MAC_ONLY: string | false = process.platform !== "darwin" && "a build copies its workspace with cp -cR (APFS), and builds are refused off a Mac (docs/linux.md)";

/** The voice plugin is not in the public repository (.private in the private one): a test that runs on it skips there. */
export const NO_VOICE: string | false = !fs.existsSync(path.join(import.meta.dirname, "..", "plugins", "voice")) && "the voice plugin is not in this repository";

/** The plugin that gives a house the owner's six tools (plugins/local-tools). */
export const LOCAL_TOOLS = path.join(import.meta.dirname, "..", "plugins", "local-tools");
/** The tasks plugin: tasks and the Board (plugins/tasks). */
export const TASKS_DIR = path.join(import.meta.dirname, "..", "plugins", "tasks");
import { boardOf } from "../plugins/tasks/index.ts";
import type { BoardHost } from "../plugins/tasks/board.ts";

/**
 * What the tasks plugin's board needs of a house, made from the house directly (no runtime): the personas as loaded, and its mail writing the message
 * as the core's plugin mail does (src/plugin-house.ts). For the board's own tests.
 */
export function boardHost(house: House, o: { hopLimit?: number; daily?: number; log?: (line: string) => void; now?: () => number } = {}): BoardHost {
	const now = o.now ?? Date.now;
	return {
		owner: { id: house.owner.id, name: house.owner.name },
		dataDir: path.join(house.runsDir(), "tasks"),
		hopLimit: o.hopLimit ?? 4,
		daily: () => o.daily ?? 20,
		now,
		log: o.log ?? (() => {}),
		personas: () => {
			const l = loadAll(house.root);
			return [...[...l.personas.values()].map((p) => ({ id: p.id, name: p.id, tools: [...p.tools], broken: false, admin: p.id === "admin", schedules: [...p.schedule] })), ...[...l.errors.keys()].map((id) => ({ id, name: id, tools: [], broken: true, admin: id === "admin", schedules: [] }))];
		},
		mail: {
			send: (m) => {
				if (house.exists(m.to, m.id)) return;
				house.write({ id: m.id, from: "bots", to: m.to, thread: m.thread, hop: m.hop, created: new Date(now()).toISOString(), kind: m.kind, plugin: "tasks", ...(m.data ? { data: { ...m.data } } : {}), ...(m.authors?.length ? { authors: [...m.authors] } : {}), ...(m.owner ? { owned: true as const } : {}) }, m.body);
			},
			exists: (box, id) => house.exists(box, id),
			waiting: (box, id) => fs.existsSync(path.join(house.inbox(box), `${id}.md`)),
		},
		changed: () => {},
	};
}

/** The tasks plugin's board of a running house (plugins/tasks), for a test that drives it directly. */
export const boardIn = (rt: { house: { root: string } }) => boardOf(path.join(rt.house.root, "work"));

/** What the local-tools plugin gives, for a test that calls check(), the toggles or a prompt builder by hand. */
export async function localCatalog(owner: Owner = ALEX): Promise<ToolCatalog> {
	const root = os.tmpdir();
	return installPlugins(await loadPlugins([LOCAL_TOOLS], root), pluginEnv({ owner, root } as never, () => {}, Date.now), reservedNames([])).catalog;
}

/** A 1x1 PNG, base64. */
export const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function persona(description: string, bots = "", body = "You answer briefly."): string {
	return `---\ndescription: ${description}\nbots:\n  budget: 20\n${bots}---\n${body}\n`;
}

/** A house with these personas (id → persona.md text) and bots.yaml settings. A legacy house (the default) has alex/inbox, a new one owner/inbox. */
export function makeHouse(personas: Record<string, string>, yaml = "", opts: { legacy?: boolean } = {}): House {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-rt-"));
	for (const d of [(opts.legacy ?? true) ? "alex/inbox" : "owner/inbox", "work", "runs"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
	fs.writeFileSync(path.join(dir, "bots.yaml"), yaml);
	for (const [id, text] of Object.entries(personas)) {
		fs.mkdirSync(path.join(dir, "personas", id, "inbox"), { recursive: true });
		fs.writeFileSync(path.join(dir, "personas", id, "persona.md"), text);
	}
	return new House(dir);
}

export function message(house: House, to: string, text: string, from: string = house.owner.id, extra: Record<string, unknown> = {}): string {
	const id = ulid();
	house.write({ id, from, to, thread: id, hop: 0, created: new Date().toISOString(), kind: "message", ...extra }, `${text}\n`);
	return id;
}

/** The persona a request is for, from the run prompt's "You are <id>." line. */
export function personaOfRequest(ctx: Parameters<FauxResponseFactory>[0]): string {
	for (const m of ctx.messages) {
		if (m.role !== "user") continue;
		const t = typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		const hit = /You are (?:.+? \(id ([a-z0-9_:-]+)\)|([a-z0-9_:-]+))\./.exec(t);
		if (hit) return hit[1] ?? hit[2];
	}
	return "?";
}

export const lastRole = (ctx: Parameters<FauxResponseFactory>[0]) => ctx.messages.at(-1)?.role;

/** A model that answers every run with one bots_send to alex, then a line of text; `hold` ms between the two. */
export function replier(hold = 0, track?: { inFlight: number; max: number }): FauxResponseFactory {
	return async (ctx) => {
		const who = personaOfRequest(ctx);
		if (lastRole(ctx) === "user") {
			if (track) {
				track.inFlight++;
				track.max = Math.max(track.max, track.inFlight);
			}
			return fauxAssistantMessage([fauxToolCall("bots_send", { to: "alex", text: `hello from ${who}` })], { stopReason: "toolUse" });
		}
		if (hold) await sleep(hold);
		if (track) track.inFlight--;
		return fauxAssistantMessage([fauxText(`${who} answered alex.`)]);
	};
}

export type TestRuntime = { rt: Runtime; faux: ReturnType<typeof fauxProvider>; logs: string[] };

/** A runtime over the house on a fresh faux provider; `steps` are its responses. */
/**
 * The words check (src/call-check.ts) asks the model in a run Alex started that read through a connection. A test that does not script it
 * gets a no at once, without taking a reply meant for the run: set `scripted` to have the check take the next reply like any call.
 */
export const callCheck = { scripted: false };

export async function openRuntime(house: House, steps: FauxResponseFactory[] = [], extra: Partial<RuntimeOptions> = {}, faux = fauxProvider()): Promise<TestRuntime> {
	const models = createModels();
	models.setProvider(faux.provider);
	const complete = models.completeSimple.bind(models);
	models.completeSimple = ((model: never, ctx: { systemPrompt?: string }, options: never) =>
		!callCheck.scripted && ctx.systemPrompt?.includes("may make one call to an outside service now")
			? Promise.resolve(fauxAssistantMessage([fauxText('{"run": false, "why": "the test did not script the check"}')]))
			: complete(model, ctx as never, options)) as typeof models.completeSimple;
	faux.setResponses(steps);
	const model = faux.getModel();
	const logs: string[] = [];
	const config = loadConfig(house.root, {});
	// A house whose bots.yaml has no plugins: key loads none; the suite's houses get the owner's six tools and tasks unless a test says otherwise.
	const plugins = extra.plugins ?? (config.plugins === undefined ? await loadPlugins([LOCAL_TOOLS, TASKS_DIR], house.root) : undefined);
	const rt = await Runtime.open({
		config,
		models,
		model: { provider: model.provider, modelId: model.id },
		log: (l) => logs.push(l),
		sweepMs: 100,
		// No MCP servers unless a test gives some: never Alex's ~/.pi/agent/mcp.json.
		mcp: { config: { file: "(test)", servers: new Map(), skipped: [] } },
		// No connections unless a test gives some: never Alex's connections.json or Keychain.
		connections: { config: { file: "(test)", connections: new Map(), invalid: new Map() }, secrets: memoryStore() },
		// No browser CLI unless a test gives one: never the container tool of this Mac.
		browser: { cli: [] },
		// Nor one for the container shell.
		container: { cli: [] },
		// The suite's computer is a Mac unless a test passes `host` (the platform tests do): the same houses and the same pins on every machine.
		host: { os: "darwin", arch: "arm64" },
		...extra,
		...(plugins ? { plugins } : {}),
	});
	opened.push(rt);
	return { rt, faux, logs };
}

/** Polls until `ok` holds or `ms` pass. */
export async function until(ok: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await ok()) return;
		await sleep(25);
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Messages in a persona's (or alex's) inbox and its done/, as parsed files. */
export function delivered(house: House, who: string) {
	const out: { meta: Record<string, unknown>; body: string }[] = [];
	for (const d of [house.inbox(who), path.join(house.inbox(who), "done")]) {
		if (!fs.existsSync(d)) continue;
		for (const n of fs.readdirSync(d)) {
			if (!n.endsWith(".md") || n.startsWith(".")) continue;
			const text = fs.readFileSync(path.join(d, n), "utf8");
			const meta: Record<string, unknown> = {};
			const head = text.split("\n---\n")[0].replace(/^---\n/, "");
			for (const line of head.split("\n")) {
				const i = line.indexOf(": ");
				if (i > 0) meta[line.slice(0, i)] = JSON.parse(line.slice(i + 2));
			}
			out.push({ meta, body: text.slice(text.indexOf("\n---\n", 4) + 5) });
		}
	}
	return out;
}

export type ToolResult = { name: string; text: string; isError: boolean };

/**
 * One run of `persona` in which the model calls `calls` in one round, then answers; returns each call's result as the
 * model saw it. The message that wakes the persona comes from `from`.
 */
export async function callTools(house: House, who: string, calls: [string, JsonObject][], from: string = house.owner.id, extra: Partial<RuntimeOptions> = {}): Promise<ToolResult[]> {
	message(house, who, "test", from);
	let results: ToolResult[] | undefined;
	const { rt } = await openRuntime(house, [
		async () => fauxAssistantMessage(calls.map(([name, args], i) => fauxToolCall(name, args, { id: `call-${i}` })), { stopReason: "toolUse" }),
		async (ctx) => {
			// This run's results: after the last assistant message (the conversation goes on from earlier runs).
			const lastAssistant = ctx.messages.findLastIndex((m) => m.role === "assistant");
			results = ctx.messages
				.slice(lastAssistant + 1)
				.filter((m) => m.role === "toolResult")
				.map((m) => {
					const r = m as unknown as { toolName: string; isError: boolean; content: { type: string; text?: string }[] };
					return { name: r.toolName, isError: r.isError, text: r.content.map((c) => c.text ?? "").join("") };
				});
			return fauxAssistantMessage([fauxText("done")]);
		},
	], extra);
	rt.start();
	await until(() => results !== undefined, 10_000, "the tool results");
	await until(() => rt.active.size === 0, 10_000, "the run to end");
	await rt.close();
	return results!;
}

/**
 * A stand-in for /usr/bin/security in `dir`: find-generic-password (-w or not; exit 44 for a missing item),
 * `-i` reading add-generic-password / delete-generic-password lines from stdin, and delete-generic-password, over
 * `dir/db.json`. Every argv is logged to `dir/argv.log` (a value never belongs there), a file `dir/hang` makes every
 * call hang, `dir/locked` makes every call fail as a locked keychain, and an `-i` line over 4094 characters is cut as the
 * real one is (measured). Returns its path.
 */
export function fakeSecurity(dir: string): string {
	const bin = path.join(dir, "security");
	fs.writeFileSync(
		bin,
		`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const dbFile = path.join(dir, "db.json");
const db = fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, "utf8")) : {};
const save = () => fs.writeFileSync(dbFile, JSON.stringify(db));
fs.appendFileSync(path.join(dir, "argv.log"), JSON.stringify(process.argv.slice(2)) + "\\n");
if (fs.existsSync(path.join(dir, "hang"))) setTimeout(() => {}, 60000);
else if (fs.existsSync(path.join(dir, "locked"))) { console.error("security: SecKeychainSearchCopyNext: User interaction is not allowed."); process.exit(36); }
else {
	const opt = (a, f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
	const run = (a) => {
		const key = opt(a, "-s") + "/" + opt(a, "-a");
		if (a[0] === "find-generic-password") {
			if (!(key in db)) { console.error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain."); return 44; }
			if (a.includes("-w")) console.log(db[key]);
			return 0;
		}
		if (a[0] === "add-generic-password") { db[key] = Buffer.from(opt(a, "-X"), "hex").toString(); save(); return 0; }
		if (a[0] === "delete-generic-password") { if (!(key in db)) return 44; delete db[key]; save(); return 0; }
		console.error('security: unknown command "' + a[0] + '"'); return 1;
	};
	const sub = process.argv.slice(2);
	if (sub[0] === "-i") {
		let input = ""; process.stdin.setEncoding("utf8").on("data", (c) => (input += c)).on("end", () => {
			let code = 0;
			for (let line of input.split("\\n")) {
				if (!line) continue;
				if (line.length > 4094) { console.error('security: unknown command "' + line.slice(4094) + '"'); line = line.slice(0, 4094); code = 1; }
				code = run(line.split(" ")) || code;
			}
			process.exit(code);
		});
	} else process.exit(run(sub));
}
`,
		{ mode: 0o755 },
	);
	return bin;
}

/** The forms a secret can take on disk: as is, base64, hex, URL-encoded and the hex of the Keychain envelope. */
const forms = (s: string) => [s, Buffer.from(s).toString("base64"), Buffer.from(s).toString("hex"), encodeURIComponent(s), Buffer.from(envelope(s)).toString("hex")].filter((f, i, all) => f.length >= 6 && all.indexOf(f) === i);

/**
 * Every file under `roots` (the scratch house, the shell scratch folders; links are not followed, the SQLite files are
 * read as bytes) that holds one of `secrets`, in any of its forms: the relative path of each, empty when clean.
 */
export function scanForSecrets(roots: string[], secrets: string[]): string[] {
	const needles = secrets.flatMap(forms);
	const hits: string[] = [];
	// Other test files run at once and make and remove shell scratch folders: one gone between listing and reading is not a leak.
	const gone = (err: unknown) => {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	};
	const walk = (p: string) => {
		try {
			const st = fs.lstatSync(p, { throwIfNoEntry: false });
			if (!st) return;
			if (st.isDirectory()) for (const n of fs.readdirSync(p)) walk(path.join(p, n));
			else if (st.isFile()) {
				const text = fs.readFileSync(p).toString("latin1");
				if (needles.some((n) => text.includes(Buffer.from(n).toString("latin1")))) hits.push(p);
			}
		} catch (err) {
			gone(err);
		}
	};
	for (const r of roots) walk(r);
	return hits;
}

/** The shell scratch folders any runtime of this process left in the temp folder. */
export const shellScratches = (): string[] =>
	fs
		.readdirSync(os.tmpdir())
		.filter((n) => n.startsWith("bots-shell-"))
		.map((n) => path.join(os.tmpdir(), n));
