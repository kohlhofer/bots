// The Setup and Settings pages' side of the runtime: the envs the page modules read and write through (tool-toggles.ts, runs-on.ts,
// workspace-settings.ts, persona-settings.ts, memory-edit.ts, app-grants.ts, settings.ts), built from what the runtime holds now. Every
// write is synchronous from the read to the sweep that follows it (docs/settings-page.md).
import path from "node:path";
import type { Config } from "./config.ts";
import { ulid, type House } from "./house.ts";
import type { Loaded, McpCheck, Persona } from "./persona.ts";
import { ownerUnavailable, type Host } from "./platform.ts";
import { readPending } from "./proposal.ts";
import { readPendingScriptCards } from "./script-card.ts";
import { setTool as changeTool, toolsView as viewTools, type ToggleEnv } from "./tool-toggles.ts";
import { runsOnView, setRunsOn as changeRunsOn, type RunsOnEnv } from "./runs-on.ts";
import { workspaceAction, workspaceView, type WorkspaceEnv } from "./workspace-settings.ts";
import { personaSettingsView, setPersonaSettings as changePersonaSettings } from "./persona-settings.ts";
import { memoryEditView, setMemory as setMemoryText } from "./memory-edit.ts";
import type { MemoryChange } from "./memory-log.ts";
import { grantRows as appGrantRows, setGrant as changeGrant, type GrantRow } from "./app-grants.ts";
import { pluginsKey, settingsView, type SettingsEnv } from "./settings.ts";
import { bundledOn, keptOn, type Installed } from "./plugin.ts";
import { realOr } from "./shell-box.ts";
import { CONNECTION_CALL } from "./tools/connections.ts";
import type { Availability } from "./browser.ts";
import type { Workspaces } from "./workspace.ts";
import type { BackgroundJobs } from "./ws-jobs.ts";

type Answer = { status: number; body: Record<string, unknown> };

export type SetupHostEnv = {
	house: House;
	config: Config;
	log: (line: string) => void;
	now: () => number;
	name: (id: string) => string;
	host: Host;
	personas: () => Loaded;
	mcpCheck: () => McpCheck;
	plugins: Installed;
	/** Why a persona may not lose a plugin's opt-in now (src/plugin-house.ts release). */
	release: (plugin: string, optIn: string, persona: string) => string | undefined;
	/** Whether a persona has open work a plugin holds (src/plugin-house.ts holds). */
	openWork: (persona: string) => boolean;
	browserAvailability: () => Availability;
	boxAvailability: () => Availability;
	workspaces: Workspaces;
	jobs: BackgroundJobs;
	/** The tools a persona's runs get, as its Setup page lists them. */
	toolNames: (p: Persona) => Promise<string[]>;
	/** The house's model entries as the Setup page offers them: the default first. */
	models: () => { name: string; id: string; provider: string; default: boolean }[];
	sweep: () => void;
	/** The persona has a run going. */
	running: (id: string) => boolean;
	/** After the owner's memory edit: the event, then the archive; the lines that moved. */
	memoryChanged: (c: MemoryChange) => number;
	isMcp: (connection: string) => boolean;
	/** What the Settings page shows of the process (src/settings.ts), the parts not read from bots.yaml or the plugins. */
	process: () => Pick<SettingsEnv, "model" | "modelState" | "sha" | "startedAt" | "secrets" | "home">;
};

export class SetupHost {
	private env: SetupHostEnv;

	constructor(env: SetupHostEnv) {
		this.env = env;
	}

	/** What the Setup page's tool switches need to know now. */
	toggleEnv(): ToggleEnv {
		const { house, host } = this.env;
		return {
			house,
			mcpCheck: this.env.mcpCheck,
			limits: this.env.config,
			name: this.env.name,
			release: this.env.release,
			waiting: (id) => readPending(house).filter((p) => p.target === id).length + readPendingScriptCards(house).filter((c) => c.persona === id).length,
			unavailable: (tool: string) => {
				if (tool === "shell" || tool === "build") return ownerUnavailable(tool, host);
				if (tool === "browser") {
					const a = this.env.browserAvailability();
					return a.state === "not_ready" ? a.why : undefined;
				}
				return this.env.plugins.catalog.get(tool)?.available();
			},
			notHere: (tool: string) => (tool === "shell" || tool === "build" ? ownerUnavailable(tool, host) : undefined),
			workspaceFirst: () => this.env.boxAvailability().state === "ready",
		};
	}

	/** The tools section of a persona's setup JSON: every tool it holds is a switch, fixed, or set by Admin. */
	async toolsSetup(p: Persona) {
		return viewTools(this.toggleEnv(), p.id, await this.env.toolNames(p), CONNECTION_CALL);
	}

	private runsOnEnv(): RunsOnEnv {
		return { house: this.env.house, mcpCheck: this.env.mcpCheck, limits: this.env.config, name: this.env.name, availability: this.env.boxAvailability, notHere: () => ownerUnavailable("shell", this.env.host) };
	}

	/** After a write from the page: the sweep reads it at once. */
	private written() {
		return { ulid, now: this.env.now, log: this.env.log, afterWrite: () => this.env.sweep() };
	}

	/** The "Where it works" row of a persona's setup JSON, or undefined for a persona with no shell; see runs-on.ts. */
	runsOnSetup(p: Persona) {
		return runsOnView(this.runsOnEnv(), p);
	}

	/** The owner moves a persona's shell between a container and this Mac from the Setup page. Synchronous from the read to the sweep. */
	setRunsOn(id: string, body: Record<string, unknown> | undefined): Answer {
		return changeRunsOn(this.runsOnEnv(), id, body, this.written());
	}

	private workspaceEnv(): WorkspaceEnv {
		return { house: this.env.house, workspaces: this.env.workspaces, jobs: this.env.jobs, log: this.env.log, name: this.env.name };
	}

	/** The Workspace card of a persona's setup JSON; see workspace-settings.ts. */
	workspaceSetup(p: Persona) {
		return workspaceView(this.workspaceEnv(), p);
	}

	/** The owner's settings, Stop, Close a port or Delete on a persona's Workspace card. */
	workspaceAction(id: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
		return workspaceAction(this.workspaceEnv(), this.env.personas().personas.get(id), id, body);
	}

	/** The Setup page's forms for a persona's schedule, limits, conversation and instructions; see persona-settings.ts. */
	personaSettingsSetup(p: Persona) {
		return personaSettingsView({ ...this.runsOnEnv(), models: this.env.models() }, p);
	}

	/** The owner changes a persona's schedule, limits, conversation or instructions from the Setup page. Synchronous from the read to the sweep. */
	setPersonaSettings(id: string, body: Record<string, unknown> | undefined): Answer {
		return changePersonaSettings(this.runsOnEnv(), id, body, { log: this.env.log, afterWrite: () => this.env.sweep() });
	}

	/** The Setup page's memory form for a persona: memory.md as it is and its hash; see memory-edit.ts. */
	memoryEditSetup(p: Persona) {
		return memoryEditView(this.env.house, p.id, this.env.config.memoryChars, this.env.name(p.id));
	}

	/** The owner replaces a persona's memory.md from the Setup page; then what is due moves to its archive, as after a Keep. */
	setMemory(id: string, body: Record<string, unknown> | undefined): Answer {
		return setMemoryText(
			{
				house: this.env.house,
				now: this.env.now,
				maxChars: this.env.config.memoryChars,
				name: this.env.name,
				exists: (p) => this.env.personas().personas.has(p),
				running: this.env.running,
				openWork: this.env.openWork,
				log: this.env.log,
				changed: this.env.memoryChanged,
			},
			id,
			body,
		);
	}

	/** The Settings page: the model, the plugins and a little of this computer, as this process runs them. Reads only; the plugins' own checks run now. */
	settingsSetup() {
		const { config } = this.env;
		const personas = [...this.env.personas().personas.values()].map((p) => ({ id: p.id, name: this.env.name(p.id), tools: p.tools, helperTools: p.workers?.tools ?? [] }));
		return settingsView({
			...this.env.process(),
			sessionCompactTokens: config.sessionCompactTokens,
			plugins: this.env.plugins,
			pluginsKey: pluginsKey(config),
			listed: (config.plugins ?? []).map((p) => realOr(p)),
			off: (config.pluginsOff ?? []).map((p) => realOr(p)),
			bundled: bundledOn(config).map((p) => realOr(p)),
			kept: keptOn(config).map((p) => realOr(p)),
			personas,
			repoPlugins: path.resolve(import.meta.dirname, "..", "plugins"),
			house: this.env.house.root,
		});
	}

	/** The owner turns one `bots.tools` opt-in on or off from the Setup page; see tool-toggles.ts. Synchronous from the read to the sweep. */
	setTool(id: string, body: Record<string, unknown> | undefined): Answer {
		return changeTool(this.toggleEnv(), id, body, this.written());
	}

	/** The owner gives an MCP app to a persona, or takes it away, from the Apps page; see app-grants.ts. Synchronous from the read to the sweep. */
	setGrant(id: string, body: Record<string, unknown> | undefined): Answer {
		return changeGrant(this.toggleEnv(), id, body, this.env.isMcp, this.written());
	}

	/** Each persona's row under an MCP app on the Apps page: whether it holds it, and what giving it would say first. */
	grantRows(server: string): GrantRow[] {
		const loaded = this.env.personas();
		return appGrantRows(this.toggleEnv(), server, [...loaded.personas.keys(), ...loaded.errors.keys()].sort());
	}
}
