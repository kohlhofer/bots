// The web page's own files: ui/index.html, ui/css/*.css, the built bundle ui/app/*.{js,css} (from web/), and each plugin's ui folder (src/plugin.ts pluginFiles), sent as they are on disk. The list of what may be asked
// for is made from the directory at start, so a request never builds a path: it looks its URL up in the list. A miss that has the
// exact shape of an asset's URL makes the list read that one folder again (at most once a second), so a file a later deploy adds
// is served by the process that is already running.
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export type Asset = { file: string; type: string };

const JS = "text/javascript; charset=utf-8";
const CSS = "text/css; charset=utf-8";
// Each folder and the extensions it serves: ui/app is the Vite build of web/ (docs/ui.md), its app.js and app.css.
const KINDS = { css: { exts: ["css"] }, app: { exts: ["js", "css"] } } as const;
type Kind = keyof typeof KINDS;
const typeOf = (ext: string) => (ext === "css" ? CSS : JS);
const fits = (kind: Kind, name: string) => {
	const ext = NAME.exec(name)?.[1];
	return ext !== undefined && (KINDS[kind].exts as readonly string[]).includes(ext) ? ext : undefined;
};
// A lower-case name with one extension that its folder serves: no dots up front, no subfolder, no other type.
const NAME = /^[a-z0-9][a-z0-9-]*\.(css|js)$/;

/** URL -> file for every regular file in `dir`/css and `dir`/app (or in the one folder named) with a plain name. A folder that is not there is an empty list. */
export function uiAssets(dir: string, only?: Kind): Map<string, Asset> {
	const found = new Map<string, Asset>();
	for (const kind of only ? [only] : (Object.keys(KINDS) as Kind[])) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(path.join(dir, kind), { withFileTypes: true });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw err;
		}
		for (const entry of entries) {
			// A symlink is neither a file nor a folder to a Dirent, so one is never listed.
			const ext = fits(kind, entry.name);
			if (!entry.isFile() || !ext) continue;
			found.set(`/ui/${kind}/${entry.name}`, { file: path.join(dir, kind, entry.name), type: typeOf(ext) });
		}
	}
	return found;
}

/**
 * The page's build: a short hash of the bytes of the shell, its stylesheets and modules and the plugins' page files, in a fixed order.
 * GET /api/status carries it, and an open page that sees it change after a restart knows its own code is old (docs/ui.md).
 * A file that cannot be read counts as empty.
 */
export function uiBuild(files: readonly string[]): string {
	const hash = createHash("sha256");
	for (const file of [...files].sort()) {
		let bytes: Buffer;
		try {
			bytes = fs.readFileSync(file);
		} catch {
			bytes = Buffer.alloc(0);
		}
		hash.update(file).update("\0").update(createHash("sha256").update(bytes).digest()).update("\0");
	}
	return hash.digest("base64url").slice(0, 16);
}

/** name -> file for every regular file directly in `dir` with a plain lower-case .css or .js name: a plugin's ui folder. A folder that is not there is an empty list. */
export function flatAssets(dir: string): Map<string, Asset> {
	const found = new Map<string, Asset>();
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return found;
	}
	for (const entry of entries) {
		const ext = NAME.exec(entry.name)?.[1];
		if (!entry.isFile() || !ext) continue;
		found.set(entry.name, { file: path.join(dir, entry.name), type: typeOf(ext) });
	}
	return found;
}

/** When each folder was last listed, and how many times a miss made it be listed again. */
export type Relist = { at: Record<Kind, number>; count: number };
export const newRelist = (now = Date.now()): Relist => ({ at: { css: now, app: now }, count: 0 });
const RELIST_EVERY_MS = 1000;

/**
 * The asset for a URL, by exact key. On a miss whose URL is exactly /ui/css/<name> or /ui/app/<name> with a name the list accepts, the one folder is
 * listed again, at most once a second per folder, and the key looked up a second time. The folder is named by the URL's kind, never built from the
 * request's path, so what a request can choose is only whether to ask.
 */
export function findAsset(dir: string, assets: Map<string, Asset>, route: string, relist: Relist, now = Date.now()): Asset | undefined {
	const hit = assets.get(route);
	if (hit) return hit;
	const m = /^\/ui\/(css|app)\/([^/]+)$/.exec(route);
	if (!m || !fits(m[1] as Kind, m[2])) return undefined;
	const kind = m[1] as Kind;
	if (now - relist.at[kind] < RELIST_EVERY_MS) return undefined;
	relist.at[kind] = now;
	relist.count++;
	for (const key of [...assets.keys()]) if (key.startsWith(`/ui/${kind}/`)) assets.delete(key);
	for (const [k, v] of uiAssets(dir, kind)) assets.set(k, v);
	return assets.get(route);
}

/** Whether an If-None-Match header names this ETag: a list, a weak validator or *. */
function matches(header: string | undefined, etag: string): boolean {
	if (!header) return false;
	return header.split(",").some((v) => {
		const t = v.trim().replace(/^W\//, "");
		return t === "*" || t === etag;
	});
}

/** Sends the file's bytes with a strong ETag and `no-cache` (revalidate every time, so an edit shows on reload), or 304 when the browser's copy is current. A file that cannot be read is a plain 404. */
export function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string, extra: Record<string, string> = {}): void {
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(file);
	} catch {
		const body = JSON.stringify({ error: "not found" });
		res.writeHead(404, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
		res.end(body);
		return;
	}
	const etag = `"${createHash("sha256").update(bytes).digest("base64url").slice(0, 27)}"`;
	const headers = { ...extra, "cache-control": "no-cache", etag, "x-content-type-options": "nosniff" };
	if (matches(req.headers["if-none-match"], etag)) {
		res.writeHead(304, headers);
		res.end();
		return;
	}
	res.writeHead(200, { ...headers, "content-type": type, "content-length": bytes.length });
	res.end(bytes);
}
