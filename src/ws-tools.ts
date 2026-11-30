// The installers a workspace carries (docs/shell.md, In a workspace): uv for Python (venvs, pip, Python versions) and pixi for
// conda-forge (ffmpeg, jq, imagemagick, gdal and most other command-line tools), both static Linux binaries that install into the
// user's own folders and need no root. A workspace's root is read-only, so apt-get cannot work; these put the same software on /ws,
// which the volume's size caps (measured: both run in the image with a read-only root, uv installed requests into a venv and pixi
// installed jq and ffmpeg into /ws/home/.pixi).
//
// The binaries are fetched once by this Mac, checked against the digests pinned here, kept in the account's cache folder and shown
// to every workspace read-only at TOOLS_GUEST. A fetch that fails or does not match leaves the workspace without them; a command then
// reads that they are missing, and the next start tries again.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TOOLS_GUEST = "/opt/bots/bin";

type Tool = { name: string; version: string; url: string; sha256: string; /** A gzipped tar whose top folder holds `files`, or the binary itself. */ tar?: string[] };

/** Pinned by digest; a bump changes the cache folder's name, so an older set is never mixed with a newer one. */
export const WS_TOOLS: readonly Tool[] = [
	{ name: "uv", version: "0.13.10", url: "https://github.com/astral-sh/uv/releases/download/0.13.10/uv-aarch64-unknown-linux-musl.tar.gz", sha256: "68174084fe40b6300361c5b2038066120dc62c92920c22a0f31f6fc74b066b57", tar: ["uv", "uvx"] },
	{ name: "pixi", version: "0.85.0", url: "https://github.com/prefix-dev/pixi/releases/download/v0.85.0/pixi-aarch64-unknown-linux-musl", sha256: "b2541b1715525db9f6387869caa3166c2939e16a6763157c374359fedea9c7b8" },
];

/** The host pixi's conda-forge installs reach (measured: the only one a `pixi global install` asked for), kept with the registries after a run read untrusted text (src/workspace-settings.ts). */
export const CONDA_HOSTS = ["conda.anaconda.org"];

const key = (tools: readonly Tool[]) => createHash("sha256").update(tools.map((t) => `${t.name}@${t.version}:${t.sha256}`).join("\n")).digest("hex").slice(0, 12);

/** The folder this set of tools is kept in on this Mac. */
export function toolsDir(home = os.homedir(), tools: readonly Tool[] = WS_TOOLS): string {
	return path.join(home, "Library", "Caches", "bots", `ws-tools-${key(tools)}`);
}

export type ToolsOptions = { home?: string; tools?: readonly Tool[]; fetch?: typeof fetch; log?: (line: string) => void; timeoutMs?: number };

const complete = (dir: string, tools: readonly Tool[]) => tools.every((t) => (t.tar ?? [t.name]).every((f) => fs.existsSync(path.join(dir, f))));

/** The folder with every tool in it, fetched now when it is not there yet; undefined when that failed. Never throws. */
export async function ensureTools(opts: ToolsOptions = {}): Promise<string | undefined> {
	const tools = opts.tools ?? WS_TOOLS;
	const dir = toolsDir(opts.home, tools);
	if (complete(dir, tools)) return dir;
	const log = opts.log ?? (() => {});
	const tmp = `${dir}.part-${process.pid}-${Date.now()}`;
	try {
		fs.mkdirSync(tmp, { recursive: true });
		for (const t of tools) {
			const res = await (opts.fetch ?? fetch)(t.url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 300_000) });
			if (!res.ok) throw new Error(`${t.name}: HTTP ${res.status}`);
			const body = Buffer.from(await res.arrayBuffer());
			const got = createHash("sha256").update(body).digest("hex");
			if (got !== t.sha256) throw new Error(`${t.name}: its digest is ${got}, not the pinned ${t.sha256}`);
			if (!t.tar) {
				fs.writeFileSync(path.join(tmp, t.name), body, { mode: 0o755 });
				continue;
			}
			const archive = path.join(tmp, `${t.name}.tar.gz`);
			fs.writeFileSync(archive, body);
			// Only the files named, from the archive's one top folder: nothing else of it is written.
			const top = (await tar(["-tzf", archive])).split("\n")[0]?.split("/")[0];
			if (!top) throw new Error(`${t.name}: the archive is empty`);
			await tar(["-xzf", archive, "-C", tmp, "--strip-components", "1", ...t.tar.map((f) => `${top}/${f}`)]);
			fs.rmSync(archive);
			for (const f of t.tar) fs.chmodSync(path.join(tmp, f), 0o755);
		}
		fs.rmSync(dir, { recursive: true, force: true });
		fs.renameSync(tmp, dir);
		log(`EVENT workspace tools ready: ${tools.map((t) => `${t.name} ${t.version}`).join(", ")}`);
		return dir;
	} catch (err) {
		fs.rmSync(tmp, { recursive: true, force: true });
		if (complete(dir, tools)) return dir;
		log(`WARN workspace tools not fetched: ${(err as Error).message}`);
		return undefined;
	}
}

const tar = (args: string[]) =>
	new Promise<string>((resolve, reject) => execFile("/usr/bin/tar", args, { timeout: 60_000, maxBuffer: 1 << 20 }, (err, out) => (err ? reject(err) : resolve(out))));

/** One fetch at a time for the process; a failed one is tried again at the next call. */
export function toolsFetcher(opts: ToolsOptions = {}): () => Promise<string | undefined> {
	let pending: Promise<string | undefined> | undefined;
	return () =>
		(pending ??= ensureTools(opts).then((dir) => {
			if (!dir) pending = undefined;
			return dir;
		}));
}
