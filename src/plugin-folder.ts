// The folders the Settings page offers as plugins, and the fingerprint of one. A plugin is code that runs as the owner at every start, so the page
// offers only the unlisted subfolders of two fixed folders, `<house>/plugins/` and the checkout's `plugins/`: places no persona can write. A persona's file
// tools are confined to work/ (src/house.ts confine), a persona's shell may not be given a path in the house or in the checkout (src/shell-box.ts
// shellPathProblem) and a build works in its own clone. A folder is left out, with the reason, if a persona's bots.shell.write overlaps it anyway.
// No path from the client is ever used: the page names a choice from this list, and this module turns it into a path.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { personaShellWrites, placeProblem } from "./plugin.ts";
import { realOr, within } from "./shell-box.ts";
import { escapeControls } from "./text.ts";

export type Source = "house" | "repo";
export type Folders = { house: string; repo: string };
/** `title` and `about` are the folder's own words from its plugin.json, when it has one: shown before any of its code has run. */
export type Choice = { choice: string; name: string; title?: string; about?: string };
export type Offer = { source: Source; label: string; path: string; usable: boolean; why: string | null; choices: Choice[] };

/** Most files and bytes a folder may hold for the page to fingerprint it: a plugin is a few files, and a folder with a tree of dependencies is for a hand edit. */
export const MAX_FILES = 500;
export const MAX_BYTES = 8 * 1024 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Where the two folders are for this house. `repo` is the checkout's plugins/. */
export const foldersOf = (house: string, checkout: string): Folders => ({ house: path.join(house, "plugins"), repo: path.join(checkout, "plugins") });

const hasEntry = (dir: string) => ["index.ts", "index.js"].some((n) => fs.existsSync(path.join(dir, n)));

/** Why a folder may not be offered at all: a persona can write there, or it is not the real folder it says. */
export function folderProblem(dir: string, house: string): string | undefined {
	let real: string;
	try {
		if (fs.lstatSync(dir).isSymbolicLink()) return "it is a link, and the page offers only real folders";
		real = fs.realpathSync(dir);
	} catch {
		return undefined;
	}
	const where = placeProblem(real, realOr(house), personaShellWrites(realOr(house)));
	return where;
}

/** What a folder says of itself in plugin.json, `{"title", "about"}`: read as data, never run, a plain file of at most 4 KB, each string cut and cleaned. */
export function aboutOf(dir: string): { title?: string; about?: string } {
	try {
		const file = path.join(dir, "plugin.json");
		const st = fs.lstatSync(file);
		if (!st.isFile() || st.size > 4096) return {};
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
		const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? escapeControls(v.trim().slice(0, max)) : undefined);
		const title = text(raw?.title, 60);
		const about = text(raw?.about, 240);
		return { ...(title ? { title } : {}), ...(about ? { about } : {}) };
	} catch {
		return {};
	}
}

/**
 * The subfolders of each fixed folder the page may offer: a real folder, not hidden, with an index.ts or index.js, and not already listed
 * (`listed` holds the folders bots.yaml names, absolute). A folder that cannot be offered is listed with why and no choices.
 */
export function offers(folders: Folders, house: string, listed: ReadonlySet<string>): Offer[] {
	const make = (source: Source, label: string): Offer => {
		const dir = folders[source];
		const base: Offer = { source, label, path: dir, usable: true, why: null, choices: [] };
		let names: string[];
		try {
			names = fs.readdirSync(dir).sort();
		} catch {
			return base;
		}
		// The base folder itself: a persona that can write into it, or anything above it, would write code that runs at the next start.
		const why = folderProblem(dir, house);
		if (why && source === "house") return { ...base, usable: false, why };
		if (source === "repo" && personaShellWrites(realOr(house)).some((w) => within(realOr(dir), w) || within(w, realOr(dir)))) return { ...base, usable: false, why: "a persona's shell is allowed to write there" };
		for (const name of names) {
			if (!NAME.test(name) || name.startsWith(".")) continue;
			const sub = path.join(dir, name);
			let st: fs.Stats;
			try {
				st = fs.lstatSync(sub);
			} catch {
				continue;
			}
			if (!st.isDirectory() || !hasEntry(sub)) continue;
			if (listed.has(sub) || listed.has(realOr(sub))) continue;
			if (folderProblem(sub, house)) continue;
			base.choices.push({ choice: `${source}:${name}`, name, ...aboutOf(sub) });
		}
		return base;
	};
	return [make("house", "In your house, plugins/"), make("repo", "Shipped with bots")];
}

/** A choice from the page, as the folder it names, only when it is on the offer now. */
export function resolveChoice(choice: unknown, folders: Folders, house: string, listed: ReadonlySet<string>): { dir: string; source: Source; name: string } | undefined {
	if (typeof choice !== "string") return undefined;
	const m = /^(house|repo):(.+)$/.exec(choice);
	if (!m || !NAME.test(m[2])) return undefined;
	const hit = offers(folders, house, listed).find((o) => o.source === m[1] && o.usable)?.choices.find((c) => c.choice === choice);
	return hit ? { dir: path.join(folders[m[1] as Source], m[2]), source: m[1] as Source, name: m[2] } : undefined;
}

export type Fingerprint = { hash: string; files: number; bytes: number; names: string[] } | { problem: string };

/**
 * A hash over every file in the folder, with its path and size, and the names of the first twenty. A link anywhere in it (a file or a folder that
 * leads out) is a problem, as is a folder too big to be a plugin, so what is hashed is exactly what a start would read from inside the folder.
 */
export function fingerprint(dir: string): Fingerprint {
	const rows: string[] = [];
	const names: string[] = [];
	let bytes = 0;
	let problem: string | undefined;
	const walk = (d: string, rel: string) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (problem) return;
			const r = rel ? `${rel}/${e.name}` : e.name;
			const full = path.join(d, e.name);
			if (e.isSymbolicLink()) {
				problem = `${r} is a link, and the page looks only at folders whose files are all inside them`;
				return;
			}
			if (e.isDirectory()) {
				walk(full, r);
				continue;
			}
			if (!e.isFile()) {
				problem = `${r} is not a plain file`;
				return;
			}
			const buf = fs.readFileSync(full);
			bytes += buf.length;
			if (rows.length >= MAX_FILES || bytes > MAX_BYTES) {
				problem = `it holds more than ${MAX_FILES} files or ${MAX_BYTES / 1024 / 1024} MB, which is not a plugin the page looks at: add it by hand`;
				return;
			}
			rows.push(`${r}\0${buf.length}\0${createHash("sha256").update(buf).digest("hex")}`);
			if (names.length < 20) names.push(r);
		}
	};
	try {
		walk(dir, "");
	} catch (err) {
		return { problem: `it cannot be read: ${(err as Error).message}` };
	}
	if (problem) return { problem };
	return { hash: createHash("sha256").update(rows.join("\n")).digest("hex"), files: rows.length, bytes, names };
}

/**
 * A folder of an installed copy named through `current` instead of its version (<root>/versions/<tag>/x becomes <root>/current/x), when
 * `current` points at that version: an update moves `current` and removes the old version, and a path through it follows. Else as given.
 */
export function stableDir(dir: string): string {
	const m = /^(.*)\/versions\/(v[0-9][^/]*)(\/.*)?$/.exec(dir);
	if (!m) return dir;
	try {
		if (fs.realpathSync(path.join(m[1], "current")) === fs.realpathSync(path.join(m[1], "versions", m[2]))) return path.join(m[1], "current", m[3] ?? "");
	} catch {}
	return dir;
}

/** How bots.yaml should name a folder the page adds: ./plugins/x for the house's, ~/… under the home folder, else absolute; an installed copy's through `current`. */
export function specFor(source: Source, name: string, dir: string, home: string): string {
	if (source === "house") return `./plugins/${name}`;
	const d = stableDir(dir);
	return home.length > 1 && within(d, home) ? `~/${path.relative(home, d)}` : d;
}
