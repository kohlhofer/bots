// The owner changes grants. A model can only use a key from its own list.
import fs from "node:fs";
import path from "node:path";
import { checkPath, expandHome, hasHidden, PERSONA, ulid, withPinnedPath, writeAtomic } from "../../src/plugin-util.ts";

export type Store = { root: string; dataDir: string };
type Grant = { id: string; persona: string | null; bot?: string; path: string; identity: string };
const visible = ({ id, path, persona }: Grant) => ({ id, path, persona });
type Change = ReturnType<typeof visible> & { at: string; action: "grant" | "revoke" };
type State = { grants: Grant[]; history: Change[] };
const file = (house: Store) => path.join(house.dataDir, "grants.json");
const clean = (s: string) => !hasHidden(s) && !/[\t\r\n]/.test(s);

function load(house: Store): State {
	try {
		const data = JSON.parse(fs.readFileSync(file(house), "utf8"));
		if (!Array.isArray(data.history) || !Array.isArray(data.grants) || !data.grants.every((g: Grant) =>
			typeof g.id === "string" && typeof g.path === "string" && typeof g.identity === "string" &&
			(g.persona === null || (typeof g.persona === "string" && PERSONA.test(g.persona) && typeof g.bot === "string"))))
			throw new Error();
		return data;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { grants: [], history: [] };
		throw new Error("Could not read the local file grants.");
	}
}

// Commit the change and its history together. The owner can inspect older entries on disk.
function save(house: Store, state: State, action: Change["action"], changes: Grant[]) {
	const at = new Date().toISOString();
	for (const g of changes) state.history.push({ ...visible(g), at, action });
	writeAtomic(file(house), JSON.stringify(state, null, 2), { mode: 0o600, fsync: true });
}

export function ownerFiles(house: Store) {
	const { grants, history } = load(house);
	return { grants: grants.map(visible), history: history.slice(-100).reverse() };
}

function identify(st: fs.BigIntStats) {
	if (st.isFile() && st.nlink !== 1n) throw new Error("Choose a file without hard links.");
	return [st.dev, st.ino, st.birthtimeNs].join(":");
}

// The plugin may have been off when a bot was deleted. A new bot with its old id gets no personal grant.
function botIdentity(house: Store, id: string) {
	if (!PERSONA.test(id)) throw new Error("Unknown bot.");
	return identify(fs.statSync(path.join(house.root, "personas", id), { bigint: true }));
}

const unavailable = "This local file is unavailable or has changed. Ask the owner to check the grant.";

function openFile(name: string, expected?: string) {
	if (!fs.lstatSync(name).isFile()) throw new Error(unavailable);
	const fd = fs.openSync(name, fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_RDONLY);
	try {
		const actual = fs.fstatSync(fd, { bigint: true });
		if (!actual.isFile()) throw new Error(unavailable);
		const identity = identify(actual);
		if (expected && expected !== identity) throw new Error(unavailable);
		return { fd, st: fs.fstatSync(fd), identity };
	} catch (err) {
		fs.closeSync(fd);
		throw err;
	}
}

export function grantFile(house: Store, persona: string | null, input: string) {
	const absolute = expandHome(input);
	if (!path.isAbsolute(absolute) || !clean(input) || input.split("/").includes(".."))
		throw new Error("Enter a full path starting with / or ~/. Leave out parent directory steps (..).");
	const { real, why } = checkPath(house.root, input);
	if (!real) throw new Error("This path " + why + ".");
	if (!clean(real) || !fs.lstatSync(absolute).isFile()) throw new Error("Choose a regular file without a link.");
	if (/^\/(dev|proc|sys)(\/|$)/.test(real)) throw new Error("Choose a location outside system devices.");
	const { fd, identity } = withPinnedPath(house.root, real, {}, (name) => openFile(name));
	fs.closeSync(fd);
	const state = load(house);
	if (state.grants.some((g) => g.persona === persona && g.path === real)) throw new Error("Already granted here. Revoke it first to grant a replacement.");
	if (state.grants.length >= 100) throw new Error("Revoke a grant before adding more than 100.");
	const grant = { id: ulid(), persona, path: real, identity, ...(persona ? { bot: botIdentity(house, persona) } : {}) };
	state.grants.push(grant);
	save(house, state, "grant", [grant]);
}

export function removeFiles(house: Store, match: (g: Grant) => boolean) {
	const state = load(house);
	const gone = state.grants.filter(match);
	if (!gone.length) return false;
	state.grants = state.grants.filter((g) => !gone.includes(g));
	save(house, state, "revoke", gone);
	return true;
}

const shown = (g: Grant) => `/local/${g.id}/${path.basename(g.path)}`;
function allowed(house: Store, persona: string | undefined) {
	if (!persona) return [];
	const all = load(house).grants;
	return all.filter((g) => g.persona === null || (g.persona === persona && g.bot === botIdentity(house, persona)));
}

export function localPaths(house: Store, persona: string | undefined) {
	return allowed(house, persona).map(shown);
}

export function openGranted(house: Store, persona: string | undefined, key: string) {
	const g = allowed(house, persona).find((x) => key === shown(x));
	if (!g) throw new Error("No access to this file. Use local_list to see your grants.");
	try {
		if (checkPath(house.root, g.path).real !== g.path) throw new Error(unavailable);
		return withPinnedPath(house.root, g.path, {}, (name) => openFile(name, g.identity));
	} catch { throw new Error(unavailable); }
}
