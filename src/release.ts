// What version of bots this is, whether a newer release exists, and the update to it. Two kinds of copy run bots:
//   installed: made by install/install.sh. Each release is a folder of its own under the app root (BOTS_APP_ROOT, default ~/.local/share/bots):
//              <root>/versions/<tag>/ holds the release's files and its node_modules, with a .bots-release file that names the tag;
//              <root>/current and <root>/previous are symbolic links to two of them; <root>/node/<version>/ holds the Node the release's
//              .node-version names. An update prepares the new folder beside the running one, so nothing the running process reads changes,
//              then switches `current` in one rename. The launcher (install/launch.sh, copied to <root>/bin) counts the starts of a new
//              version and switches back to `previous` after three that did not last a minute (`update-pending`, cleared by settleUpdate).
//   git:       a clone. It is updated with git, by its owner: this module only says so.
// The release list is the GitHub repository package.json names, read over https with no token. Nothing here runs at start-up: an owner's
// Check on the Settings page or `bots update` asks.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cannotRead, formatOf } from "./data-format.ts";

export const CODE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
export const RELEASE_FILE = ".bots-release";
export const PENDING_FILE = "update-pending";
/** How many failed starts of a new version the launcher allows before it switches back. install/launch.sh has the same number. */
export const MAX_ATTEMPTS = 3;

export type Copy =
	| { kind: "installed"; root: string; tag: string; dir: string }
	| { kind: "git"; dir: string }
	| { kind: "unknown"; dir: string };

export type Release = { tag: string; version: string; url: string; notes: string; published_at: string | null };

/** The version package.json gives, e.g. "0.1.0". */
export function packageVersion(dir = CODE_ROOT): string {
	try {
		const v = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
		return typeof v === "string" ? v : "0.0.0";
	} catch {
		return "0.0.0";
	}
}

/** The GitHub owner/name that package.json's repository names, or undefined for another host. */
export function repoOf(dir = CODE_ROOT): string | undefined {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
		const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
		const m = typeof url === "string" ? /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url) : null;
		return m?.[1];
	} catch {
		return undefined;
	}
}

/** What kind of copy `dir` is. */
export function copyOf(dir = CODE_ROOT): Copy {
	const marker = path.join(dir, RELEASE_FILE);
	if (fs.existsSync(marker)) {
		try {
			const m = JSON.parse(fs.readFileSync(marker, "utf8"));
			if (typeof m.tag === "string" && TAG.test(m.tag)) return { kind: "installed", root: path.resolve(dir, "..", ".."), tag: m.tag, dir };
		} catch {}
	}
	if (fs.existsSync(path.join(dir, ".git"))) return { kind: "git", dir };
	return { kind: "unknown", dir };
}

/** A release tag: v and three numbers, with an optional pre-release part. */
export const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Orders two tags as semver does (a pre-release sorts before its release). Tags that do not parse sort first. */
export function compareTags(a: string, b: string): number {
	const x = TAG.exec(a);
	const y = TAG.exec(b);
	if (!x || !y) return x ? 1 : y ? -1 : 0;
	for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
	if (x[4] === y[4]) return 0;
	if (!x[4]) return 1;
	if (!y[4]) return -1;
	return x[4] < y[4] ? -1 : 1;
}

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }>;

const HEADERS = { accept: "application/vnd.github+json", "user-agent": "bots-update" };

/** The newest published release of `repo` that is not a draft or a pre-release. Throws a sentence when GitHub cannot be asked. */
export async function latestRelease(repo: string, fetcher: Fetch = fetch as unknown as Fetch): Promise<Release> {
	const res = await fetcher(`https://api.github.com/repos/${repo}/releases/latest`, { headers: HEADERS, signal: AbortSignal.timeout(15_000) });
	if (res.status === 404) throw new Error(`${repo} has no published release yet.`);
	if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked for the latest release of ${repo}.`);
	return releaseOf(await res.json());
}

/** One release by its tag. */
export async function releaseByTag(repo: string, tag: string, fetcher: Fetch = fetch as unknown as Fetch): Promise<Release> {
	if (!TAG.test(tag)) throw new Error(`${tag} is not a release tag (v1.2.3).`);
	const res = await fetcher(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, { headers: HEADERS, signal: AbortSignal.timeout(15_000) });
	if (res.status === 404) throw new Error(`${repo} has no release ${tag}.`);
	if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked for ${tag}.`);
	return releaseOf(await res.json());
}

function releaseOf(raw: unknown): Release {
	const r = raw as { tag_name?: unknown; html_url?: unknown; body?: unknown; published_at?: unknown };
	if (typeof r.tag_name !== "string" || !TAG.test(r.tag_name)) throw new Error("GitHub's answer has no release tag bots can read.");
	return {
		tag: r.tag_name,
		version: r.tag_name.slice(1),
		url: typeof r.html_url === "string" ? r.html_url : "",
		notes: typeof r.body === "string" ? r.body.slice(0, 20_000) : "",
		published_at: typeof r.published_at === "string" ? r.published_at : null,
	};
}

export type Run = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<{ code: number; out: string }>;

export const run: Run = (cmd, args, opts) =>
	new Promise((resolve) => {
		execFile(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 600_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
			resolve({ code, out: `${stdout}${stderr}`.slice(-4000) });
		});
	});

/** The Node build for this computer, as nodejs.org names it (darwin-arm64, linux-x64, ...). */
export function nodePlatform(platform = process.platform, arch = process.arch): string {
	const p = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
	const a = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : undefined;
	if (!p || !a) throw new Error(`bots installs Node for macOS and Linux on arm64 or x64, not ${platform}-${arch}.`);
	return `${p}-${a}`;
}

export type UpdateDeps = { fetch: Fetch; run: Run; log: (line: string) => void; platform?: string; now?: () => Date };

/** The Node version a release folder asks for, from its .node-version (e.g. "24.21.0"). */
export function nodeVersionOf(dir: string): string {
	const v = fs.readFileSync(path.join(dir, ".node-version"), "utf8").trim().replace(/^v/, "");
	if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`${path.join(dir, ".node-version")} does not name a Node version.`);
	return v;
}

async function download(fetcher: Fetch, url: string, file: string): Promise<void> {
	const res = await fetcher(url, { headers: { "user-agent": "bots-update" }, signal: AbortSignal.timeout(300_000) });
	if (!res.ok) throw new Error(`${url} answered ${res.status}.`);
	fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

/** <root>/node/<version>, downloaded from nodejs.org and checked against its SHASUMS256.txt when it is not there yet. */
export async function ensureNode(root: string, version: string, deps: UpdateDeps): Promise<string> {
	const dest = path.join(root, "node", version);
	if (fs.existsSync(path.join(dest, "bin", "node"))) return dest;
	const name = `node-v${version}-${deps.platform ?? nodePlatform()}`;
	const base = `https://nodejs.org/dist/v${version}`;
	const tmp = fs.mkdtempSync(path.join(root, ".node-"));
	try {
		deps.log(`Downloading Node ${version}`);
		const sums = await (await deps.fetch(`${base}/SHASUMS256.txt`, { signal: AbortSignal.timeout(30_000) })).text();
		const want = sums.split("\n").find((l) => l.trim().endsWith(`  ${name}.tar.gz`))?.split(/\s+/)[0];
		if (!want) throw new Error(`nodejs.org lists no ${name}.tar.gz.`);
		const tgz = path.join(tmp, `${name}.tar.gz`);
		await download(deps.fetch, `${base}/${name}.tar.gz`, tgz);
		const got = crypto.createHash("sha256").update(fs.readFileSync(tgz)).digest("hex");
		if (got !== want) throw new Error(`The Node download does not match nodejs.org's checksum (${got.slice(0, 12)} for ${want.slice(0, 12)}).`);
		const out = await deps.run("tar", ["-xzf", tgz, "-C", tmp], {});
		if (out.code !== 0) throw new Error(`Node could not be unpacked: ${out.out.trim()}`);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.renameSync(path.join(tmp, name), dest);
		return dest;
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/**
 * Downloads `release` into <root>/versions/<tag>, installs its packages with its own Node, and marks it. Returns the folder. Nothing the running
 * version reads is touched, and a folder that is already complete is used as it is.
 */
export async function prepare(root: string, repo: string, tag: string, deps: UpdateDeps): Promise<string> {
	if (!TAG.test(tag)) throw new Error(`${tag} is not a release tag.`);
	const versions = path.join(root, "versions");
	const dest = path.join(versions, tag);
	if (fs.existsSync(path.join(dest, RELEASE_FILE))) {
		await ensureNode(root, nodeVersionOf(dest), deps);
		return dest;
	}
	fs.mkdirSync(versions, { recursive: true });
	fs.rmSync(dest, { recursive: true, force: true });
	const tmp = fs.mkdtempSync(path.join(versions, `.${tag}-`));
	try {
		deps.log(`Downloading bots ${tag}`);
		const tgz = path.join(tmp, "release.tar.gz");
		await download(deps.fetch, `https://codeload.github.com/${repo}/tar.gz/refs/tags/${tag}`, tgz);
		const tree = path.join(tmp, "tree");
		fs.mkdirSync(tree);
		const x = await deps.run("tar", ["-xzf", tgz, "-C", tree, "--strip-components=1"], {});
		if (x.code !== 0) throw new Error(`The release could not be unpacked: ${x.out.trim()}`);
		if (!fs.existsSync(path.join(tree, "src", "cli.ts"))) throw new Error(`${tag} does not hold bots (no src/cli.ts).`);
		const node = await ensureNode(root, nodeVersionOf(tree), deps);
		deps.log("Installing packages");
		const env = { ...process.env, PATH: `${path.join(node, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`, npm_config_update_notifier: "false" };
		const ci = await deps.run(path.join(node, "bin", "npm"), ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: tree, env, timeoutMs: 900_000 });
		if (ci.code !== 0) throw new Error(`npm ci failed for ${tag}: ${ci.out.trim().split("\n").slice(-3).join(" ")}`);
		fs.writeFileSync(path.join(tree, RELEASE_FILE), `${JSON.stringify({ tag, repo, installed_at: (deps.now?.() ?? new Date()).toISOString() })}\n`);
		fs.renameSync(tree, dest);
		return dest;
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** Points <root>/<name> at versions/<tag> in one rename. */
function point(root: string, name: "current" | "previous", tag: string): void {
	const tmp = path.join(root, `.${name}-${process.pid}`);
	fs.rmSync(tmp, { force: true });
	fs.symlinkSync(path.join("versions", tag), tmp);
	fs.renameSync(tmp, path.join(root, name));
}

/** The tag a link points at, or undefined. */
export function linkTag(root: string, name: "current" | "previous"): string | undefined {
	try {
		const t = path.basename(fs.readlinkSync(path.join(root, name)));
		return TAG.test(t) ? t : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Makes `to` the version the next start runs: previous becomes the one running now, current the new one, and update-pending tells the launcher to
 * go back after MAX_ATTEMPTS failed starts. Folders and Node versions neither link names are removed.
 */
export function switchTo(root: string, from: string, to: string): void {
	if (from !== to) point(root, "previous", from);
	fs.writeFileSync(path.join(root, PENDING_FILE), `from=${from}\nto=${to}\nattempts=0\n`);
	point(root, "current", to);
	prune(root);
}

/** Removes the release folders and Node versions that neither current nor previous uses. */
export function prune(root: string): void {
	const keep = new Set([linkTag(root, "current"), linkTag(root, "previous")].filter(Boolean) as string[]);
	if (!keep.size) return;
	const nodes = new Set<string>();
	for (const t of keep) {
		try {
			nodes.add(nodeVersionOf(path.join(root, "versions", t)));
		} catch {}
	}
	for (const d of fs.readdirSync(path.join(root, "versions"))) if (!keep.has(d)) fs.rmSync(path.join(root, "versions", d), { recursive: true, force: true });
	const nodeDir = path.join(root, "node");
	if (nodes.size && fs.existsSync(nodeDir)) for (const d of fs.readdirSync(nodeDir)) if (!nodes.has(d)) fs.rmSync(path.join(nodeDir, d), { recursive: true, force: true });
}

/**
 * Called once a start has lasted a minute: the version that runs is the good one, so update-pending goes, and the launcher scripts in <root>/bin
 * are this version's own. Returns what it did, or undefined for a copy that is not installed or has nothing to settle.
 */
export function settleUpdate(copy: Copy): string | undefined {
	if (copy.kind !== "installed") return undefined;
	const said: string[] = [];
	const pending = path.join(copy.root, PENDING_FILE);
	if (fs.existsSync(pending)) {
		fs.rmSync(pending, { force: true });
		said.push(`${copy.tag} stayed up for a minute`);
	}
	const bin = path.join(copy.root, "bin");
	for (const f of ["launch.sh", "bots.sh"]) {
		const src = path.join(copy.dir, "install", f);
		const dst = path.join(bin, f.replace(/\.sh$/, ""));
		if (!fs.existsSync(src)) continue;
		const text = fs.readFileSync(src, "utf8");
		if (fs.existsSync(dst) && fs.readFileSync(dst, "utf8") === text) continue;
		fs.mkdirSync(bin, { recursive: true });
		const tmp = `${dst}.${process.pid}`;
		fs.writeFileSync(tmp, text, { mode: 0o755 });
		fs.renameSync(tmp, dst);
		said.push(`bin/${path.basename(dst)} updated`);
	}
	return said.length ? said.join("; ") : undefined;
}

export type UpdateView = {
	kind: Copy["kind"];
	version: string;
	tag: string | null;
	repo: string | null;
	/** Why this copy is not updated from the page, or null. */
	why_not: string | null;
	previous: string | null;
	/** Why `previous` cannot run over this house (a newer form of its data), or null. The page offers no Go back then. */
	previous_blocked: string | null;
	latest: Release | null;
	/** Whether latest is newer than what runs. */
	available: boolean;
	checked_at: string | null;
	error: string | null;
};

/** What the page and `bots update` say about this copy before anything is asked of GitHub. */
export function updateView(copy: Copy, dir = CODE_ROOT, house?: string): UpdateView {
	const previous = copy.kind === "installed" ? (linkTag(copy.root, "previous") ?? null) : null;
	let previous_blocked: string | null = null;
	if (previous && house && copy.kind === "installed") {
		try {
			previous_blocked = cannotRead(house, previous, formatOf(path.join(copy.root, "versions", previous))) ?? null;
		} catch (err) {
			previous_blocked = (err as Error).message;
		}
	}
	const repo = repoOf(dir) ?? null;
	const why_not =
		copy.kind === "git"
			? "This copy of bots is a git clone. Update it with git: git pull, then npm ci, then restart bots."
			: copy.kind === "unknown"
				? "This copy of bots was not made by the installer, so it cannot update itself. Install it with install/install.sh to get updates here."
				: !repo
					? "package.json names no GitHub repository to take releases from."
					: null;
	return {
		kind: copy.kind,
		version: packageVersion(dir),
		tag: copy.kind === "installed" ? copy.tag : null,
		repo,
		why_not,
		previous,
		previous_blocked,
		latest: null,
		available: false,
		checked_at: null,
		error: null,
	};
}

/** The view with the latest release filled in, or the reason it could not be asked. */
export async function checkView(copy: Copy, fetcher: Fetch = fetch as unknown as Fetch, now = () => new Date(), dir = CODE_ROOT, house?: string): Promise<UpdateView> {
	const v = updateView(copy, dir, house);
	if (!v.repo) return v;
	try {
		const latest = await latestRelease(v.repo, fetcher);
		const here = v.tag ?? `v${v.version}`;
		return { ...v, latest, available: compareTags(latest.tag, here) > 0, checked_at: now().toISOString() };
	} catch (err) {
		return { ...v, error: (err as Error).message, checked_at: now().toISOString() };
	}
}

/** The app root an installed copy lives in, from BOTS_APP_ROOT or the default. Used by the installer's tests and `bots service`. */
export function defaultRoot(env: NodeJS.ProcessEnv = process.env): string {
	return env.BOTS_APP_ROOT || path.join(env.HOME ?? os.homedir(), ".local", "share", "bots");
}

/**
 * Prepares `to` (or the latest release) and switches to it. Returns the tag switched to, or throws a sentence. Refuses a copy that is not
 * installed, the version that runs already, an older tag unless `allowOlder` (a rollback the owner asked for by name), and a release that cannot
 * read `house` because a newer one changed the form of its data (src/data-format.ts): that is checked before the switch, so nothing changes.
 */
export async function performUpdate(copy: Copy, deps: UpdateDeps, opts: { to?: string; allowOlder?: boolean; dir?: string; house?: string } = {}): Promise<{ from: string; to: string; release: Release }> {
	const view = updateView(copy, opts.dir);
	if (view.why_not || copy.kind !== "installed" || !view.repo) throw new Error(view.why_not ?? "This copy cannot update itself.");
	// A tag whose folder is here already (the version kept for going back) needs nothing from GitHub.
	const local = opts.to && TAG.test(opts.to) && fs.existsSync(path.join(copy.root, "versions", opts.to, RELEASE_FILE));
	const release = local ? { tag: opts.to!, version: opts.to!.slice(1), url: "", notes: "", published_at: null } : opts.to ? await releaseByTag(view.repo, opts.to, deps.fetch) : await latestRelease(view.repo, deps.fetch);
	if (release.tag === copy.tag) throw new Error(`bots ${copy.tag} is already the version that runs.`);
	if (compareTags(release.tag, copy.tag) < 0 && !opts.allowOlder) throw new Error(`${release.tag} is older than ${copy.tag}. Name it with --to to go back to it.`);
	const dest = await prepare(copy.root, view.repo, release.tag, deps);
	const blocked = opts.house ? cannotRead(opts.house, release.tag, formatOf(dest)) : undefined;
	if (blocked) {
		if (release.tag !== linkTag(copy.root, "previous")) prune(copy.root);
		throw new Error(blocked);
	}
	switchTo(copy.root, copy.tag, release.tag);
	deps.log(`bots ${release.tag} is ready; it runs from the next start`);
	return { from: copy.tag, to: release.tag, release };
}

/** What the launcher left after it went back from a version that did not start, once: read and removed. */
export function takeRollback(copy: Copy): { from: string; to: string } | undefined {
	if (copy.kind !== "installed") return undefined;
	const file = path.join(copy.root, "update-rolled-back");
	try {
		const text = fs.readFileSync(file, "utf8");
		fs.rmSync(file, { force: true });
		const failed = /^failed=(\S+)$/m.exec(text)?.[1];
		return failed ? { from: failed, to: copy.tag } : undefined;
	} catch {
		return undefined;
	}
}
