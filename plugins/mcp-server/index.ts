// An MCP server in bots (docs/agents.md): another agent, Claude Code or any MCP client, connects with a token of its own and asks the bots
// for things. The owner lets an agent in on the Agents tab of Settings, which shows its token once; the agent's MCP client sends it as a bearer token to
// /plugins/mcp-server/mcp, a route the plugin authenticates itself (PluginService.open, API 5). A request is relayed to the persona as the
// agent's (ServiceEnv.relay with `agent`): from bots, never the owner's words, so the run is untrusted and anything the owner must approve
// waits as a card. The plugin is added from Settings, Plugins; it has no bots.yaml key.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HouseEnv, Plugin, PluginReply, PluginRequest, ServiceEnv } from "../../src/plugin-api.ts";
import { Clients } from "./clients.ts";
import { AgentDesk } from "./desk.ts";
import { serve } from "./mcp.ts";

/** The endpoint's path under the page's address. */
export const ENDPOINT = "/plugins/mcp-server/mcp";
/** Refused tokens in a minute from one peer before its requests wait out the minute; a known token is never held up by them. */
export const MAX_FAILURES = 30;
/** Peers whose refusals are remembered at once: past this the oldest is forgotten. */
const MAX_PEERS = 1000;

const houses = new Map<string, HouseEnv>();

/** Refused tokens by peer: the times of the last minute's. */
type Failures = Map<string, number[]>;
type Running = { clients: Clients; desk: AgentDesk; env: ServiceEnv; house: HouseEnv; failures: Failures };

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
	res.end(JSON.stringify(body));
}

/** Who a refusal is counted against: the tailnet user behind Tailscale Serve (the peer is this Mac then), else the socket's address. */
function peerOf(req: Pick<IncomingMessage, "headers" | "socket">): string {
	const ip = req.socket.remoteAddress ?? "?";
	const login = req.headers["tailscale-user-login"];
	return (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") && typeof login === "string" && login ? `tailnet:${login}` : ip;
}

/** The agent a request's bearer token is, or a refusal already sent. The token is checked first, so another peer's refusals never shut an agent out. */
export function authenticate(req: Pick<IncomingMessage, "headers" | "socket">, res: ServerResponse, r: { clients: Pick<Clients, "check">; env: Pick<ServiceEnv, "now">; failures: Failures }): { id: string; name: string } | undefined {
	const auth = req.headers.authorization ?? "";
	const client = auth.startsWith("Bearer ") ? r.clients.check(auth.slice(7).trim()) : undefined;
	if (client) return { id: client.id, name: client.name };
	const now = r.env.now();
	const peer = peerOf(req);
	const failed = (r.failures.get(peer) ?? []).filter((t) => now - t < 60_000);
	r.failures.delete(peer);
	if (failed.length >= MAX_FAILURES) {
		r.failures.set(peer, failed);
		reply(res, 429, { error: "too many refused tokens; wait a minute" }, { "retry-after": "60" });
		return undefined;
	}
	r.failures.set(peer, [...failed, now]);
	if (r.failures.size > MAX_PEERS) r.failures.delete(r.failures.keys().next().value!);
	reply(res, 401, { error: "missing or unknown agent token: let the agent in on Settings, Agents in bots and use the token it shows" }, { "www-authenticate": 'Bearer realm="bots"' });
	return undefined;
}

function service(env: ServiceEnv, house: HouseEnv) {
	const r: Running = {
		env,
		house,
		clients: new Clients(house.dataDir, env.now, env.ulid),
		desk: new AgentDesk({
			owner: env.owner.id,
			message: (box, id) => env.message(box, id),
			messages: (box) => env.messages(box),
			subscribe: (fn) => env.subscribe(fn),
			relay: (p, request, o) => env.relay(p, request, o),
			name: (id) => env.name(id),
			now: env.now,
			log: env.log,
			dataDir: house.dataDir,
		}),
		failures: new Map(),
	};
	r.desk.start();
	const revoke = (id: string): boolean => {
		const name = r.clients.all().find((c) => c.id === id)?.name;
		if (!r.clients.revoke(id)) return false;
		env.log(`EVENT mcp-server: agent ${name} revoked`);
		return true;
	};
	return {
		// Letting an agent in hands out a token that outlives the page's: only from the owner's own device, and so is revoking one.
		ownerDevice: ["POST clients", "POST clients/*/revoke"],
		access: { list: () => r.clients.access(), revoke },
		route: (req: PluginRequest): PluginReply => {
			const path = req.path.replace(/^\/+/, "");
			if (req.method === "GET" && path === "clients") return { body: { clients: r.clients.all(), endpoint: ENDPOINT, port: env.port, can: req.local } };
			if (req.method === "POST" && path === "clients") {
				const out = r.clients.add((req.body as { name?: unknown } | undefined)?.name, req.device ?? null);
				if (!out.ok) return { status: 400, body: { error: out.error } };
				env.log(`EVENT mcp-server: agent ${out.client.name} let in`);
				return { status: 201, body: { client: out.client, token: out.token, endpoint: ENDPOINT, port: env.port } };
			}
			const m = /^clients\/([A-Za-z0-9]{1,64})\/revoke$/.exec(path);
			if (req.method === "POST" && m) {
				if (!revoke(m[1])) return { status: 404, body: { error: "no such agent" } };
				return { body: { ok: true } };
			}
			return { status: 404, body: { error: "no such route" } };
		},
		open: async (req: IncomingMessage, res: ServerResponse, ctx: { path: string; body?: unknown }) => {
			if (ctx.path !== "mcp") return reply(res, 404, { error: "not found" });
			const client = authenticate(req, res, r);
			if (!client) return;
			// Stateless: no stream to open and no session to end.
			if (req.method !== "POST") return reply(res, 405, { error: "POST only" }, { allow: "POST" });
			await serve(
				req,
				res,
				ctx.body,
				{
					desk: r.desk,
					client,
					owner: env.owner,
					bots: () => r.house.personas().map((p) => ({ id: p.id, name: p.name, broken: p.broken, admin: p.admin, paused: p.paused === true || p.muted === true })),
					used: (asked) => r.clients.used(client.id, asked),
				},
				"1",
			);
		},
		close: () => r.desk.stop(),
	};
}

export const plugin: Plugin = {
	name: "mcp-server",
	description: "Let other agents, such as Claude Code, ask your bots for things over MCP, each with a token of its own.",
	api: 19,
	house(e: HouseEnv) {
		houses.set(e.work, e);
		return {};
	},
	start(env: ServiceEnv) {
		const house = houses.get(env.work);
		if (!house) throw new Error("the house has not opened");
		return service(env, house);
	},
	ui: "ui",
	pages: [{ id: "agents", label: "Agents", module: "agents.js", styles: ["agents.css"], place: "settings" }],
};

export default plugin;
