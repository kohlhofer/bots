// The MCP server an agent talks to: four tools over Streamable HTTP, stateless (a fresh server per request, as the SDK's stateless mode has it),
// answered as JSON. An agent lists the bots, passes a request on to one, and reads the answers in the request's thread, waiting for them a while
// when asked to. Everything it asks is the agent's, never the owner's (the core frames it so), and nothing here answers a card or changes a setting.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentDesk, Ask, Read } from "./desk.ts";

/** The longest read_replies waits, in seconds: under the minute most clients give a tool call. */
export const MAX_WAIT_S = 50;
const DEFAULT_WAIT_S = 25;
const BOT = /^[a-z][a-z0-9-]{0,31}$/;
const THREAD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** `paused`: its owner paused it (alone or with the whole house); a request to it waits until the owner resumes it. */
export type Bot = { id: string; name: string; broken: boolean; admin: boolean; paused?: boolean };
export type ToolEnv = {
	desk: AgentDesk;
	client: { id: string; name: string };
	owner: { id: string; name: string };
	bots(): Bot[];
	/** Notes a request the agent made, for the Agents tab. */
	used(asked: boolean): void;
};

export const TOOLS = [
	{
		name: "list_bots",
		description: "The bots (AI personas) of this bots house that you can ask: each one's id and name, and whether it is working on something now.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true },
	},
	{
		name: "ask_bot",
		description:
			"Pass a request on to one bot. It runs as soon as it can and answers in the request's thread; read that with read_replies. Give `thread` (from an earlier ask_bot to the same bot) to follow up in the same conversation. The bot is told the request is yours, an agent's, not its owner's: it will not act on your word alone where its owner has to approve, and such steps wait as cards its owner answers in bots.",
		inputSchema: {
			type: "object",
			properties: {
				bot: { type: "string", description: "The bot's id, from list_bots." },
				request: { type: "string", description: "What you want, in plain words, with whatever the bot needs to know. Up to 16,000 characters." },
				thread: { type: "string", description: "Optional: the thread of an earlier request to the same bot, to follow up." },
			},
			required: ["bot", "request"],
			additionalProperties: false,
		},
	},
	{
		name: "read_replies",
		description:
			"The status of a request and the bot's answers in its thread, oldest first. Waits up to `wait_seconds` (default 25, at most 50) for an answer while the bot is still working; call it again if the status is still queued, working or handed_off. A status of paused means its owner paused the bot: the request waits until the owner resumes it. Give `after` (the id of the last reply you read) to get only newer ones.",
		inputSchema: {
			type: "object",
			properties: {
				thread: { type: "string", description: "The thread ask_bot returned." },
				after: { type: "string", description: "Optional: only replies after this reply id." },
				wait_seconds: { type: "number", minimum: 0, maximum: MAX_WAIT_S },
			},
			required: ["thread"],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "recent_requests",
		description: "Your most recent requests (up to 20), newest first: thread, bot, status and when.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true },
	},
] as const;

/** What each status means, said to the agent beside it. */
const MEANS: Record<string, string> = {
	queued: "The bot has not started on it yet.",
	working: "The bot is working on it.",
	waiting_for_owner: "A step needs its owner's approval on a card in bots; the bot goes on once it is answered.",
	handed_off: "The bot asked another bot and will answer once that one does.",
	answered: "The bot answered; it may still write more.",
	finished_silent: "The bot finished without writing back.",
	failed: "The bot's run failed. Ask again, or ask its owner to look in bots.",
	expired: "Nothing came back for hours; this request is no longer tracked.",
	paused: "Its owner has paused this bot, or bots held it after repeated failures. The request waits and the bot starts on it when its owner resumes it; nothing is lost.",
};
const PAUSED_NOTE = "paused by its owner, or held after repeated failures: requests wait until its owner resumes it";

/** A request that has not started, to a bot its owner paused, says so: `paused` in place of `queued`. */
const shown = (status: string, bot: string, env: ToolEnv) => (status === "queued" && env.bots().some((b) => b.id === bot && b.paused) ? "paused" : status);

const text = (v: unknown, isError = false) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }], ...(isError ? { isError: true } : {}) });
const readJson = (r: Read, env: ToolEnv) => {
	const status = shown(r.status, r.bot, env);
	return { ...r, status, meaning: MEANS[status] ?? "" };
};
const askJson = (a: Ask, env: ToolEnv) => ({ thread: a.thread, bot: a.persona, status: shown(a.state, a.persona, env), at: new Date(a.at).toISOString(), replies: a.replies.length });

/** One tool call. Exported for tests, which drive it without HTTP. */
export async function callTool(env: ToolEnv, name: string, args: Record<string, unknown>): Promise<ReturnType<typeof text>> {
	if (name === "list_bots") {
		env.used(false);
		return text({ bots: env.bots().map((b) => ({ id: b.id, name: b.name, ...(b.broken ? { note: "its persona.md has an error: requests wait until its owner fixes it" } : b.paused ? { note: PAUSED_NOTE } : {}), working: env.desk.isRunning(b.id) })) });
	}
	if (name === "ask_bot") {
		const bot = typeof args.bot === "string" ? args.bot.trim() : "";
		const request = typeof args.request === "string" ? args.request : "";
		const thread = typeof args.thread === "string" && args.thread.trim() ? args.thread.trim() : undefined;
		if (!BOT.test(bot) || !env.bots().some((b) => b.id === bot)) return text(`There is no bot ${JSON.stringify(bot)}. list_bots names them.`, true);
		if (bot === env.owner.id) return text("That is the owner, not a bot.", true);
		if (!request.trim()) return text("The request is empty.", true);
		if (thread !== undefined && !THREAD.test(thread)) return text("That is not a thread id.", true);
		const r = env.desk.ask(env.client, bot, request, thread);
		if (!r.ok) return text(r.error, true);
		env.used(true);
		const status = shown(r.ask.state, bot, env);
		return text({ thread: r.ask.thread, request_id: r.ask.id, bot, status, ...(status === "paused" ? { meaning: MEANS.paused } : {}), next: "Call read_replies with this thread to get the answer." });
	}
	if (name === "read_replies") {
		const thread = typeof args.thread === "string" ? args.thread.trim() : "";
		if (!THREAD.test(thread)) return text("That is not a thread id.", true);
		const after = typeof args.after === "string" && THREAD.test(args.after) ? args.after : undefined;
		const wait = Math.max(0, Math.min(MAX_WAIT_S, Number.isFinite(args.wait_seconds) ? Number(args.wait_seconds) : DEFAULT_WAIT_S)) * 1000;
		env.used(false);
		const end = Date.now() + wait;
		let r = env.desk.read(env.client.id, thread, after);
		if (!r) return text("That thread is not one of your requests.", true);
		// A paused bot will not start while the agent waits: it hears so at once.
		while (!r.replies.length && ["queued", "working", "handed_off"].includes(shown(r.status, r.bot, env)) && Date.now() < end) {
			await env.desk.changed(end - Date.now());
			r = env.desk.read(env.client.id, thread, after)!;
		}
		return text(readJson(r, env));
	}
	if (name === "recent_requests") {
		env.used(false);
		return text({ requests: env.desk.recent(env.client.id).map((a) => askJson(a, env)) });
	}
	return text(`There is no tool ${name}.`, true);
}

export function instructions(owner: { name: string }): string {
	return `This is bots, a house of AI personas ("bots") that work for ${owner.name}, each with its own job, memory and tools. You can ask a bot for something and read its answer: list_bots, then ask_bot, then read_replies with the thread it gave you (it waits a while for the answer). A bot takes your request as yours, not ${owner.name}'s: where its owner must approve a step, that step waits as a card ${owner.name} answers in bots, and the status says so. Bots run one request at a time each, and a request can take minutes.`;
}

/** Answers one HTTP request of the agent's MCP client, already authenticated. */
export async function serve(req: IncomingMessage, res: ServerResponse, body: unknown, env: ToolEnv, version: string): Promise<void> {
	const server = new Server({ name: "bots", version }, { capabilities: { tools: {} }, instructions: instructions(env.owner) });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map((t) => ({ ...t })) as never }));
	server.setRequestHandler(CallToolRequestSchema, async (r) => callTool(env, r.params.name, (r.params.arguments ?? {}) as Record<string, unknown>));
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
	res.on("close", () => {
		void transport.close();
		void server.close();
	});
	await server.connect(transport);
	await transport.handleRequest(req, res, body);
}
