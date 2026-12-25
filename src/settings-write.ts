// The Settings page's writes: the routes that stage a change to bots.yaml, apply it and restart, and the `edit` block GET /api/settings carries.
// Nothing here writes bots.yaml except `applyCandidate` (src/config-apply.ts), which only the restart route calls: every other route stages a candidate
// in runs/. Every write needs the bearer token (checked before a route is reached), this computer's own browser, a JSON body of at most 64 KB read
// within 10 seconds, one write at a time and at most 30 in 10 minutes. No route takes a path from the client.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import type http from "node:http";
import path from "node:path";
import YAML from "yaml";
import { applyCandidate, clearReverted, currentSha, dropCandidate, readCandidate, readMarker, readReverted, readYaml, writeCandidate, type Candidate } from "./config-apply.ts";
import { edit, EditRefused, type FolderList, type Op } from "./config-edit.ts";
import { formatDuration, parseConfig, readConfigText, resolveSpec, type Config } from "./config.ts";
import { fingerprint, foldersOf, offers, resolveChoice, specFor, stableDir, type Folders } from "./plugin-folder.ts";
import { tilde } from "./settings.ts";
import { escapeControls, sha256 } from "./text.ts";
import { limitValue, changeLabels, changeOps, changedKeys, CORE_PAGE_MODEL_KEYS, deepKeys, keyFileClash, LIMITS, modelOps, pageKey, SWITCH_DROPS, switchOps, type ModelAt, type PluginField } from "./settings-fields.ts";
import { DEFAULT_KIND, PROVIDER_DIRS, providerFor, providers } from "./providers.ts";
import { catalogModels } from "./catalog.ts";
import { readSignIn, realLogin, signOut, SignIns } from "./signin.ts";
import type { PluginProvider, ProviderEndpoint } from "./plugin-api.ts";
import type { ModelSettings } from "./model.ts";
import { unified } from "./diff.ts";
import { KEY_OVER_HTTP, keyOverPlainHttp, listModels, resolveModel } from "./model.ts";
import { ensureOwnDir, isKeyFileName, KEY_FILE_RULE } from "./secret-file.ts";
import { writeAtomic } from "./fsx.ts";
import { judgePlugins, type PluginsJson } from "./plugin-cli.ts";
import { bundledOn, claimable, claimRefusal, firstLine, startRefusal } from "./plugin.ts";
import { readSettingsCard, settingsCardHash } from "./settings-card.ts";
import { bundledOffers, offered as offeredNow, settingFields, type Offer } from "./settings-offers.ts";
import { CORE_OPT_INS } from "./persona.ts";
import { headSha, type Runtime } from "./runtime.ts";
import { CHECKOUT, realOr } from "./shell-box.ts";
import { detectSupervisor, supervisorName, thisProcess, type Detected } from "./supervisor.ts";
import type { UpdateCheck } from "./update-check.ts";
import { checkView, copyOf, performUpdate, updateUnsettled, updateView, run as runProgram, type Copy, type Fetch, type UpdateView } from "./release.ts";
import { fromOwnerDevice, json, jsonOf, type PageTokens } from "./web-http.ts";

type Res = http.ServerResponse;
/** What of the runtime the Settings routes use. */
export type SettingsHost = Pick<Runtime, "house" | "bus" | "busyWith" | "config" | "displayName" | "holdForRestart" | "log" | "model" | "now" | "personas" | "plugins" | "settingsCardStaged" | "sha" | "upAt">;

/** A process that has run less than this long is not restarted from the page: a start that has not lasted a minute counts as a failed one (src/config-apply.ts), and the launcher of an update counts it too. */
export const MIN_UPTIME_MS = 120_000;
const BODY_MAX = 64 * 1024;
const READ_MS = 10_000;
const WINDOW_MS = 10 * 60_000;
const MAX_WRITES = 30;
/** Calls that only read (List models, finding local servers, a sign-in's status) have their own budget and skip the lock: the page polls a sign-in every two seconds. */
const MAX_READS = 600;
/** After the answer is sent, so it reaches the browser before the web server closes every connection. */
const FLUSH_MS = 300;
const CHECK_MS = 45_000;

/** What the routes need that only the process that started the server can give; a test gives its own. */
export type SettingsHooks = {
	/** Closes the runtime as a normal shutdown does and exits with the restart status. */
	restart?: () => void;
	/** Whether something starts this process again when it exits. */
	supervisor?: () => Detected;
	/** `plugins --json` run in a child process against the house's bots.yaml as it is on disk, or against one folder. */
	pluginsJson?: (house: string, folder?: string) => Promise<PluginsJson | undefined>;
	/** HEAD of the checkout bots runs from. */
	headSha?: () => string | null;
	/** The sha256 of bots.yaml when this process read it. */
	startSha?: string;
	flushMs?: number;
	/** The two folders the plugin picker offers from; a test gives scratch ones. */
	folders?: Folders;
	/** The home folder `~/` means: HOME. */
	home?: string;
	/** The copy of bots that runs (src/release.ts); a test gives its own. */
	copy?: Copy;
	/** What an update does; default: performUpdate with the network and npm. */
	update?: (copy: Copy, to: string | undefined) => Promise<{ from: string; to: string }>;
	/** Asks GitHub for the latest release; default: fetch. */
	fetch?: Fetch;
	/** Lists a server's models for the Model form; default: listModels. */
	listModels?: typeof listModels;
	/** The model sign-ins (src/signin.ts); default: the real one, through pi-ai and OpenAI's page. */
	signIns?: SignIns;
	/** Asks the local model servers whether they run, for Settings, Model's "Found on this computer"; default: fetch. */
	detectFetch?: typeof fetch;
};

/** The model servers an owner most often runs on the same computer, asked by POST /api/settings/model/detect. */
export const LOCAL_SERVERS = [
	{ label: "LM Studio", base_url: "http://127.0.0.1:1234/v1" },
	{ label: "Ollama", base_url: "http://127.0.0.1:11434/v1" },
] as const;

/** How long an answer from GitHub about the latest release is reused. */
const UPDATE_CHECK_MS = 10 * 60_000;

/**
 * Runs `node src/cli.ts plugins --json-file=<file> [folder]` as the runtime would load them, in a child that is killed after 45 seconds. The report
 * is read from the file, never from what the child prints: a plugin's code runs in that child and can print anything, a last line of JSON included.
 * (It could also write the file; what that cannot get past is the next start, which loads the plugins itself and reverts a file that does not load.)
 */
export function runPluginsJson(house: string, folder?: string): Promise<PluginsJson | undefined> {
	return new Promise((resolve) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-check-"));
		const file = path.join(dir, "report.json");
		let killed = false;
		const done = (v: PluginsJson | undefined) => {
			clearTimeout(timer);
			let said: PluginsJson | undefined = v;
			if (!killed && !said) {
				try {
					said = JSON.parse(fs.readFileSync(file, "utf8")) as PluginsJson;
				} catch {}
			}
			fs.rmSync(dir, { recursive: true, force: true });
			resolve(said);
		};
		const child = spawn(process.execPath, [path.join(CHECKOUT, "src", "cli.ts"), "plugins", `--json-file=${file}`, ...(folder ? [folder] : [])], { cwd: CHECKOUT, env: { ...process.env, BOTS_HOUSE: house }, stdio: "ignore" });
		const timer = setTimeout(() => {
			killed = true;
			child.kill("SIGKILL");
		}, CHECK_MS);
		child.on("error", () => done(undefined));
		child.on("close", () => done(killed ? { ok: false, error: `it did not finish loading within ${CHECK_MS / 1000} seconds` } : undefined));
	});
}

export type Helpers = {
	config: Config;
	hooks: SettingsHooks;
	/** The page's own tokens, so a model key that is one of them is refused. */
	tokens?: PageTokens;
	/** The weekly look for a newer release, once the runtime is attached (src/web.ts). */
	weekly?: () => UpdateCheck | undefined;
};

/** A parser's sentence without the file it names, for the page. */
export const plain = (m: string): string => m.replace(/^parsing \S*bots\.yaml: /, "").replace(/^bots\.yaml: /, "");

/** A body the route reads: a JSON object. */
export type Body = Record<string, unknown>;

/** How long a look at a plugin folder stays good for adding it. */
const LOOK_MS = 30 * 60_000;

export function settingsWrites(h: Helpers) {
	const { config, hooks } = h;
	const home = hooks.home ?? process.env.HOME ?? "/";
	const homeEnv = { ...process.env, HOME: home };
	const signedIn = (kind: string) => {
		try {
			return !!readSignIn(kind, homeEnv);
		} catch {
			return false;
		}
	};
	const signIns = hooks.signIns ?? new SignIns((kind) => realLogin(providerFor(kind)?.catalog ?? "openai", kind, homeEnv), signedIn);
	const folders = hooks.folders ?? foldersOf(config.house, CHECKOUT);
	/** What the owner looked at, by choice: the hash of the folder and the name its plugin gave, until it is added or 30 minutes pass. */
	const looked = new Map<string, { hash: string; name: string; at: number }>();
	/** The key files the Model form wrote since this process started: List models may send their keys before bots.yaml names them. */
	const wroteKeys = new Set<string>();
	let writing = false;
	let restarting = false;
	const at: number[] = [];
	const readAt: number[] = [];
	const startSha = hooks.startSha ?? currentSha(config.house);
	// Read once: what supervises this process does not change while it runs, and the check on a Mac runs a program. An answer of "unknown" is only
	// remembered for a minute (the page reads it on every load), and the restart route asks again when it is the one that is remembered.
	let sup: { is: Detected; at: number } | undefined;
	const supervisor = (fresh = false): Detected => {
		if (hooks.supervisor) return hooks.supervisor();
		if (!sup || (sup.is.state === "unknown" && (fresh || Date.now() - sup.at > 60_000))) sup = { is: detectSupervisor(thisProcess()), at: Date.now() };
		return sup.is;
	};

	/**
	 * The guards every write shares, in order, then the handler with the parsed body. The handler's answer is `{status, body}`. Returns after the
	 * answer is sent. 403 comes before anything that reads the request, as on the Apps routes. A body `reads` says changes nothing counts against
	 * MAX_READS instead of MAX_WRITES and does not wait for the lock.
	 */
	async function guarded(r: SettingsHost, req: http.IncomingMessage, res: Res, keys: string[], run: (body: Body) => Promise<{ status: number; body: unknown }>, reads?: (body: Body) => boolean): Promise<void> {
		const reply = (status: number, body: unknown) => json(res, status, body, { "cache-control": "no-store" });
		const refuse = (status: number, message: string, extra: Body = {}) => reply(status, { error: message, ...extra });
		if (!fromOwnerDevice(config, req)) return refuse(403, `Settings are changed on the computer bots runs on, or from your own devices through Tailscale Serve. Open http://127.0.0.1:${config.port}/#/settings there.`);
		const read = await jsonOf(req, { max: BODY_MAX, ms: READ_MS, type: true, object: true });
		if (!read.ok) return refuse(read.status, read.error);
		const body = read.value as Body;
		const got = Object.keys(body);
		const extra = got.filter((k) => !keys.includes(k));
		if (extra.length) return refuse(400, `The body takes ${keys.map((k) => `"${k}"`).join(", ")}, not ${extra.map((k) => `"${k.slice(0, 40)}"`).join(", ")}.`);
		const now = r.now();
		if (reads?.(body)) {
			while (readAt.length && readAt[0] <= now - WINDOW_MS) readAt.shift();
			if (readAt.length >= MAX_READS) return refuse(429, "Too many requests in ten minutes. Try again later.");
			readAt.push(now);
			const out = await run(body);
			return reply(out.status, out.body);
		}
		while (at.length && at[0] <= now - WINDOW_MS) at.shift();
		if (writing || restarting || at.length >= MAX_WRITES) return refuse(429, writing || restarting ? "Another change is on its way. Try again in a moment." : "Too many changes in ten minutes. Try again later.");
		writing = true;
		at.push(now);
		try {
			const out = await run(body as Body);
			return reply(out.status, out.body);
		} finally {
			writing = false;
		}
	}

	const copy = hooks.copy ?? copyOf();
	let checked: { view: UpdateView; at: number } | undefined;
	/** The update card: what runs, and the latest release when it was asked for (by the Check button or `bots update`), cached for ten minutes. */
	async function updateState(r: SettingsHost, ask: boolean): Promise<UpdateView> {
		if (ask && (!checked || r.now() - checked.at > UPDATE_CHECK_MS || checked.view.error)) checked = { view: await checkView(copy, hooks.fetch, () => new Date(r.now()), undefined, r.house.root), at: r.now() };
		// The Go back check is the house's own, read each time: a start of a newer version can change it.
		const here = updateView(copy, undefined, r.house.root);
		if (checked) return { ...checked.view, previous: here.previous, previous_blocked: here.previous_blocked };
		// Nobody pressed Check since the start: what the weekly look found (src/update-check.ts) is offered the same way.
		const found = h.weekly?.()?.notice();
		return found ? { ...here, latest: { ...found, version: found.tag.slice(1), notes: "", published_at: null }, available: true, checked_at: h.weekly!()!.checkedAt() } : here;
	}

	/** POST /api/settings/update {to}: downloads a release beside this one, switches to it and restarts, as Apply and restart does. */
	async function update(r: SettingsHost, req: http.IncomingMessage, res: Res): Promise<void> {
		return guarded(r, req, res, ["to"], async (b) => {
			if (b.to !== undefined && b.to !== null && typeof b.to !== "string") return { status: 400, body: { error: 'The body must be {"to": null} or {"to": "v1.2.3"}.' } };
			if (copy.kind !== "installed") return { status: 409, body: { error: (await updateState(r, false)).why_not } };
			const why = refusal(r);
			if (why) return { status: 409, body: { error: why } };
			const found = supervisor(true);
			if (found.state === "unknown") return { status: 409, body: { error: "bots could not tell whether it is restarted for you. Nothing was changed. Try again." } };
			const sup = found.state === "supervised" ? found.sup : undefined;
			r.holdForRestart(true);
			let keep = false;
			try {
				const to = typeof b.to === "string" ? b.to : undefined;
				let done: { from: string; to: string };
				try {
					done = await (hooks.update ?? ((c, t) => performUpdate(c, { fetch: hooks.fetch ?? (fetch as unknown as Fetch), run: runProgram, log: (l) => r.log(`INFO update: ${l}`) }, { to: t, allowOlder: !!t, house: r.house.root })))(copy, to);
				} catch (err) {
					r.log(`WARN update did not happen: ${(err as Error).message}`);
					return { status: 409, body: { error: (err as Error).message } };
				}
				checked = undefined;
				// Work that began in spite of the hold (a script's job, a queued message) would be cut off by the restart. The new version stays installed:
				// `current` points at it and update-pending is written, so whatever start comes next runs it with the launcher's rollback, and Update again
				// (the release folder is there, so it is quick) restarts on it once bots is idle.
				const late = sup ? cutOff(r) : [];
				if (late.length) {
					r.log(`WARN update to ${done.to} installed but not restarted: bots started work while it was installing (${late.slice(0, 3).join(", ")})`);
					return { status: 409, body: { error: `bots ${done.to} is installed, but bots started work while it was installing (${late.slice(0, 3).join(", ")}), so it did not restart. Press Update again when bots is idle to restart on it; it also runs from the next start.`, installed: done.to } };
				}
				r.log(`EVENT update from ${done.from} to ${done.to}; ${sup ? `restarting through ${supervisorName(sup)}` : "nothing supervises bots, so it stays up on the old version until it is restarted by hand"}`);
				if (!sup) return { status: 200, body: { restarting: false, by_hand: true, to: done.to, said: `bots ${done.to} is installed. Nothing keeps bots running on this computer, so it cannot start itself again: stop it and start it again to run ${done.to}.` } };
				keep = true;
				setTimeout(() => (hooks.restart ?? (() => {}))(), hooks.flushMs ?? FLUSH_MS).unref();
				return { status: 202, body: { restarting: true, to: done.to, said: `bots ${done.to} is installed and bots is restarting on it. If it does not stay up, bots goes back to ${done.from} by itself.` } };
			} finally {
				if (!keep) r.holdForRestart(false);
				else restarting = true;
			}
		});
	}

	/** The model does not answer (none is set, it is off, or it refused): work waits for good, and the change being applied is most likely the fix. */
	const stuck = (r: SettingsHost): boolean => typeof r.model === "string";

	/** What a restart would cut off. Work that waits for a model that does not answer is not: it is still in the inboxes after the restart. */
	const cutOff = (r: SettingsHost): string[] => r.busyWith({ waiting: !stuck(r) });

	/** Why the process cannot be restarted from the page right now, or undefined. Checked before anything is written. */
	function refusal(r: SettingsHost): string | undefined {
		// From when bots reported up, as the deploy watcher's stable window is, not from the constructor: init can take a while. With no model
		// answering the wait would only hold up the fix, so it is left out, except while an update is still proving itself to the launcher.
		if (r.upAt === undefined || (r.now() - r.upAt < MIN_UPTIME_MS && (!stuck(r) || updateUnsettled(copy)))) return "bots started a moment ago; try again in a minute.";
		const busy = cutOff(r);
		if (busy.length) return `bots is not idle: ${busy.slice(0, 3).join(", ")}${busy.length > 3 ? `, and ${busy.length - 3} more` : ""}. Restart when it finishes, or stop the run in Activity, under Runs.`;
		const moved = (hooks.headSha ?? (() => headSha(CHECKOUT)))();
		if (moved && r.sha && moved !== r.sha) return "bots' code changed since it started, so a restart is already on its way.";
		return undefined;
	}

	/** bots.yaml as it is on disk, parsed, for what a change must not make worse; undefined when it does not parse. */
	function asIs(): Config | undefined {
		try {
			return parseConfig(readConfigText(config.house), config.house, process.env);
		} catch {
			return undefined;
		}
	}

	/** The checks a start makes on a candidate, by the functions a start uses: its config, its model, and the plugin refusal against what is loaded now. */
	function validate(r: SettingsHost, text: string): string | undefined {
		let cfg: Config;
		try {
			cfg = parseConfig(text, config.house, process.env);
			const model = resolveModel(cfg);
			// A start only warns about this; the page that wrote the file refuses it, and so does the route that applies it.
			if (model.settings && keyOverPlainHttp(model.settings)) return `${KEY_OVER_HTTP}`;
			const clash = keyFileClash(cfg, plugged(r), asIs());
			if (clash) return clash.replace(/\.$/, "");
		} catch (err) {
			return plain((err as Error).message);
		}
		// The plugins a candidate lists are loaded by the check after the write, which asks startRefusal too; a file that lists the same ones is judged now, before anything is written.
		const same = JSON.stringify(cfg.plugins ?? null) === JSON.stringify(r.config.plugins ?? null) && JSON.stringify(cfg.pluginsOff ?? null) === JSON.stringify(r.config.pluginsOff ?? null);
		return same ? (startRefusal(cfg, r.personas.personas, r.plugins.catalog, CORE_OPT_INS) ?? claimsOf(cfg, r)) : undefined;
	}

	/** A key of the candidate that no loaded plugin claims, or a claimed key its plugin refuses: the start would refuse it too. An offered plugin's key is checked by its own parse, as its start will. */
	function claimsOf(cfg: Config, r: SettingsHost): string | undefined {
		const why = claimRefusal(claimable(cfg), r.plugins);
		if (why) return plain(why);
		const c = claimable(cfg);
		for (const o of offered(r)) {
			const raw = cfg.extra?.[o.plugin.config.key];
			if (raw === undefined || raw === null) continue;
			try {
				o.plugin.config.parse(raw, { file: c.file, ...(c.model ? { model: c.model } : {}) });
			} catch (err) {
				return plain(firstLine(err));
			}
		}
		// A plugin's own server gets its key only over https or on this computer, as the house model's does.
		for (const pf of plugged(r).filter((f) => f.kind === "server")) {
			const block = cfg.extra?.[pf.key] as Record<string, unknown> | undefined;
			const kf = plugged(r).find((f) => f.kind === "key_file" && f.plugin === pf.plugin);
			const at = (f: PluginField) => f.path.slice(1).reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), block);
			const url = block && at(pf), file = kf && block ? at(kf) : undefined;
			try {
				if (typeof url === "string" && typeof file === "string" && keyOverPlainHttp({ baseUrl: url, keyFile: file })) return `${pf.label}: ${KEY_OVER_HTTP}. Use an https address, or no key.`;
			} catch {}
		}
		return undefined;
	}

	/** Every key file bots.yaml names, as this process runs it and as staged: the models' and each plugin's key_file settings. */
	function keyFilesNamed(r: SettingsHost): Set<string> {
		const out = new Set<string>();
		const add = (cfg: Config) => {
			for (const m of cfg.models) if (m.keyFile) out.add(m.keyFile);
			for (const f of plugged(r).filter((x) => x.kind === "key_file")) {
				const v = f.path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), cfg.extra ?? {});
				if (typeof v === "string") out.add(v.trim());
			}
		};
		add(r.config);
		const from = base();
		if (!("error" in from)) {
			try {
				add(parseConfig(from.text, config.house, process.env));
			} catch {}
		}
		return out;
	}

	/** What the page's edits start from: the staged candidate when there is a fresh one, else bots.yaml. A candidate made from a file that has changed since is stale. */
	function base(): { text: string; fileSha: string; baseSha: string; cand?: Candidate } | { error: string; stale?: true } {
		let file: ReturnType<typeof readYaml>;
		try {
			file = readYaml(config.house);
		} catch (err) {
			return { error: (err as Error).message };
		}
		const cand = readCandidate(config.house);
		if (cand && cand.base_sha !== file.sha) return { error: "bots.yaml was changed by hand after the edits staged here were made. Discard them, then make the change again.", stale: true };
		return { text: cand ? cand.text : file.text, fileSha: file.sha, baseSha: file.sha, ...(cand ? { cand } : {}) };
	}

	/** The two files as parsed values, or undefined when one does not parse. */
	const parsed = (a: string, b: string): [unknown, unknown] | undefined => {
		try {
			return [YAML.parse(a), YAML.parse(b)];
		} catch {
			return undefined;
		}
	};

	/** What a staged text changes against bots.yaml as it is, in words: read from the two files, never from what the candidate's record says. */
	function labelsOf(r: SettingsHost, text: string, file = readConfigText(config.house)): string[] {
		const both = parsed(file, text);
		return both ? changeLabels(both[0], both[1], plugged(r)) : [];
	}

	const ready = async (): Promise<void> => void (await bundledOffers());
	const offered = (r: SettingsHost): Offer[] => offeredNow(r.plugins, r.config.pluginsOff);

	/** The settings the page writes: the plugins that run now, and the bundled ones it offers. */
	const plugged = (r: SettingsHost): PluginField[] => settingFields(r.plugins, r.config.pluginsOff);

	/** A sentence when `text` differs from `current` in a key this page does not write (bind, port, allowed_hosts, mcp_config, model.compat ...), else undefined. */
	function outsideThePage(r: SettingsHost, current: string, text: string): string | undefined {
		const both = parsed(current, text);
		if (!both) return "The staged file does not read as bots.yaml.";
		// A change of provider removes the old one's hand-written keys with it: that removal is the page's too.
		const entryOf = (v: unknown, k: string) => {
			const m = /^(model|models\.(\d+))\.([a-z_]+)$/.exec(k);
			if (!m || !v || typeof v !== "object") return undefined;
			const raw = v as Record<string, unknown>;
			const e = m[2] === undefined ? raw.model : (raw.models as unknown[] | undefined)?.[Number(m[2])];
			return e && typeof e === "object" ? { entry: e as Record<string, unknown>, key: m[3] } : undefined;
		};
		const switched = (k: string) => {
			const a = entryOf(both[0], k);
			const z = entryOf(both[1], k);
			return !!a && !!z && SWITCH_DROPS.has(a.key) && z.entry[a.key] === undefined && (a.entry.kind ?? DEFAULT_KIND) !== (z.entry.kind ?? DEFAULT_KIND);
		};
		const outside = changedKeys(both[0], both[1], deepKeys(plugged(r))).filter((k) => !pageKey(k, plugged(r)) && !switched(k));
		return outside.length ? `The staged file changes ${outside.slice(0, 4).map((k) => k.slice(0, 40)).join(", ")}, which this page does not write.` : undefined;
	}

	/** Applies `ops` to what is staged (or bots.yaml) and stages the result: the checks a start makes first, bots.yaml never touched. */
	async function stage(r: SettingsHost, ops: readonly Op[], confirm: boolean): Promise<{ status: number; body: unknown }> {
		const b = base();
		if ("error" in b) return { status: 409, body: b };
		let out: { text: string; lost: string[]; changed: Op[] };
		try {
			out = edit(b.text, ops);
		} catch (err) {
			if (err instanceof EditRefused) return { status: 409, body: { error: err.message, by_hand: true } };
			throw err;
		}
		if (out.lost.length && !confirm) return { status: 409, body: { error: `That removes a line with a comment: ${out.lost.map((c) => c.slice(0, 80)).join(" ")}. Confirm to remove it.`, needs_confirm: true, comments_lost: out.lost } };
		let cfg: Config;
		try {
			cfg = parseConfig(out.text, config.house, process.env);
		} catch (err) {
			return { status: 400, body: { error: plain((err as Error).message) } };
		}
		const model = resolveModel(cfg);
		if (model.settings && keyOverPlainHttp(model.settings)) return { status: 400, body: { error: `Not saved: ${KEY_OVER_HTTP}. Use an https address, or leave the key file out.` } };
		const clash = keyFileClash(cfg, plugged(r), asIs());
		if (clash) return { status: 400, body: { error: `Not saved: ${clash}` } };
		const same = JSON.stringify(cfg.plugins ?? null) === JSON.stringify(r.config.plugins ?? null) && JSON.stringify(cfg.pluginsOff ?? null) === JSON.stringify(r.config.pluginsOff ?? null);
		const refused = same ? (startRefusal(cfg, r.personas.personas, r.plugins.catalog, CORE_OPT_INS) ?? claimsOf(cfg, r)) : undefined;
		if (refused) return { status: 400, body: { error: refused } };
		clearReverted(config.house);
		const file = readConfigText(config.house);
		if (out.text === file) {
			dropCandidate(config.house);
			return { status: 200, body: { staged: false, already: true, version: b.fileSha, candidate: null, changes: [] } };
		}
		if (b.cand && out.text === b.cand.text) return { status: 200, body: { staged: true, already: true, version: b.fileSha, candidate: b.cand.candidate_sha, changes: labelsOf(r, b.cand.text, file) } };
		const changes = labelsOf(r, out.text, file);
		writeCandidate(config.house, out.text, b.baseSha, changes, new Date(r.now()).toISOString());
		return { status: 200, body: { staged: true, version: b.fileSha, candidate: sha256(out.text), changes } };
	}

	/** POST /api/settings/restart {version, candidate}: writes the staged candidate over bots.yaml and ends the process for its supervisor to start again. */
	async function restart(r: SettingsHost, req: http.IncomingMessage, res: Res): Promise<void> {
		return guarded(r, req, res, ["version", "candidate"], async (b) => {
			if (typeof b.version !== "string" || typeof b.candidate !== "string") return { status: 400, body: { error: 'The body must be {"version": ..., "candidate": ...}.' } };
			const cand = readCandidate(config.house);
			if (!cand) return { status: 409, body: { error: "Nothing is staged. Change something on this page first." } };
			if (b.candidate !== cand.candidate_sha) return { status: 409, body: { error: "The staged edits are not the ones this page showed. Look again, then try once more.", changed: true } };
			if (b.version !== currentSha(config.house) || cand.base_sha !== currentSha(config.house)) return { status: 409, body: { error: "bots.yaml was changed by hand after these edits were made. Nothing was written.", stale: true } };
			const why = refusal(r);
			if (why) return { status: 409, body: { error: why } };
			// Before anything is written: a supervisor that could not be asked in time may well restart bots, and nothing here can say. A file written
			// without a restart under this page's control is the one the next deploy's restart would first start, and a failure there reads as a bad deploy.
			const found = supervisor(true);
			if (found.state === "unknown") return { status: 409, body: { error: "bots could not tell whether it is restarted for you. Nothing was written. Try again." } };
			const sup = found.state === "supervised" ? found.sup : undefined;
			// From here nothing new starts, until the file is written and the process is ending, or this fails.
			r.holdForRestart(true);
			let keep = false;
			try {
				const before = readConfigText(config.house);
				const out = await applyCandidate(config.house, {
					scope: (text, current) => outsideThePage(r, current, text),
					validate: (text) => validate(r, text),
					check: async () => judgePlugins(await (hooks.pluginsJson ?? runPluginsJson)(config.house)),
					now: () => new Date(r.now()),
					// Work that began in spite of the hold (the sweep starts nothing; a script's job may, and a message may be queued) would be cut off by the restart,
					// and a file left written with no restart is what the next deploy would first start: it is undone as a failed check is, and the owner tries again.
					...(sup ? { recheck: () => {
						const late = cutOff(r);
						return late.length ? `Nothing was written: bots started work while the change was being checked (${late.slice(0, 3).join(", ")}). Try again when bots is idle.` : undefined;
					} } : {}),
				}, { candidate: b.candidate, version: b.version });
				if (!out.ok) return { status: out.status, body: { error: out.error, ...(out.stale ? { stale: true } : {}), ...(out.changed ? { changed: true } : {}) } };
				const said = labelsOf(r, readConfigText(config.house), before);
				r.log(`EVENT bots.yaml written from Settings (${said.join(", ") || "changes"}); ${sup ? `restarting through ${supervisorName(sup)}` : "nothing supervises bots, so it stays up until it is restarted by hand"}`);
				r.bus.emitBots("settings.changed", null, null, { changes: said });
				if (!sup) return { status: 200, body: { written: true, restarting: false, by_hand: true, error: undefined, said: "bots.yaml is written. Nothing keeps bots running on this computer, so it cannot start itself again: stop it in its terminal and start it again to use the new settings." } };
				keep = true;
				setTimeout(() => (hooks.restart ?? (() => {}))(), hooks.flushMs ?? FLUSH_MS).unref();
				return { status: 202, body: { restarting: true, via: sup.kind, written_sha: out.written_sha } };
			} finally {
				if (!keep) r.holdForRestart(false);
				else restarting = true;
			}
		});
	}

	/** The fields as the page shows them: what the file will make of them at the next start (the staged text when there is some), beside what runs now. */
	function fields(r: SettingsHost) {
		const from = base();
		if ("error" in from) return { error: from.error, fields: null };
		let cfg: Config;
		try {
			cfg = parseConfig(from.text, config.house, process.env);
		} catch (err) {
			return { error: from.cand ? `The staged changes would not start: ${plain((err as Error).message)}. Discard them to go on.` : `bots.yaml does not read as it is: ${plain((err as Error).message)}`, fields: null };
		}
		const raw = (YAML.parse(from.text) ?? {}) as Record<string, unknown> & { owner?: { name?: unknown } };
		const value = limitValue;
		const s = cfg.model;
		const fallback = cfg.owner.why === "legacy" ? "Alex" : "the owner";
		return {
			error: null,
			fields: {
				owner: { explicit: typeof raw.owner?.name === "string" ? raw.owner.name : null, file: cfg.owner.name, running: r.config.owner.name, fallback, legacy: cfg.owner.why === "legacy" },
				limits: LIMITS.map((l) => ({ key: l.key, label: l.label, help: l.help, kind: l.kind, min: l.min, running: value(r.config, l.key), file: value(cfg, l.key) })),
				check_updates: { file: cfg.checkUpdates ?? null, running: r.config.checkUpdates ?? null },
				// Each loaded plugin's settings, raw from bots.yaml as staged (or the file) and as this process started with; null: left out, its default.
				plugins: pluginSections(r, cfg),
				model: s
					? (() => {
							const at = modelAt(cfg);
							const p = providerFor(s.kind);
							return {
								configured: true,
								base_url: s.baseUrl,
								id: s.id,
								key_file: s.keyFile ?? null,
								thinking: s.thinking,
								chat_thinking: s.chatThinking ?? null,
								context_window: s.contextWindow,
								max_tokens: s.maxTokens,
								images: s.images,
								explicit: Object.keys(entryRaw(raw, at) ?? {}),
								running_id: r.config.model?.id ?? null,
								name: s.name,
								kind: s.kind,
								where: at.path.join("."),
								models: cfg.models.length,
								provider: p ? providerView(p) : null,
								providers: providers().map(providerView),
								values: p ? p.values(endpointOf(s)) : {},
							};
						})()
					: { configured: false, running_id: r.config.model?.id ?? null, providers: providers().map(providerView) },
			},
		};
	}

	/** The loaded plugins' settings by plugin, for the General tab: each field's value as staged (or in the file) and as it runs now. */
	function pluginSections(r: SettingsHost, cfg: Config) {
		const at = (extra: Record<string, unknown> | undefined, f: PluginField): unknown => {
			const v = f.path.reduce<unknown>((o, k) => (o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>)[k] : undefined), extra ?? {});
			return v === undefined || (v !== null && typeof v === "object") ? null : v;
		};
		const byPlugin = new Map<string, PluginField[]>();
		for (const f of plugged(r)) byPlugin.set(f.plugin, [...(byPlugin.get(f.plugin) ?? []), f]);
		const offers = new Set(offered(r).map((o) => o.name));
		return [...byPlugin].map(([plugin, fs]) => ({
			plugin,
			// Off: a bundled plugin whose key is absent; saving its required fields turns it on at the restart.
			on: !offers.has(plugin),
			place: fs[0]!.place,
			line: escapeControls(([...r.plugins.active, ...offered(r)].find((a) => a.name === plugin)?.plugin.description ?? "").slice(0, 300)),
			fields: fs.map((f) => ({ id: f.id, label: f.label, kind: f.kind, help: f.help ?? null, min: f.min ?? null, choices: f.choices ?? null, default: f.default ?? null, required: !!f.required, file: at(cfg.extra, f), running: at(r.config.extra, f) })),
		}));
	}

	/** The `edit` block of GET /api/settings. Reads only. */
	function editView(r: SettingsHost, req: http.IncomingMessage) {
		const local = fromOwnerDevice(config, req);
		const file = currentSha(config.house);
		const cand = readCandidate(config.house);
		const marker = readMarker(config.house);
		const found = supervisor();
		const sup = found.state === "supervised" ? found.sup : undefined;
		const reverted = readReverted(config.house);
		let staged: null | { changes: string[]; at: string; stale: boolean; diff: { text: string; additions: number; deletions: number } | null } = null;
		if (cand) {
			const stale = cand.base_sha !== file;
			let diff = null;
			// The lines around a change are the file's own: only this computer's browser is shown them, and a URL's user name and password never are (build_repo can hold a token).
			if (!stale && local) {
				const d = unified(readConfigText(config.house), cand.text);
				diff = { text: d.text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, "$1…@"), additions: d.additions, deletions: d.deletions };
			}
			staged = { changes: stale ? cand.changes : labelsOf(r, cand.text), at: cand.at, stale, diff };
		}
		const why = refusal(r);
		const f = fields(r);
		return {
			local,
			// Why the forms cannot be used, or null: not this computer's browser, or a bots.yaml this page cannot read as it is.
			writable: local && !f.error,
			why_not: !local ? `Settings are changed on the computer bots runs on, or from your own devices through Tailscale Serve. Open http://127.0.0.1:${config.port}/#/settings there.` : f.error,
			fields: f.fields,
			version: file,
			candidate: cand?.candidate_sha ?? null,
			staged,
			// Written to bots.yaml and not yet running: bots was not restarted (nothing supervises it, or the owner has not yet).
			waiting: marker && marker.written_sha === file && file !== startSha ? { at: marker.at } : null,
			restart: { can: !!cand && !staged?.stale && !why, why_not: !cand ? "Nothing is staged." : (why ?? null), via: sup ? supervisorName(sup) : null, supervised: !!sup, unknown: found.state === "unknown", min_uptime_s: MIN_UPTIME_MS / 1000 },
			reverted: reverted ? { at: reverted.at, why: reverted.why } : null,
			picker: f.fields ? pickerView(r) : null,
			// The folders that are off as the staged text (or the file) has them, so a switch shows what waits for the restart.
			plugins_off: offNow(r).map((l) => tilde(l.abs, home)),
			access: { bind: config.bind, port: config.port, allowed_hosts: config.allowedHosts },
		};
	}

	/** The plugins bots.yaml lists now, as the staged text (or the file) writes them: each spec as written and the folder it resolves to. */
	function listedNow(r: SettingsHost, key: FolderList = "plugins"): { spec: string; abs: string }[] {
		const from = base();
		const text = "error" in from ? readConfigText(config.house) : from.text;
		let list: unknown;
		try {
			list = (YAML.parse(text) as Record<string, unknown> | null)?.[key];
		} catch {
			list = undefined;
		}
		const specs = Array.isArray(list) ? (list as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.trim()) : [];
		return specs.map((spec) => ({ spec, abs: resolveSpec(spec, config.house, home) }));
	}

	/** The folders `plugins_off:` names now, as the staged text (or the file) has them. */
	const offNow = (r: SettingsHost) => listedNow(r, "plugins_off");

	/** Every folder bots.yaml already knows: listed, off, a bundled plugin running now, or a model provider (always on). The picker offers none of them. */
	const known = (r: SettingsHost) => new Set([...PROVIDER_DIRS.map(realOr), ...listedNow(r).map((l) => realOr(l.abs)), ...offNow(r).map((l) => realOr(l.abs)), ...(r.config.plugins ?? []), ...r.plugins.report.flatMap((p) => (p.path ? [p.path] : []))]);

	/** Where a shipped plugin is set up, when it cannot start without a choice of the owner's (voice's model): its card on that tab turns it on. */
	function setupOf(r: SettingsHost, name: string): { setup?: string } {
		const o = offered(r).find((x) => x.name === name);
		return o?.plugin.config.settings?.some((f) => f.required && f.default === undefined) ? { setup: o.plugin.config.place ?? "general" } : {};
	}

	/** The picker, for the edit block: choices only, no plugin code run and no folder read beyond its names. */
	function pickerView(r: SettingsHost) {
		// A shipped plugin turned on and waiting for the restart stays in the list, marked, so it does not vanish at the press.
		const running = new Set([...(r.config.plugins ?? []), ...r.plugins.report.flatMap((p) => (p.path ? [p.path] : []))].map((p) => realOr(p)));
		const waits = new Set(listedNow(r).map((l) => realOr(l.abs)).filter((d) => !running.has(d)));
		const listed = known(r);
		const all = offers(folders, config.house, new Set([...listed].filter((d) => !waits.has(realOr(d)))));
		const now = offers(folders, config.house, listed);
		return now.map((o, i) => ({ source: o.source, label: o.label, path: tilde(o.path, home), usable: o.usable, why: o.why, choices: o.source !== "repo" ? o.choices : all[i]!.choices.map((c) => ({ ...c, ...(o.choices.some((x) => x.choice === c.choice) ? {} : { waiting: true }), ...setupOf(r, c.name) })) }));
	}

	/** The personas that would lose tools if the plugin `name` went, with the tools. */
	function holders(r: SettingsHost, name: string) {
		const mine = new Set([...r.plugins.catalog].filter(([, d]) => d.plugin === name).map(([t]) => t));
		return [...r.personas.personas.values()].flatMap((p) => {
			const tools = [...p.tools, ...(p.workers?.tools ?? [])].filter((t, i, a) => mine.has(t) && a.indexOf(t) === i);
			return tools.length ? [{ persona: p.id, name: r.displayName(p.id), tools }] : [];
		});
	}

	/** POST /api/settings/plugins/look {choice, confirm: "run"}: runs the folder's plugin once in a child process and says what it gives. The only call that runs plugin code. */
	async function look(r: SettingsHost, req: http.IncomingMessage, res: Res): Promise<void> {
		return guarded(r, req, res, ["choice", "confirm"], async (b) => {
			if (b.confirm !== "run") return { status: 409, body: { error: "Say you want to run it first: this runs the plugin's code once." } };
			const listed = known(r);
			const pick = resolveChoice(b.choice, folders, config.house, listed);
			if (!pick) return { status: 400, body: { error: "That folder is not one this page offers. Pick one from the list." } };
			const fp = fingerprint(pick.dir);
			if ("problem" in fp) return { status: 409, body: { error: `Not looked at: ${fp.problem}.` } };
			const out = await (hooks.pluginsJson ?? runPluginsJson)(config.house, pick.dir);
			if (!out) return { status: 502, body: { error: "The check did not answer. Nothing was added." } };
			if ("error" in out) return /did not finish loading/.test(out.error) ? { status: 504, body: { error: "It did not finish loading within 45 seconds. bots stopped it, and nothing was added." } } : { status: 422, body: { error: out.error } };
			const entry = out.plugins[0];
			if (!entry) return { status: 422, body: { error: "The folder gave no plugin." } };
			let problem: string | null = null;
			// Every string a plugin supplied is shown with its control characters made visible, as on the Settings page's list.
			const clean = (t: string | null) => (t === null ? null : escapeControls(t));
			if (entry.state !== "loaded") problem = `It did not load: ${clean(entry.error ?? entry.state)}.`;
			else if (entry.name && r.plugins.report.some((p) => p.name === entry.name && p.state === "loaded")) problem = `Another plugin is called ${entry.name}: the one named first keeps the name. Rename this one, or remove the other first.`;
			const clashes = entry.tools.filter((t) => r.plugins.catalog.has(t.name)).map((t) => ({ name: t.name, why: "a plugin that is already installed has this name" }));
			if (!problem && entry.name) looked.set(b.choice as string, { hash: fp.hash, name: entry.name, at: r.now() });
			else looked.delete(b.choice as string);
			const tools = entry.tools.map((t) => ({ name: t.name, says: t.says, available: clean(t.available), warning: clean(t.warning), min_timeout: t.min_timeout }));
			return { status: 200, body: { choice: b.choice, name: entry.name, description: clean(entry.description), hash: fp.hash, files: { count: fp.files, bytes: fp.bytes, names: fp.names.map((n) => escapeControls(n)) }, tools, skipped: [...entry.skipped.map((k) => ({ name: escapeControls(k.name), why: escapeControls(k.why) })), ...clashes], problem } };
		});
	}

	/** POST /api/settings/plugins {action: "add", choice, hash, confirm: "<name>"} (a house folder) | {action: "add", choice, confirm: true} (one that comes with bots) | {action: "remove" | "off", spec, confirm?: true} | {action: "on", spec}. */
	async function plugins(r: SettingsHost, req: http.IncomingMessage, res: Res): Promise<void> {
		return guarded(r, req, res, ["action", "choice", "hash", "spec", "confirm"], async (b) => {
			if (b.action === "add") {
				const listed = known(r);
				const pick = resolveChoice(b.choice, folders, config.house, listed);
				if (!pick) return { status: 400, body: { error: "That folder is not one this page offers. Pick one from the list." } };
				// One that comes with bots is as trusted as bots itself: it is part of the release, in a folder no persona may write, so there is no look
				// and no name to type. Apply still loads it in a child before bots.yaml is kept.
				if (pick.source === "repo") {
					if (setupOf(r, pick.name).setup) return { status: 409, body: { error: "It needs its settings first: set it up on its own card." } };
					if (b.confirm !== true) return { status: 400, body: { error: 'The body must be {"action": "add", "choice": ..., "confirm": true}.' } };
					if (r.plugins.report.some((p) => p.name === pick.name && p.state === "loaded")) return { status: 409, body: { error: `Another plugin is called ${pick.name}.` } };
					return stage(r, [{ kind: "plugin-add", spec: specFor(pick.source, pick.name, pick.dir, home) }], true);
				}
				const seen = looked.get(b.choice as string);
				if (!seen || r.now() - seen.at > LOOK_MS) return { status: 409, body: { error: "Look inside it first, so you see what it gives before it is added." } };
				const fp = fingerprint(pick.dir);
				if ("problem" in fp) return { status: 409, body: { error: `Not added: ${fp.problem}.` } };
				// The folder as it is now must be the folder that was looked at, and the one the page showed.
				if (fp.hash !== seen.hash || b.hash !== seen.hash) return { status: 409, body: { error: "It changed since you looked. Look again.", changed: true } };
				if (b.confirm !== seen.name) return { status: 409, body: { error: `Type ${seen.name} to add it.` } };
				if (r.plugins.report.some((p) => p.name === seen.name && p.state === "loaded")) return { status: 409, body: { error: `Another plugin is called ${seen.name}.` } };
				const out = await stage(r, [{ kind: "plugin-add", spec: specFor(pick.source, pick.name, pick.dir, home) }], true);
				if (out.status === 200) looked.delete(b.choice as string);
				return out;
			}
			if (b.action === "remove") {
				if (typeof b.spec !== "string") return { status: 400, body: { error: 'The body must be {"action": "remove", "spec": ...}.' } };
				const wanted = resolveSpec(b.spec.startsWith("~/") ? b.spec : b.spec, config.house, home);
				const entry = listedNow(r).find((l) => l.abs === wanted);
				if (!entry) return { status: 409, body: { error: "bots.yaml does not list that folder. Look at the page again." } };
				const name = r.plugins.report.find((p) => p.path === entry.abs || p.spec === entry.abs)?.name;
				const lose = name ? holders(r, name) : [];
				const resolve = (x: string) => resolveSpec(x, config.house, home);
				const op: Op = { kind: "plugin-remove", abs: entry.abs, resolve };
				const from = base();
				let lost: string[] = [];
				if (!("error" in from)) {
					try {
						lost = edit(from.text, [op]).lost;
					} catch {}
				}
				if (b.confirm !== true) return { status: 200, body: { error: lose.length ? `${lose.map((h) => h.name).join(" and ")} use${lose.length === 1 ? "s" : ""} its tools and would lose them.` : "Remove it?", needs_confirm: true, name: name ?? null, holders: lose, comments_lost: lost } };
				return stage(r, [op], true);
			}
			if (b.action === "off" || b.action === "on") {
				if (typeof b.spec !== "string") return { status: 400, body: { error: `The body must be {"action": "${b.action}", "spec": ...}.` } };
				const wanted = realOr(resolveSpec(b.spec, config.house, home));
				const resolve = (x: string) => realOr(resolveSpec(x, config.house, home));
				const offEntry = offNow(r).find((l) => realOr(l.abs) === wanted);
				if (b.action === "on") {
					if (!offEntry) return { status: 409, body: { error: "That plugin is not off. Look at the page again." } };
					return stage(r, [{ kind: "plugin-remove", abs: wanted, resolve, list: "plugins_off" }], true);
				}
				if (offEntry) return { status: 409, body: { error: "That plugin is already off. Look at the page again." } };
				// On now: a folder bots.yaml lists, or a bundled plugin its key loads. A folder bots.yaml does not know is added, not switched.
				const loaded = r.plugins.report.find((p) => p.path === wanted);
				const listedEntry = listedNow(r).some((l) => realOr(l.abs) === wanted);
				const bundled = bundledOn(r.config).some((d) => realOr(d) === wanted);
				if (!loaded && !listedEntry && !bundled) return { status: 409, body: { error: "bots.yaml does not have that plugin. Look at the page again." } };
				const name = loaded?.name;
				const lose = name ? holders(r, name) : [];
				if (b.confirm !== true) return { status: 200, body: { error: lose.length ? `${lose.map((x) => x.name).join(" and ")} use${lose.length === 1 ? "s" : ""} its tools and would lose them.` : "Turn it off?", needs_confirm: true, name: name ?? null, holders: lose, comments_lost: [] } };
				return stage(r, [{ kind: "plugin-add", spec: tilde(stableDir(wanted), home), list: "plugins_off" }], true);
			}
			return { status: 400, body: { error: 'action must be "add", "remove", "off" or "on".' } };
		});
	}

	async function handle(r: SettingsHost, req: http.IncomingMessage, res: Res, method: string, route: string): Promise<boolean> {
		if (method !== "POST") return false;
		await ready();
		if (route === "/api/settings/restart") {
			await restart(r, req, res);
			return true;
		}
		if (route === "/api/settings/update") {
			await update(r, req, res);
			return true;
		}
		// POST /api/settings/change {set: {"owner.name" | <limit key>: value | null, ...}, confirm?}: stages the edits together or none.
		if (route === "/api/settings/change") {
			await guarded(r, req, res, ["set", "confirm"], async (b) => {
				if (!b.set || typeof b.set !== "object" || Array.isArray(b.set) || !Object.keys(b.set).length) return { status: 400, body: { error: 'The body must be {"set": {"<setting>": value}}.' } };
				if (b.confirm !== undefined && typeof b.confirm !== "boolean") return { status: 400, body: { error: "confirm must be true or false." } };
				const ops = changeOps(b.set as Record<string, unknown>, plugged(r), [...r.personas.personas.keys()]);
				if (typeof ops === "string") return { status: 400, body: { error: ops } };
				return stage(r, ops, b.confirm === true);
			});
			return true;
		}
		// POST /api/settings/card {id, hash, confirm?}: the owner stages an admin's settings card from it, as their own save on this page would; the
		// card is answered only once the change is staged. The card's values meet the same checks as the forms' (changeOps, modelBlockOps, stage).
		if (route === "/api/settings/card") {
			await guarded(r, req, res, ["id", "hash", "confirm"], async (b) => {
				if (typeof b.id !== "string" || !/^set_[0-9A-Z]{26}$/.test(b.id)) return { status: 400, body: { error: "id must be a settings card's id." } };
				if (b.confirm !== undefined && typeof b.confirm !== "boolean") return { status: 400, body: { error: "confirm must be true or false." } };
				const found = readSettingsCard(r.house, b.id);
				if (!found || found.done) return { status: 404, body: { error: `no pending settings card ${b.id}` } };
				const c = found.card;
				if (settingsCardHash(c) !== c.hash) return { status: 409, body: { error: "the card was altered after it was made; refuse it and ask again" } };
				if (b.hash !== c.hash) return { status: 409, body: { error: "this card is not the one you saw; reload the page and look again" } };
				const from = base();
				if ("error" in from) return { status: 409, body: from };
				const set = changeOps(c.set, plugged(r), [...r.personas.personas.keys()]);
				if (typeof set === "string") return { status: 400, body: { error: set } };
				const model = Object.keys(c.model).length ? modelBlockOps(config.house, from.text, c.model) : [];
				if (typeof model === "string") return { status: 400, body: { error: model } };
				const ops = [...set, ...model];
				const out = ops.length ? await stage(r, ops, b.confirm === true) : { status: 200, body: { staged: !!from.cand, already: true } };
				if (out.status === 200) r.settingsCardStaged(c.id);
				return out;
			});
			return true;
		}
		// POST /api/settings/model {block: {base_url, id, key_file, thinking, chat_thinking, context_window, max_tokens, images}, confirm?}: the model block, key by key.
		if (route === "/api/settings/model") {
			await guarded(r, req, res, ["block", "confirm"], async (b) => {
				if (!b.block || typeof b.block !== "object" || Array.isArray(b.block)) return { status: 400, body: { error: 'The body must be {"block": {...}}.' } };
				if (b.confirm !== undefined && typeof b.confirm !== "boolean") return { status: 400, body: { error: "confirm must be true or false." } };
				const from = base();
				if ("error" in from) return { status: 409, body: from };
				const ops = modelBlockOps(config.house, from.text, b.block as Record<string, unknown>);
				if (typeof ops === "string") return { status: 400, body: { error: ops } };
				if (!ops.length) return { status: 200, body: { staged: !!from.cand, already: true, version: from.fileSha, candidate: from.cand?.candidate_sha ?? null, changes: from.cand ? labelsOf(r, from.cand.text) : [] } };
				return stage(r, ops, b.confirm === true);
			});
			return true;
		}
		// POST /api/settings/model/key {file, key}: writes the model's key into ~/.config/bots/<file>, mode 0600, for the Model form. Never read back.
		if (route === "/api/settings/model/key") {
			await guarded(r, req, res, ["file", "key"], async (b) => {
				const file = typeof b.file === "string" ? b.file.trim() : "";
				const key = typeof b.key === "string" ? b.key.trim() : "";
				if (!isKeyFileName(file)) return { status: 400, body: { error: `The key file's name must be ${KEY_FILE_RULE}.` } };
				if (!key || key.length > 4096 || /[\s\0-\x1f\x7f]/.test(key)) return { status: 400, body: { error: "Paste the key alone: no spaces or line breaks, at most 4096 characters." } };
				if (h.tokens?.(req).includes(key)) return { status: 400, body: { error: "That is this page's own access token, not the model's key." } };
				const dir = path.join(home, ".config", "bots");
				try {
					ensureOwnDir(dir, (l) => r.log(l));
					writeAtomic(path.join(dir, file), `${key}\n`, { mode: 0o600 });
				} catch (err) {
					r.log(`WARN the model's key file ${file} was not written: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
					return { status: 500, body: { error: `The key could not be saved in ~/.config/bots/${file}. Nothing was changed.` } };
				}
				wroteKeys.add(file);
				r.log(`INFO the model's key file ${file} was written from Settings`);
				return { status: 200, body: { saved: true, file } };
			});
			return true;
		}
		// POST /api/settings/model/list {base_url, key_file}: the models that server lists, so the form offers them instead of a typed id. Reads only.
		if (route === "/api/settings/model/list") {
			await guarded(r, req, res, ["base_url", "key_file", "kind"], async (b) => {
				// A hosted provider's models are its catalog's: nothing is asked of a server.
				const p = typeof b.kind === "string" ? providerFor(b.kind) : undefined;
				if (typeof b.kind === "string" && !p) return { status: 400, body: { error: "kind names no provider." } };
				if (p?.catalog) return { status: 200, body: { models: catalogModels(p.catalog).map((m) => ({ id: m.id, context: m.contextWindow, tools: true, thinks: m.reasoning, pictures: m.input.includes("image") })) } };
				let url: URL;
				try {
					url = new URL(typeof b.base_url === "string" ? b.base_url.trim() : "");
				} catch {
					return { status: 400, body: { error: "Type the server's address first, for example http://127.0.0.1:1234/v1." } };
				}
				if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return { status: 400, body: { error: "The address starts with http:// or https:// and has no user name, query or #." } };
				const keyFile = typeof b.key_file === "string" && b.key_file.trim() ? b.key_file.trim() : undefined;
				// Only a key file bots.yaml names (as it runs or as staged) or one this page wrote: a key goes to the address the request names.
				if (keyFile && (!isKeyFileName(keyFile) || !(wroteKeys.has(keyFile) || keyFilesNamed(r).has(keyFile)))) return { status: 400, body: { error: `${keyFile} is not a key file bots.yaml names: paste the key, so the page saves it, then list the models.` } };
				const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
				if (keyOverPlainHttp({ baseUrl: base, keyFile })) return { status: 400, body: { error: KEY_OVER_HTTP } };
				const out = await (hooks.listModels ?? listModels)(base, keyFile, { ...process.env, HOME: home });
				return out.ok ? { status: 200, body: { models: out.models } } : { status: 409, body: { error: `Could not list the models: ${out.why}.` } };
			}, () => true);
			return true;
		}
		// POST /api/settings/model/signin {kind, action: "start" | "status" | "code" | "cancel" | "out", code?}: a provider's sign-in (Sign in with
		// ChatGPT). Only from the owner's device, as every route here; the credential never leaves ~/.config/bots.
		if (route === "/api/settings/model/signin") {
			await guarded(r, req, res, ["kind", "action", "code"], async (b) => {
				const kind = typeof b.kind === "string" ? b.kind : "";
				const p = providerFor(kind);
				if (!p?.signIn) return { status: 400, body: { error: "kind names no provider that takes a sign-in." } };
				switch (b.action) {
					case "start":
						r.log(`INFO model sign-in ${kind} started from Settings`);
						return { status: 200, body: await signIns.start(kind) };
					case "status":
						return { status: 200, body: signIns.view(kind) };
					case "code":
						if (typeof b.code !== "string" || !b.code.trim() || b.code.length > 4096) return { status: 400, body: { error: "Paste the whole address the browser ended on." } };
						return { status: 200, body: signIns.code(kind, b.code.trim()) };
					case "cancel":
						signIns.cancel(kind);
						return { status: 200, body: signIns.view(kind) };
					case "out":
						signIns.cancel(kind);
						signOut(kind, homeEnv);
						r.log(`INFO model sign-in ${kind} removed from Settings`);
						return { status: 200, body: signIns.view(kind) };
					default:
						return { status: 400, body: { error: 'action must be "start", "status", "code", "cancel" or "out".' } };
				}
			}, (b) => b.action === "status");
			return true;
		}
		// POST /api/settings/model/detect {}: which of the usual local model servers answer on this computer, and how many models each lists.
		if (route === "/api/settings/model/detect") {
			await guarded(r, req, res, [], async () => {
				const f = hooks.detectFetch ?? fetch;
				const found = await Promise.all(
					LOCAL_SERVERS.map(async (srv) => {
						try {
							const res = await f(`${srv.base_url}/models`, { redirect: "error", signal: AbortSignal.timeout(1500) });
							if (res.status !== 200) return undefined;
							const body = (await res.json().catch(() => null)) as { data?: unknown[] } | null;
							return Array.isArray(body?.data) ? { ...srv, models: body.data.length } : undefined;
						} catch {
							return undefined;
						}
					}),
				);
				return { status: 200, body: { found: found.filter(Boolean) } };
			}, () => true);
			return true;
		}
		if (route === "/api/settings/plugins/look") {
			await look(r, req, res);
			return true;
		}
		if (route === "/api/settings/plugins") {
			await plugins(r, req, res);
			return true;
		}
		// POST /api/settings/discard {}: drops the staged edits. bots.yaml is untouched.
		if (route === "/api/settings/discard") {
			await guarded(r, req, res, [], async () => {
				dropCandidate(config.house);
				clearReverted(config.house);
				return { status: 200, body: { discarded: true } };
			});
			return true;
		}
		return false;
	}

	return { handle, editView, guarded, validate, refusal, updateState, ready };
}

/** The edits for a model block from the page, a settings card or `bots model set`: the default model's entry, key by key; {kind} moves it to another provider. A string is why not. */
export function modelBlockOps(house: string, text: string, given: Record<string, unknown>): Op[] | string {
	let explicit = new Set<string>();
	let now: Record<string, unknown> = {};
	let at: ModelAt = { path: ["model"], kind: DEFAULT_KIND };
	try {
		const cfg = parseConfig(text, house, process.env);
		at = modelAt(cfg);
		const m = entryRaw((YAML.parse(text) ?? {}) as Record<string, unknown>, at);
		if (m) explicit = new Set(Object.keys(m));
		const s = cfg.model;
		const p = s && providerFor(s.kind);
		if (s) now = { ...(p ? p.values(endpointOf(s)) : {}), id: s.id, thinking: s.thinking, chat_thinking: s.chatThinking, context_window: s.contextWindow, max_tokens: s.maxTokens, images: s.images };
	} catch {}
	// {kind} moves the entry to another provider: the old one's keys go, and the new one's fields are written whole.
	const block = { ...given };
	const want = block.kind === undefined ? at.kind : typeof block.kind === "string" ? block.kind.trim() : "";
	delete block.kind;
	if (!providerFor(want)) return `kind must be one of ${providers().map((p) => p.kind).join(", ")}.`;
	let ops: Op[] | string;
	if (want !== at.kind) {
		const moved = switchOps(explicit, want, at, DEFAULT_KIND);
		const core = new Set([...explicit].filter((k) => (CORE_PAGE_MODEL_KEYS as readonly string[]).includes(k)));
		const rest = modelOps(block, core, {}, { ...at, kind: want });
		ops = typeof rest === "string" ? rest : [...moved, ...rest];
	} else ops = modelOps(block, explicit, now, at);
	return ops;
}

/** Where the page writes the default model: the `model:` block, or its entry of `models:`. */
export function modelAt(cfg: Pick<Config, "model" | "models" | "modelShape">): ModelAt {
	const s = cfg.model;
	if (cfg.modelShape === "list" && s) return { path: ["models", String(cfg.models.indexOf(s))], kind: s.kind };
	return { path: ["model"], kind: s?.kind ?? DEFAULT_KIND };
}

/** The entry at `at` in a parsed bots.yaml, as written. */
function entryRaw(raw: Record<string, unknown>, at: ModelAt): Record<string, unknown> | undefined {
	const v = at.path[0] === "models" ? (raw.models as unknown[] | undefined)?.[Number(at.path[1])] : raw.model;
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** A model's endpoint, as its provider parsed it. */
export const endpointOf = (s: ModelSettings): ProviderEndpoint => ({ api: s.api, baseUrl: s.baseUrl, ...(s.keyFile ? { keyFile: s.keyFile } : {}), compat: s.compat, label: s.provider, ...(s.catalog ? { catalog: s.catalog } : {}), ...(s.signIn ? { signIn: true } : {}) });

/** A provider as the Model tab draws its form: its words and its fields. */
export const providerView = (p: PluginProvider) => ({ kind: p.kind, label: p.label, line: p.line ?? null, catalog: p.catalog ?? null, sign_in: p.signIn ?? null, fields: p.fields.map((f) => ({ key: f.key, label: f.label, kind: f.kind, help: f.help ?? null, placeholder: f.placeholder ?? null, required: f.required === true, choices: f.choices ?? null })) });
