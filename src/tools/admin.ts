// The admin's tools: read the cast and persona files, propose a complete persona.md or a delete for the owner to approve.
// A proposal is exactly once: its id is memoized before the pending file is written, and a rerun that finds the file
// (pending or done) answers as the first attempt did.
import fs from "node:fs";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { PERSONA, ulid } from "../house.ts";
import { serverNames } from "../mcp.ts";
import { formatDuration } from "../config.ts";
import { ADMIN, optInNames, RESERVED, type McpCheck } from "../persona.ts";
import { cap, LEGACY_OWNER_ID, type Owner } from "../owner.ts";
import { guide } from "../prompt.ts";
import { proposeGit, type GitCardEnv } from "../git-card.ts";
import { listScripts, scriptProblem } from "../jobs.ts";
import { shellPathProblem } from "../shell-box.ts";
import type { McpCard } from "../approval.ts";
import type { ScriptCard } from "../script-card.ts";
import { check, checkDelete, file, MAX_PENDING, proposedNotice, readPending, readProposal, sendersWarning, what, writePending, type Proposal } from "../proposal.ts";
import { localIso } from "../records.ts";
import { proposeApp, type AppCardEnv } from "../app-card.ts";
import { proposeSettings, settingsNow, settingsText, type SettingsCardEnv } from "../settings-card.ts";
import { escapeControls, sha256 } from "../text.ts";
import type { BrowserEnv } from "./browser.ts";
import { caller, text, type ToolEnv } from "./common.ts";

export type AdminEnv = BrowserEnv & { notice(text: string, id: string, about?: string): void; proposed(p: Proposal): void; cardAdded?(c: McpCard): void; scriptCardAdded?(c: ScriptCard): void; /** Where an app card is made: absent, the admin has no bots_app_propose to call (a test). */ appCards?: AppCardEnv; /** Where a git card is made; absent in a test, as appCards. */ gitCards?: GitCardEnv; /** Where a settings card is made and the settings are read; absent in a test, as appCards. */ settingsCards?: SettingsCardEnv };

/** A proposal's bots.mcp names are checked as the runtime checks persona.md: against the MCP config, when readable. */
const mcpCheckOf = (env: ToolEnv): McpCheck => {
	const mcp = env.mcp;
	const connections = env.broker?.config;
	const catalog = env.plugins?.catalog;
	const core = env.plugins?.core;
	const notHere = { ...(env.notHere ? { notHere: env.notHere } : {}), ...(env.config.models?.length ? { models: new Set(env.config.models.map((m) => m.name)) } : {}) };
	if (!mcp) return { ...(connections ? { connections } : {}), ...(catalog ? { catalog } : {}), ...(core ? { core } : {}), ...notHere };
	return { ...(mcp.config.error ? { unreadable: mcp.config.error } : { servers: serverNames(mcp.config) }), tools: (server) => mcp.toolsOf(server), ...(connections ? { connections } : {}), ...(catalog ? { catalog } : {}), ...(core ? { core } : {}), ...notHere };
};

/** A top-level text key (`name:` or `description:`) of a persona.md, unquoted, from its frontmatter. */
function frontText(t: string, key: "name" | "description"): string {
	const fm = t.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
	const raw = fm.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"))?.[1]?.trim() ?? "";
	if (raw.startsWith('"')) {
		try {
			return JSON.parse(raw);
		} catch {}
	}
	if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
	return raw;
}

/** A cast line: `- id — name — description`, without the name when it has none. */
function castLine(id: string, t: string): string {
	const name = escapeControls(frontText(t, "name"));
	const description = escapeControls(frontText(t, "description")) || "(no description)";
	return `- ${id}${name ? ` — ${name}` : ""} — ${description}`;
}

const replyFor = (p: Proposal, owner: Owner) =>
	p.action === "delete"
		? `Proposed ${p.id}: delete personas/${p.target}/. ${cap(owner.name)} decides; the outcome comes back as a message. End your turn now.`
		: `Proposed ${p.id}: ${what(p)} ${file(p)}. ${cap(owner.name)} decides; the outcome comes back as a message. End your turn now.`;

export function adminTools(env: AdminEnv) {
	const cast = () => {
		try {
			return fs
				.readdirSync(path.join(env.house.root, "personas"))
				.filter((id) => PERSONA.test(id) && fs.statSync(env.house.personaDir(id)).isDirectory())
				.sort();
		} catch {
			return [];
		}
	};

	const read = defineTool({
		name: "bots_persona_read",
		description: "With no persona: the cast, each persona's id, name and description. With a persona id: its whole persona.md, to read before you propose a change.",
		parameters: obj({ persona: opt(str({ description: "Optional persona id." })) }),
		replay: "safe",
		execute: async ({ persona }, api, context) => {
			// Offered to the admin only; a persona.md that names it by hand, or a worker, still reads nothing.
			const c = await caller(api, context);
			if (c.conv.kind !== "persona" || c.conv.persona !== ADMIN) return text("Not available: only the admin reads other personas' files.");
			const ids = cast();
			if (!persona) {
				const lines = ids.map((id) => {
					const f = path.join(env.house.personaDir(id), "persona.md");
					return fs.existsSync(f) ? castLine(id, fs.readFileSync(f, "utf8")) : `- ${id} — (no persona.md)`;
				});
				return text(
					`The cast (id — name — description; a persona without a name has none):\n${lines.join("\n")}\nThe name is for people; address a persona by its id, also in bots_send. Read one with bots_persona_read(persona).`,
				);
			}
			if (!PERSONA.test(persona)) return text(`Not read: ${JSON.stringify(persona)} is not a persona id.`);
			const f = path.join(env.house.personaDir(persona), "persona.md");
			if (!fs.existsSync(f)) return text(`Not read: no persona ${persona}. Known: ${ids.join(", ")}.`);
			return text(`personas/${persona}/persona.md:\n\n${fs.readFileSync(f, "utf8")}`);
		},
	});

	// Built from the code each call, so it always names what this runtime accepts.
	const options = defineTool({
		name: "bots_persona_options",
		description: "Every key a persona.md may have, every opt-in tool, MCP server and connection a persona can be given, with defaults and rules. Read it before you propose a change. MCP servers are listed by name with how many tools each has; pass server to list one server's tools.",
		parameters: obj({ server: opt(str({ description: "An MCP server's name: list only its tools." })) }),
		replay: "safe",
		execute: async ({ server }) => text(server === undefined ? await personaOptions(env) : await serverOptions(env, server)),
	});

	/** The shared path of propose and delete: memoized id, rerun finds its file, checks, pending file, notice. */
	async function submit(
		api: Parameters<typeof read.execute>[1],
		context: Parameters<typeof read.execute>[2],
		build: (requestedBy: string[]) => { action: Proposal["action"]; target: string; content: string; reason: string; warnings: string[] },
	): Promise<string> {
		const c = await caller(api, context);
		if (c.conv.kind !== "persona" || c.conv.persona !== ADMIN || !c.run) return "Not available: only the admin persona proposes persona changes, in a run.";
		const fixed = await api.memo<{ id: string; asked_at: string }>("proposal", { id: `prop_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
		const found = readProposal(env.house, fixed.id);
		if (found) {
			// An earlier attempt wrote the card; a crash may have cut it off before the owner was told (the notice id makes it once).
			if (!found.done) env.notice(proposedNotice(env.house, found.p), `prop-${found.p.id}`, ADMIN);
			return replyFor(found.p, env.house.owner);
		}
		const refused = await api.memo<string>("refused", context);
		if (refused !== undefined) return refused;
		const requestedBy = c.run.senders.map((s) => escapeControls(s));
		let built;
		try {
			if (readPending(env.house).length >= MAX_PENDING) throw new Error(`${MAX_PENDING} proposals already wait for ${env.house.owner.name}`);
			built = build(requestedBy);
		} catch (err) {
			return api.memo<string>("refused", `Not proposed: ${(err as Error).message}.`, context);
		}
		const base = (() => {
			try {
				return fs.readFileSync(path.join(env.house.personaDir(built.target), "persona.md"), "utf8");
			} catch {
				return null;
			}
		})();
		const w = sendersWarning(requestedBy, env.house.owner.id);
		const p: Proposal = {
			id: fixed.id,
			from: ADMIN,
			run: c.run.runId,
			session: "",
			requested_by: requestedBy,
			action: built.action,
			target: built.target,
			content: built.content,
			reason: built.reason,
			base,
			hash: sha256(built.action === "delete" ? (base ?? "") : built.content),
			warnings: [...built.warnings, ...(w ? [w] : [])],
			asked_at: fixed.asked_at,
		};
		writePending(env.house, p);
		env.log(`EVENT proposed ${p.id} ${p.action} ${p.target}`);
		if (process.env.BOTS_TEST_PROPOSE_PAUSE) await new Promise((r) => setTimeout(r, Number(process.env.BOTS_TEST_PROPOSE_PAUSE) * 1000));
		env.notice(proposedNotice(env.house, p), `prop-${p.id}`, ADMIN);
		env.proposed(p);
		return replyFor(p, env.house.owner);
	}

	const propose = defineTool({
		name: "bots_persona_propose",
		description:
			`Propose a complete new persona.md (frontmatter and body) for a persona, new or existing. ${cap(env.house.owner.name)} sees the diff and approves or rejects it; nothing changes until it is approved. End your turn after proposing.`,
		parameters: obj({
			persona: str({ description: "The persona id the file is for." }),
			content: str({ description: "The complete persona.md, starting with ---." }),
			reason: str({ description: "One line: why this change." }),
		}),
		replay: "safe",
		execute: async ({ persona, content, reason }, api, context) => {
			// A glob in the proposal is spelled out for the owner, so its server has to be connected to answer what it matches.
			await env.mcp?.ensure([...env.mcp.config.servers.keys()], env.now());
			return text(
				await submit(api, context, () => {
					const target = String(persona ?? "");
					const body = String(content ?? "");
					if (!body.startsWith("---\n")) throw new Error("the content must start with a --- frontmatter line; give the complete persona.md");
					let base: string | null = null;
					try {
						if (PERSONA.test(target)) base = fs.readFileSync(path.join(env.house.personaDir(target), "persona.md"), "utf8");
					} catch {}
					return { action: "write", target, content: body, reason: String(reason ?? "").trim(), warnings: check(target, body, String(reason ?? ""), base, mcpCheckOf(env), env.config, (script) => scriptProblem(env.house.root, script), (p) => shellPathProblem(env.house.root, p), env.house.owner) };
				}),
			);
		},
	});

	const del = defineTool({
		name: "bots_persona_delete",
		description:
			`Propose deleting a persona, only when ${env.house.owner.name} asked for it in a message in this run. ${cap(env.house.owner.name)} sees what goes and approves or rejects it; its directory moves to the archive, nothing is erased. End your turn after proposing.`,
		parameters: obj({
			persona: str({ description: "The persona id to delete." }),
			reason: str({ description: `One line: why, in ${env.house.owner.name}'s words.` }),
		}),
		replay: "safe",
		execute: async ({ persona, reason }, api, context) =>
			text(
				await submit(api, context, (requestedBy) => {
					const target = String(persona ?? "");
					return { action: "delete", target, content: "", reason: String(reason ?? "").trim(), warnings: checkDelete(env.house, target, String(reason ?? ""), requestedBy) };
				}),
			),
	});

	const app = defineTool({
		name: "bots_app_propose",
		description: `Ask ${env.house.owner.name} to add an MCP server by its address and give it to bots, on a card. ${cap(env.house.owner.name)} adds it from the card: bots asks the server what sign-in it needs, registers itself where the server allows, and ${env.house.owner.name} signs in or types a token on the Apps page. You never see or ask for a credential. Use it when ${env.house.owner.name} asks for a service a server exists for; the address is the one the service documents for its MCP server, often ending in /mcp. End your turn after proposing.`,
		parameters: obj({
			name: str({ description: "The app's name: lowercase letters, digits, - and _, at most 32. Its tools reach a bot as <name>_<tool>." }),
			url: str({ description: "The MCP server's address, https." }),
			description: str({ description: "One line: what the server is." }),
			give: { type: "array", items: { type: "string" }, description: "The persona ids that get the whole server once it is added; may be empty. Not the admin." } as never,
			why: str({ description: `One line: why, in ${env.house.owner.name}'s words where there are some.` }),
		}),
		replay: "safe",
		execute: async ({ name, url, description, give, why }, api, context) => {
			const cards = env.appCards;
			if (!cards) return text("Not proposed: app cards are not available here.");
			const c = await caller(api as never, context);
			const list = Array.isArray(give) ? (give as unknown[]).map((g) => String(g ?? "").trim()) : [];
			return text(await proposeApp(cards, api, context, c.run?.runId ?? "", { name: String(name ?? ""), url: String(url ?? ""), description: String(description ?? ""), give: list, why: String(why ?? "") }));
		},
	});

	const git = defineTool({
		name: "bots_git_propose",
		description: `Ask ${env.house.owner.name} for a git connection a persona's shell can push and pull through, on a card. The address is https://github.com/<account> for every repository of that account the token reaches, or https://github.com/<account>/<repo> for one. ${cap(env.house.owner.name)} adds it from the card and types a GitHub token there; you never see or ask for it. Once it is approved, propose the persona.md that names it under bots.shell.connections. End your turn after proposing.`,
		parameters: obj({
			name: str({ description: "The connection's name: lowercase letters, digits, - and _, at most 32, e.g. sites-git." }),
			url: str({ description: "https://github.com/<account> or https://github.com/<account>/<repo>." }),
			description: str({ description: "One line, at most 200 characters: what it is for." }),
			why: str({ description: `One line: why, in ${env.house.owner.name}'s words where there are some.` }),
		}),
		replay: "safe",
		execute: async ({ name, url, description, why }, api, context) => {
			const cards = env.gitCards;
			if (!cards) return text("Not proposed: git cards are not available here.");
			const c = await caller(api as never, context);
			return text(await proposeGit(cards, api, context, c.run?.runId ?? "", { name: String(name ?? ""), url: String(url ?? ""), description: String(description ?? ""), why: String(why ?? "") }));
		},
	});

	const settingsRead = defineTool({
		name: "bots_settings_read",
		description: `The settings ${env.house.owner.name} can change on the Settings page, as the next start reads them: the name, the limits, the model and the plugins' settings (the voice model, the embedding model), with the names bots_settings_propose takes. Never a key.`,
		parameters: obj({}),
		replay: "safe",
		execute: async (_args, api, context) => {
			const c = await caller(api as never, context);
			if (c.conv.kind !== "persona" || c.conv.persona !== ADMIN) return text("Not available: only the admin reads the settings.");
			if (!env.settingsCards) return text("Not available here.");
			return text(settingsText(await settingsNow(env.settingsCards), env.house.owner.name));
		},
	});

	const settingsPropose = defineTool({
		name: "bots_settings_propose",
		description: `Ask ${env.house.owner.name} to change settings the Settings page changes, on a card: the name, a limit, the model's keys, or a plugin's setting such as the voice or embedding model. Read bots_settings_read first for the names and what they are now. ${cap(env.house.owner.name)} stages it from the card and applies it with a restart; nothing changes before. You never set or see a key: a key_file names a file ${env.house.owner.name} fills. Use it only when ${env.house.owner.name} asks for the change. End your turn after proposing.`,
		parameters: obj({
			set: opt({ type: "object", additionalProperties: true, description: "Settings by their dotted names (owner.name, concurrency, voice.id, embeddings.base_url, ...): text, a number, yes/no, or null to leave the field out. May be left out when model is given." } as never),
			model: opt({ type: "object", additionalProperties: true, description: "Keys of the default model's entry (id, thinking, chat_thinking, context_window, max_tokens, images, base_url, key_file, ...), or null to leave one out. May be left out." } as never),
			why: str({ description: `One line: why, in ${env.house.owner.name}'s words where there are some.` }),
		}),
		replay: "safe",
		execute: async ({ set, model, why }, api, context) => {
			const c = await caller(api as never, context);
			if (c.conv.kind !== "persona" || c.conv.persona !== ADMIN) return text("Not available: only the admin proposes settings.");
			if (!env.settingsCards) return text("Not proposed: settings cards are not available here.");
			const map = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
			return text(await proposeSettings(env.settingsCards, api, context, c.run?.runId ?? "", { set: map(set), model: map(model), why: String(why ?? "") }));
		},
	});

	return { read, options, propose, del, app, git, settingsRead, settingsPropose };
}

/** One MCP server's tools, for bots_persona_options with server. */
export async function serverOptions(env: ToolEnv, name: string): Promise<string> {
	if (!env.mcp) return "MCP is not set up in this runtime.";
	if (env.mcp.config.error) return `The MCP config cannot be read: ${env.mcp.config.error}.`;
	const servers = await env.mcp.catalog(env.now());
	const s = servers.find((x) => x.name === name);
	if (!s) return `No MCP server ${JSON.stringify(escapeControls(name))}. Known: ${servers.map((x) => x.name).join(", ") || "none"}.`;
	if (!s.up) return `${s.name} is unavailable now: ${s.why}; its tools cannot be listed.`;
	const out = [`# ${s.name}'s tools (bots.mcp: ${s.name}/<tool>, or ${s.name} for all of them)`, ...(s.description ? [s.description] : [])];
	if (!s.tools.length) out.push("It lists no tools.");
	for (const t of s.tools) out.push(`- ${s.name}/${t.name}: ${t.description.replace(/\s+/g, " ").slice(0, 160)}`);
	return out.join("\n");
}

/** The house's model entries as the admin's catalogue names them: each name and model id, the default marked. */
function modelNames(config: ToolEnv["config"]): string {
	const list = config.models ?? [];
	if (list.length < 2) return `this house has ${list.length ? `one model (${list[0].name}: ${list[0].id})` : "no model yet"}, so there is nothing to choose`;
	return `this house has ${list.map((m) => `${m.name} (${m.id}${m === config.model ? ", the default" : ""})`).join(", ")}`;
}

/** The catalogue the admin reads before proposing: the persona.md format, opt-in tools and MCP servers with their tools. */
export async function personaOptions(env: ToolEnv): Promise<string> {
	const catalog = env.plugins?.catalog ?? new Map();
	const g = { ...guide(16000, env.house.owner), ...Object.fromEntries([...catalog].map(([t, d]) => [t, d.guide])) };
	const n = env.house.owner.name;
	const needs = [...catalog].filter(([, d]) => d.minTimeoutMs !== undefined).map(([t, d]) => ` ${t} needs at least ${formatDuration(d.minTimeoutMs!)}.`).join("");
	const helpers = [...catalog].filter(([, d]) => d.workers).map(([t]) => t).join(" and ");
	const out: string[] = [
		"# What a persona.md can contain",
		"",
		"Frontmatter between --- lines has three keys, name, description and bots; any other key fails the load. The persona's instructions follow as the body.",
		"- name: a short display name for people, like \"Chief of Staff\"; optional, one line of at most 40 characters. The id (the folder name) stays the address: bots_send, schedules and links use the id, never the name.",
		"- description: one line, shown in the cast.",
		"- bots: a block with these keys, all optional:",
		`  - schedule: ${cap(n)}'s cron expressions, e.g. ["0 7 * * *"]; only ${n} sets these. Default none.`,
		`  - runs_per_hour: runs in an hour before the persona pauses and ${n} is asked, a whole number of at least 1. Default ${env.config.runsPerHour}. ${cap(n)}'s messages, Run now, session upkeep, workers and the weekly review do not count.`,
		`  - daily_tokens: the model tokens the persona may use in a day (its runs, its workers, its builds and the checks made for it), a whole number of at least 1. Past it, its runs that ${n} did not ask for (schedules, jobs, messages from other personas, goals, agents' requests) wait until midnight; ${n}'s own messages still run. Default none: only the house's caps.`,
		`  - model: the name of one of the house's models in bots.yaml, for the persona's runs, its workers, its session upkeep and its weekly review; ${modelNames(env.config)}. Default: the house's default model. A name the house lacks fails the load. The browser's checks, the goal judge and builds use the default model whatever this says. Moving a persona to another model can send its conversation to another provider: say so in the reason.`,
		`  - turns: tool rounds a run may take, a whole number of at least 1. Default ${env.config.turns}.`,
		`  - timeout: per run, like 15m or 1h. Default ${formatDuration(env.config.timeoutMs)}.${needs}`,
		"  - session: continuous (default; one conversation that goes on run to run, summarized when long) or fresh (starts over every run).",
		`  - reflect: weekly (default; once a week, at bots.yaml's reflect_at with personas 10 minutes apart, the persona reviews its week's runs and ${n}'s feedback, then updates its skills and tidies its memory; not counted against runs_per_hour) or off.`,
		"  - tools: a list of opt-in tools from the list below.",
		`  - mcp: a list of MCP servers or single tools, \`server\` or \`server/tool\`; \`server/search_*\` is a glob over the tool's name, with \`*\` as the only glob character. Prefer single tools: a whole server or a glob gives more than you name, including tools the server adds later, and such a later tool still needs ${n}'s approval. A proposal that adds a glob lists what it matches now, and is refused while the server is down. A persona whose entries give more than 20 tools finds them with mcp_search and runs them with mcp_call instead of holding each one. Any tool not known to only read needs ${n}'s approval on a card, unless ${n} alone started the run of a session: fresh persona.`,
		`  - workers: {daily: N, tools: [...]} lets the persona spawn workers; daily defaults to 5; ${helpers ? `worker tools may only be ${helpers} and must also be in tools` : "workers get only the file tools here, so there are no worker tools"}.`,
		`  - jobs: a list of at most 10 scheduled scripts that run with no model, each {id, cron, script, to?, timeout?}: id a-z, 0-9 and _; cron as for schedule; script a bare file name from the house's scripts/ folder; to${env.house.owner.id === LEGACY_OWNER_ID ? " alex (default)" : ` is left out (default: the output goes to ${n})`} or persona (the output becomes a message to this persona, read as data); timeout default 5m, at most 15m. Only ${n} puts scripts there, or a persona with script_propose on a card ${n} approves, and a proposal that names one that is not there is refused. Scripts there now: ${(env.house ? listScripts(env.house.root) : []).join(", ") || "none"}.`,
		`  - shell: {write: [paths], read: [paths], hosts: [names], env: [names], secrets: [names], connections: [names]}, used only while shell is in tools (with shell off the block is kept and ignored). Every shell command runs as ${n} in a sandbox that starts in work/, writes only work/, reads nothing in the home folder but work/, its own persona folder and git's config, and has no network, unless this widens it. write and read add folders (absolute or ~/, existing; never the house beyond work/, the bots code, ~/Library/LaunchAgents or a hidden folder of the home folder such as ~/.config or ~/.ssh); a written folder is also read. A .git deeper than the top of a written folder stays closed, and a .git's hooks and config always do. hosts adds hosts reached through the sandbox's proxy (github.com, *.example.com, 127.0.0.1:8199; an address or localhost needs its port). env passes these environment variables of the runtime (never OMLX_API_KEY or BOTS_*). secrets passes, per command, the file ~/.config/bots/secrets/<NAME> as environment variable NAME (${n} creates it, mode 600; the runtime's own environment holds no secret), for a token such as KNOWLEDGE_GITHUB_TOKEN. connections names api connections of connections.json that ${n} opened to a shell (a \`shell\` field in the definition): every command can then reach exactly what that field lists under the connection's base URL (git remotes of it work as written), with the credential added by the runtime and never shown to the shell, and with no card. List no folder whose files ${n} or a launchd job runs: what shell writes there runs later outside the sandbox.`,
		`  - runs_on: where the persona's shell runs: mac (default; this Mac's sandbox, with the write, read and hosts above), container (a throwaway Linux container per command that sees work/ and the listed folders) or workspace (its own Linux container that keeps /ws between commands and runs, for clones, packages and builds; it sees /ws and work/ only, none of the listed folders). A container or workspace reaches any public https site, or only its connections' sites when shell.connections names some; shell.secrets come to it per command as on the Mac, and a command that holds one reaches only the listed hosts. A card that changes it says what the move changes; ${n} can also move it on the persona's Setup page.`,
		`- Reserved ids: ${RESERVED.join(", ")}. Your own file, ${ADMIN}, gets no tools, MCP or workers.`,
		"- Every persona always has the house tools (messages, memory, recall, its own schedules, its own skills and problem record, files in work/); they are not listed.",
		"- Skills: every persona learns its own, playbooks it saves with bots_skill_save and reads with bots_skill_read; no persona.md key is needed (bots.skills is ignored). A skill is text: it never gives a tool or a permission.",
		"",
		"# Opt-in tools (bots.tools)",
		...optInNames(env.plugins?.catalog).map((t) => `- ${t}: ${g[t] ?? ""}`),
		"",
		"# MCP servers (bots.mcp)",
	];
	if (!env.mcp) out.push("MCP is not set up in this runtime.");
	else if (env.mcp.config.error) out.push(`The MCP config cannot be read: ${env.mcp.config.error}.`);
	else {
		const servers = await env.mcp.catalog(env.now());
		if (!servers.length) out.push(`None configured in ${env.mcp.config.file}.`);
		else out.push("Each server's tools are a call away: bots_persona_options with server: <name>. Name single tools in bots.mcp where you can.");
		for (const s of servers) out.push(`- ${s.name}${s.description ? `: ${s.description}` : ""}${s.up ? ` (${s.tools.length} ${s.tools.length === 1 ? "tool" : "tools"})` : ` (unavailable now: ${s.why}; its tools cannot be listed)`}`);
	}
	out.push("", "# Connections (bots.connections)");
	const cfg = env.broker?.config;
	if (!cfg) out.push("Connections are not set up in this runtime.");
	else if (cfg.error) out.push(`connections.json cannot be read: ${cfg.error}.`);
	else {
		const apis = [...cfg.connections.values()].filter((c) => c.type === "api");
		if (!apis.length && !cfg.invalid.size) out.push(`None defined in ${cfg.file}.`);
		for (const c of apis) {
			if (c.type !== "api") continue;
			out.push(`- ${c.name}${c.description ? `: ${escapeControls(c.description)}` : ""}`);
			for (const [o, op] of Object.entries(c.operations)) out.push(`  - ${c.name}/${o} (${op.read ? "read" : "write, asks first"}): ${escapeControls(op.description ?? `${op.method} ${op.path}`)}`);
		}
		for (const [n, why] of cfg.invalid) out.push(`- ${escapeControls(n)} (invalid, not usable: ${escapeControls(why)})`);
		const mcps = [...cfg.connections.values()].filter((c) => c.type === "mcp").map((c) => c.name);
		if (mcps.length) out.push(`MCP connections are granted under bots.mcp, not here: ${mcps.join(", ")}.`);
	}
	return out.join("\n");
}
