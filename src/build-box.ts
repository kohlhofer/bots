// A build's coding agent and its checks in a throwaway container (docs/builds.md, In a container) instead of this Mac's sandbox.
// What the container gets is a standalone clone made by this Mac, never the clone bots pushes from: the agent's commits come back
// as a git bundle, a file this Mac fetches from, so no git of this Mac ever runs in a folder the agent wrote (a planted config,
// hook or fsmonitor in it is never read). Its node_modules are Linux ones, installed once per lock file by a container that reaches
// only the npm registry, and kept for the next build.
//
// The model: the container has no network but its proxies. The agent's traffic goes to its connection leg (127.0.0.1:3129 in the
// guest), which this Mac carries to `startModelProxy`: a proxy that takes a CONNECT to the model's host and port and nothing else
// (and, for a model served over plain http, requests to that origin only), resolved and dialled here. So a model on this Mac or the
// tailnet, which the container's egress refuses on purpose, is reached, and nothing else is.
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import type { Mount } from "./shell-container.ts";
import type { ShellResult } from "./tools/shell.ts";

/** One step of a build in a container: its folders, working folder, command, environment and network. */
export type BoxStep = {
	mounts: Mount[];
	cwd: string;
	command: string;
	env: Record<string, string>;
	/** The hosts its egress reaches (none: no network but the model proxy, when `upstream` is set). */
	hosts: string[];
	/** Where the guest's connection leg goes: the model proxy's `host:port`. */
	upstream?: string;
	ms: number;
	signal: AbortSignal;
};

/** How a build reaches the container system: whether it is ready now, and one step in a throwaway container. */
export type BuildBox = { ready(): boolean; step(s: BoxStep): Promise<ShellResult> };

/** The guest's connection leg, where the agent's proxy variables point. */
export const GUEST_MODEL_PROXY = "http://127.0.0.1:3129";

export type ModelProxy = { address: string; close(): void; refused(): string[] };

/**
 * A proxy on 127.0.0.1 that reaches only the model: CONNECT to its exact host:port, and for an http model a request whose absolute
 * URL has its exact origin. The name is resolved here, and the connection goes to the address resolved.
 */
export async function startModelProxy(baseUrl: string, lookup: (host: string) => Promise<string[]> = async (h) => (await dns.promises.lookup(h, { all: true })).map((a) => a.address)): Promise<ModelProxy> {
	const url = new URL(baseUrl);
	const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
	const target = `${url.hostname.toLowerCase()}:${port}`;
	const refused: string[] = [];
	const refuse = (what: string) => {
		if (refused.length < 20) refused.push(what.slice(0, 200));
	};
	const address = async () => {
		const ips = net.isIP(url.hostname) ? [url.hostname] : await lookup(url.hostname);
		if (!ips.length) throw new Error("no address");
		return ips[0];
	};
	const sockets = new Set<net.Socket>();
	const server = http.createServer(async (req, res) => {
		// Plain http: only to the model's origin, and only when the model is served over http.
		let u: URL | undefined;
		try {
			u = new URL(req.url ?? "");
		} catch {}
		if (!u || url.protocol !== "http:" || u.protocol !== "http:" || `${u.hostname.toLowerCase()}:${u.port || 80}` !== target) {
			refuse(`${req.method} ${req.url}`);
			res.writeHead(403).end("only the model");
			return;
		}
		try {
			const ip = await address();
			const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: url.host };
			delete headers["proxy-connection"];
			const up = http.request({ host: ip, port, method: req.method, path: `${u.pathname}${u.search}`, headers }, (r) => {
				res.writeHead(r.statusCode ?? 502, r.headers);
				r.pipe(res);
			});
			up.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end());
			req.pipe(up);
		} catch {
			res.writeHead(502).end();
		}
	});
	server.on("connect", async (req, client: net.Socket, head: Buffer) => {
		sockets.add(client);
		client.on("close", () => sockets.delete(client));
		client.on("error", () => {});
		if ((req.url ?? "").toLowerCase() !== target) {
			refuse(`CONNECT ${req.url}`);
			client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		try {
			const ip = await address();
			const up = net.connect(port, ip);
			sockets.add(up);
			up.on("close", () => sockets.delete(up));
			up.on("error", () => client.destroy());
			up.once("connect", () => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length) up.write(head);
				up.pipe(client);
				client.pipe(up);
			});
			client.on("close", () => up.destroy());
		} catch {
			client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		}
	});
	await new Promise<void>((resolve, reject) => (server.once("error", reject), server.listen(0, "127.0.0.1", resolve)));
	const a = server.address() as net.AddressInfo;
	return {
		address: `127.0.0.1:${a.port}`,
		refused: () => [...refused],
		close: () => {
			for (const s of sockets) s.destroy();
			server.close();
		},
	};
}

/** The environment of a step whose traffic goes to the model proxy: every proxy variable points at the guest's connection leg. */
export function modelEnv(): Record<string, string> {
	const p = GUEST_MODEL_PROXY;
	return { HTTPS_PROXY: p, https_proxy: p, HTTP_PROXY: p, http_proxy: p, ALL_PROXY: p, NODE_USE_ENV_PROXY: "1" };
}

/** A string as one word of /bin/sh. */
export const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
