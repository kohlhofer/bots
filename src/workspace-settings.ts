// The owner's settings for one persona's workspace, and the Setup page's Workspace card: what it may use (CPUs, memory, disk, the idle
// stop, whether it reaches the public web or only its listed sites, whether package registries stay reachable after its run read
// untrusted text), whether it runs, what its files take, its
// background commands and shared ports, and Stop, Close a port and Delete its files.
//
// The settings are a file only this process writes, from the owner's request: runs/workspaces/<persona>.json, in runs/, which no sandbox
// and no persona tool reads or writes. They are not in persona.md, so no proposal can carry them and an older bots ignores them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { ADMIN, effectiveRunsOn, type Persona } from "./persona.ts";
import { WORKSPACE_DEFAULTS } from "./workspace-limits.ts";
import { CONDA_HOSTS } from "./ws-tools.ts";
import type { Workspaces } from "./workspace.ts";
import type { BackgroundJobs } from "./ws-jobs.ts";

/** `web`: every command may reach any public https site; false holds every command to the persona's listed hosts and, with `registries`, the package registries. */
export type WorkspaceSettings = { cpus: number; memory_gb: number; disk_gb: number; idle_hours: number; registries: boolean; web: boolean };

export const DEFAULT_SETTINGS: WorkspaceSettings = { cpus: WORKSPACE_DEFAULTS.cpus, memory_gb: WORKSPACE_DEFAULTS.memoryMb / 1024, disk_gb: WORKSPACE_DEFAULTS.diskGb, idle_hours: WORKSPACE_DEFAULTS.idleMs / 3_600_000, registries: true, web: true };

/**
 * The package registries a workspace command still reaches when its run has read untrusted text and its network is narrowed to the
 * persona's listed hosts. Each serves packages by name; an address under them carries no data out that its sender can read back.
 * github.com is not here: a persona that needs it lists it.
 */
export const REGISTRY_HOSTS = ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "crates.io", "static.crates.io", "index.crates.io", "proxy.golang.org", "sum.golang.org", "rubygems.org", "index.rubygems.org", "repo.maven.apache.org", "repo1.maven.org", ...CONDA_HOSTS];

/** The bounds of each setting on this Mac. */
export function bounds(): Record<"cpus" | "memory_gb" | "disk_gb" | "idle_hours", [number, number]> {
	return { cpus: [1, Math.max(1, os.cpus().length)], memory_gb: [1, Math.max(1, Math.floor((os.totalmem() / 1024 ** 3) * 0.75))], disk_gb: [1, 500], idle_hours: [0.25, 72] };
}

const file = (house: House, persona: string) => path.join(house.runsDir(), "workspaces", `${persona}.json`);

/** The persona's settings: the file's valid values over the defaults; a value out of this Mac's bounds is held to them. */
export function readSettings(house: House, persona: string): WorkspaceSettings {
	let raw: Record<string, unknown> = {};
	try {
		const v = JSON.parse(fs.readFileSync(file(house, persona), "utf8"));
		if (v && typeof v === "object" && !Array.isArray(v)) raw = v;
	} catch {}
	const b = bounds();
	const out = { ...DEFAULT_SETTINGS };
	for (const k of ["cpus", "memory_gb", "disk_gb", "idle_hours"] as const) {
		const n = raw[k];
		if (typeof n === "number" && Number.isFinite(n)) out[k] = Math.min(b[k][1], Math.max(b[k][0], k === "idle_hours" ? n : Math.round(n)));
	}
	if (typeof raw.registries === "boolean") out.registries = raw.registries;
	if (typeof raw.web === "boolean") out.web = raw.web;
	for (const k of ["cpus", "memory_gb"] as const) out[k] = Math.min(out[k], b[k][1]);
	return out;
}

/** Why a requested set of settings is refused, or the settings to write. */
export function checkSettings(set: unknown): { ok: WorkspaceSettings } | { error: string } {
	if (!set || typeof set !== "object" || Array.isArray(set)) return { error: "settings must be an object" };
	const o = set as Record<string, unknown>;
	const b = bounds();
	const out = { ...DEFAULT_SETTINGS };
	for (const k of ["cpus", "memory_gb", "disk_gb", "idle_hours"] as const) {
		const v = o[k];
		if (typeof v !== "number" || !Number.isFinite(v)) return { error: `${k} must be a number` };
		if (k !== "idle_hours" && !Number.isInteger(v)) return { error: `${k} must be a whole number` };
		if (v < b[k][0] || v > b[k][1]) return { error: `${k} must be from ${b[k][0]} to ${b[k][1]} on this Mac` };
		out[k] = v;
	}
	if (typeof o.registries !== "boolean") return { error: "registries must be true or false" };
	out.registries = o.registries;
	// Absent from a page loaded before this setting existed: the default, the whole public web.
	if (o.web !== undefined && typeof o.web !== "boolean") return { error: "web must be true or false" };
	out.web = o.web ?? true;
	const extra = Object.keys(o).filter((k) => !(k in DEFAULT_SETTINGS));
	if (extra.length) return { error: `unknown setting ${extra[0]}` };
	return { ok: out };
}

export type WorkspaceEnv = { house: House; workspaces: Workspaces; jobs: BackgroundJobs; log(line: string): void; name(id: string): string; afterChange?(): void };

export type WorkspaceView = {
	settings: WorkspaceSettings;
	bounds: ReturnType<typeof bounds>;
	running: boolean;
	/** The volume: its size, and the space its files take on this Mac's disk now (undefined when that cannot be read). */
	volume: { exists: boolean; size_gb?: number; used_bytes?: number };
	jobs: { id: string; command: string; started: string }[];
	ports: { port: number; url: string; since: string }[];
	/** The disk setting differs from the volume's size: it takes effect when the files are deleted and made again. */
	disk_pending?: boolean;
	registries: string[];
};

/** The card for a persona that works in a workspace, or has files left in one; undefined for any other. */
export function workspaceView(env: WorkspaceEnv, p: Persona): WorkspaceView | undefined {
	if (p.id === ADMIN) return undefined;
	const vol = env.workspaces.volumeInfo(p.id);
	if (effectiveRunsOn(p) !== "workspace" && !vol.exists) return undefined;
	const settings = readSettings(env.house, p.id);
	return {
		settings,
		bounds: bounds(),
		running: env.workspaces.running(p.id),
		volume: vol,
		jobs: env.jobs.running(p.id).map((j) => ({ id: j.id, command: j.command, started: j.started })),
		ports: env.workspaces.shares(p.id),
		...(vol.exists && vol.size_gb !== undefined && vol.size_gb !== settings.disk_gb ? { disk_pending: true } : {}),
		registries: REGISTRY_HOSTS,
	};
}

/**
 * The owner's action on the card: `settings` writes the file (it applies at the workspace's next start, the disk when its files are made
 * again), `stop` stops it now (its background commands are cut off), `unshare` closes a shared port, `delete` stops it and removes its
 * files (`confirm` must be the persona's id).
 */
export async function workspaceAction(env: WorkspaceEnv, p: Persona | undefined, id: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
	const refuse = (status: number, error: string) => ({ status, body: { error } });
	if (!p) return refuse(404, `no persona ${id}`);
	if (p.id === ADMIN) return refuse(403, "Admin has no workspace.");
	const name = env.name(id);
	switch (body.action) {
		case "settings": {
			const c = checkSettings(body.settings);
			if ("error" in c) return refuse(400, c.error);
			writeAtomic(file(env.house, id), `${JSON.stringify(c.ok, null, 2)}\n`);
			env.log(`EVENT workspace ${id} settings ${JSON.stringify(c.ok)} (by ${env.house.owner.id})`);
			env.afterChange?.();
			const running = env.workspaces.running(id);
			return { status: 200, body: { ok: true, settings: c.ok, note: running ? `Saved. ${name}'s workspace runs with its old settings until it next starts; Stop it to apply them now.` : "Saved. They apply when its workspace next starts." } };
		}
		case "stop":
			await env.workspaces.stop(id);
			env.afterChange?.();
			return { status: 200, body: { ok: true } };
		case "unshare": {
			const port = Number(body.port);
			if (!env.workspaces.unshare(id, port)) return refuse(404, `port ${body.port} is not shared`);
			env.afterChange?.();
			return { status: 200, body: { ok: true } };
		}
		case "delete": {
			if (body.confirm !== id) return refuse(400, `Type ${id} to delete ${name}'s workspace files.`);
			const ok = await env.workspaces.removeVolume(id);
			env.afterChange?.();
			return ok ? { status: 200, body: { ok: true } } : refuse(500, `${name}'s workspace files could not be removed. Nothing else changed.`);
		}
		default:
			return refuse(400, 'action must be "settings", "stop", "unshare" or "delete"');
	}
}
