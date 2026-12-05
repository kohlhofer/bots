// A persona's setup as GET /api/personas/:id/setup describes it (src/web.ts), the parts the Setup page reads.
import { S, type PersonaFull } from "../lib/index.ts";

export type ToolRow = {
	tool: string; label: string; line: string; on: boolean; can: boolean; why?: string; warnings: string[]; notes: string[]; confirm: boolean;
	unavailable?: string; plugin?: { name: string; effect: string; taints?: boolean };
};
export type Tools = { hash: string; always: string[]; by_admin: { group: string; tools: string[] }[]; rows: ToolRow[]; fixed_note?: string; blocked?: string };
export type Probe = { state: "ready" | "checking" | "not_ready"; why?: string; startable?: boolean; check?: { model: string; level: string } };
export type RunsOn = { value: string; hash: string; offer?: string[]; blocked?: string; confirm: Record<string, string>; container: Probe };
export type WsSettings = { cpus: number; memory_gb: number; disk_gb: number; idle_hours: number; web?: boolean; registries?: boolean };
export type Workspace = {
	running: boolean; settings: WsSettings; bounds: Record<string, [number, number]>; disk_pending?: boolean;
	volume: { exists: boolean; used_bytes?: number; size_gb?: number };
	jobs: { command: string; started: string }[]; ports: { url: string; port: number; since: string }[];
};
/** One of the house's models a persona may run on (bots.yaml's models:), the default marked. */
export type ModelOption = { name: string; id: string; provider: string; default: boolean };
export type Edit = { schedule: string[]; runs_per_hour: number | null; turns: number | null; timeout: string | null; daily_tokens?: number | null; session: string; model?: string | null; models?: ModelOption[]; instructions: string; defaults: { runs_per_hour: number; turns: number; timeout_secs: number }; hash?: string; blocked?: string };
export type Skill = { name: string; summary?: string; state?: string; reads?: number; last_read?: string | null; body?: string };
export type Outcome = { at: string; result: string; by?: string; seen?: string };
export type Attempt = { at: string; change: { tool?: string; line?: string; action?: string; skill?: string }; why: string; expect: string; model: string; outcomes: Outcome[] };
export type Problem = { id: string; text: string; state: string; quiet?: string | null; attempts: Attempt[] };
export type Loses = { memory_lines?: number; memory_bytes?: number; own_schedules?: { id: string; what: string }[]; alex_schedules?: number; inbox_waiting?: number };
export type McpHeld = { entry: string; gated?: boolean; matches?: { tool: string; gated?: boolean }[] | null };
export type SetupData = {
	session: string; connections: { connection: string; operation: string; write: boolean }[]; mcp: McpHeld[]; mcp_deferred?: boolean;
	skills: Skill[]; instructions: string; memory: string; memory_archive?: string; jobs: { script: string; cron: string; to: string; timeout_secs: number; problem?: string }[];
	reflect: string; delete: { allowed: boolean; why?: string; loses?: Loses } | null; tools?: Tools; runs_on?: RunsOn; browser?: Probe; workspace?: Workspace;
	edit?: Edit; memory_edit?: { hash: string | null; text: string; max_chars: number; blocked?: string }; keep_notes?: { applies: boolean; on: boolean }; problems?: Problem[]; model?: string;
};
export type Schedule = { source: string; id: string; kind: string; cron?: string; at?: string; fired?: boolean; next_fire?: string | null; note?: string };
export type SetupPersona = PersonaFull & {
	bots: { tools: string[]; runs_per_hour: number; turns: number; timeout_secs: number; workers?: { daily: number } | null };
	schedules: Schedule[]; schedule_errors: string[]; runs_last_hour: number;
	session?: { mode?: string; conv?: string | number | null; upkeep?: unknown; compacting?: boolean; tokens?: number | null; window?: number | null; compact_at?: number } | null;
};

type SetupState = { setup: Record<string, SetupData | undefined>; skills: Record<string, Skill[] | undefined>; setupError?: string };
const state = () => S as unknown as SetupState;
export const setupOf = (id: string) => state().setup[id];
export const skillsOf = (id: string) => state().skills[id];
export const setupError = () => state().setupError || "";
export const setSetupError = (v: string) => { state().setupError = v; };
export const forgetSetup = (id: string) => { delete state().setup[id]; };

/** Whether the page's own forms may save: a hash to send with, and no reason from the server why not (Admin). */
export const canEditSetup = (c: SetupData | undefined): c is SetupData & { edit: Edit & { hash: string } } => !!(c && c.edit && c.edit.hash && !c.edit.blocked);

export const spanOf = (s: number, plural: (n: number, one: string) => string) => (s % 3600 === 0 ? plural(s / 3600, "hour") : s % 60 === 0 ? plural(s / 60, "minute") : plural(s, "second"));
