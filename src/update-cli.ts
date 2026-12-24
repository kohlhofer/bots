// `bots version`, `bots update [--check] [--to <tag>]` and `bots open`: the commands an owner who installed bots with install/install.sh
// uses to see what runs, take a new release and sign the browser in. The update itself is src/release.ts; while bots runs, it is asked of the
// running process (POST /api/settings/update), which waits for idle work and restarts through its login agent, as Apply and restart does.
import { execFile } from "node:child_process";
import { checkView, copyOf, performUpdate, run, updateView, type Copy, type Fetch, type UpdateDeps } from "./release.ts";

export type Api = (method: string, route: string, body?: unknown) => Promise<unknown>;

export type UpdateIo = {
	api: Api;
	out: (line: string) => void;
	err: (line: string) => void;
	copy?: Copy;
	fetch?: Fetch;
	deps?: UpdateDeps;
	/** Opens a URL in the browser; false when there is none to open. */
	browse?: (url: string) => Promise<boolean>;
	port: number;
	/** The house the update must still be able to read (src/data-format.ts); default: BOTS_HOUSE or ~/Bots. */
	house?: string;
};

const houseOf = (io: Pick<UpdateIo, "house">) => io.house ?? process.env.BOTS_HOUSE ?? `${process.env.HOME ?? ""}/Bots`;

/** Whether the running bots answers: an error that is not a refusal of ours means nothing listens. */
export async function reachable(api: Api): Promise<boolean> {
	try {
		await api("GET", "/api/status");
		return true;
	} catch (err) {
		return !/fetch failed|ECONNREFUSED|connect/i.test((err as Error).message + String((err as { cause?: unknown }).cause ?? ""));
	}
}

export function versionCommand(io: Pick<UpdateIo, "out" | "copy" | "house">): number {
	const copy = io.copy ?? copyOf();
	const v = updateView(copy, undefined, houseOf(io));
	io.out(copy.kind === "installed" ? `bots ${copy.tag} (installed in ${copy.root})` : copy.kind === "git" ? `bots ${v.version} (a git clone at ${copy.dir})` : `bots ${v.version} (${copy.dir})`);
	if (v.previous) io.out(v.previous_blocked ? `The version before, ${v.previous}, is kept but cannot be gone back to: ${v.previous_blocked}` : `The version before, kept for going back: ${v.previous}`);
	return 0;
}

export async function updateCommand(args: string[], io: UpdateIo): Promise<number> {
	let to: string | undefined;
	let check = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--check") check = true;
		else if (args[i] === "--to" && args[i + 1]) to = args[++i];
		else return io.err("usage: bots update [--check] [--to <tag>]"), 64;
	}
	const copy = io.copy ?? copyOf();
	const view = updateView(copy);
	if (view.why_not) return io.err(view.why_not), 1;
	if (check) {
		const v = await checkView(copy, io.fetch);
		if (v.error) return io.err(`Could not check for a new version: ${v.error}`), 2;
		io.out(v.available ? `bots ${v.latest!.tag} is out; ${v.tag} runs here. Run bots update to take it.${v.latest!.url ? ` What changed: ${v.latest!.url}` : ""}` : `bots ${v.tag} is the newest release.`);
		return 0;
	}
	if (await reachable(io.api)) {
		io.out("Asking bots to update. It downloads the release, waits for nothing to be running, and restarts; this takes a minute or two.");
		try {
			const res = (await io.api("POST", "/api/settings/update", { to: to ?? null })) as { said?: string };
			io.out(res.said ?? "Done.");
			return 0;
		} catch (err) {
			return io.err((err as Error).message.replace(/^\d+: /, "")), 1;
		}
	}
	const deps: UpdateDeps = io.deps ?? { fetch: io.fetch ?? (fetch as unknown as Fetch), run, log: io.out };
	try {
		const done = await performUpdate(copy, deps, { to, allowOlder: !!to, house: houseOf(io) });
		io.out(`bots ${done.to} is installed. bots is not running now; it starts with ${done.to} the next time it starts (bots service install, or log in again).`);
		return 0;
	} catch (err) {
		return io.err((err as Error).message), 1;
	}
}

/** Linux with no display (a server, a container, a login over SSH) has no browser to open: a text browser xdg-open might find is no use either. */
const browseReal = (url: string): Promise<boolean> =>
	process.platform !== "darwin" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
		? Promise.resolve(false)
		: new Promise((resolve) => execFile(process.platform === "darwin" ? "open" : "xdg-open", [url], (err) => resolve(!err)));

export async function openCommand(io: UpdateIo): Promise<number> {
	let code: string;
	try {
		code = ((await io.api("POST", "/api/signin/code", {})) as { code: string }).code;
	} catch (err) {
		const msg = (err as Error).message;
		if (/fetch failed|ECONNREFUSED/i.test(msg + String((err as { cause?: unknown }).cause ?? ""))) return io.err(`bots is not running on port ${io.port}. Start it with bots service install (or bots up in a terminal), then run bots open again.`), 1;
		return io.err(`bots did not give a sign-in link: ${msg}`), 1;
	}
	const url = `http://127.0.0.1:${io.port}/#/signin/${code}`;
	const opened = await (io.browse ?? browseReal)(url);
	io.out(opened ? `Opened bots in your browser. If nothing opened, open this link within two minutes (it works once): ${url}` : `No browser opened here. Open this link on this computer within two minutes (it works once): ${url}`);
	if (!opened) io.out(`From another computer, first run there: ssh -L ${io.port}:127.0.0.1:${io.port} <this computer>`);
	return 0;
}
