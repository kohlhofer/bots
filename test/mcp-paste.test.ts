// Paste to add an MCP server: what src/mcp-paste.ts reads from an address, a `claude mcp add` line and the JSON blocks people paste, what
// it refuses and with which sentence, and the probe of src/mcp-discover.ts that tries the handshake before anything is written.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseConnection } from "../src/connections.ts";
import { probe } from "../src/mcp-discover.ts";
import { credentialOf, headerWith, nameFrom, nameFromUrl, parsePaste, pasteDefinition, placeholderIn, shellWords, type Pasted } from "../src/mcp-paste.ts";

const KEY = "ghp_R3alLookingKey0123456789abcdef";
const ok = (p: Pasted) => {
	assert.ok(p.ok, p.ok ? "" : p.error);
	return p as Extract<Pasted, { ok: true }>;
};
const refused = (p: Pasted, re: RegExp) => {
	assert.equal(p.ok, false, "it should be refused");
	assert.match((p as { error: string }).error, re);
};

test("a bare address is a server with no header, named from its host", () => {
	const p = ok(parsePaste("  https://mcp.linear.app/mcp \n"));
	assert.deepEqual(p.server, { name: "linear", url: "https://mcp.linear.app/mcp" });
	assert.equal(p.placeholder, undefined);
	assert.equal(ok(parsePaste("https://api.githubcopilot.com/mcp/")).server.name, "githubcopilot");
	assert.equal(ok(parsePaste("http://localhost:8080/mcp")).server.name, "local");
	assert.equal(ok(parsePaste("https://example.com/mcp?user_id=42")).server.url, "https://example.com/mcp?user_id=42", "a per-user query is kept");
});

test("claude mcp add with --transport http, a name, an address and a header", () => {
	const p = ok(parsePaste(`claude mcp add --transport http github https://api.githubcopilot.com/mcp/ --header "Authorization: Bearer ${KEY}"`));
	assert.deepEqual(p.server, { name: "github", url: "https://api.githubcopilot.com/mcp/", header: { name: "Authorization", value: `Bearer ${KEY}` } });
	// Options anywhere, short forms, = forms, a scope, single quotes, a prompt sign and line continuations.
	const q = ok(parsePaste(`$ claude mcp add -s user \\\n  my_Server -t=http 'https://x.example.com/mcp' \\\n  -H 'X-Api-Key: ${KEY}'`));
	assert.deepEqual(q.server, { name: "my_server", url: "https://x.example.com/mcp", header: { name: "X-Api-Key", value: KEY } });
	// No --transport, but an address: read as HTTP.
	assert.equal(ok(parsePaste("claude mcp add notion https://mcp.notion.com/mcp")).server.url, "https://mcp.notion.com/mcp");
	// npx's claude and add-json.
	const j = ok(parsePaste(`npx @anthropic-ai/claude-code mcp add-json sentry '{"type":"http","url":"https://mcp.sentry.dev/mcp","headers":{"Authorization":"Bearer ${KEY}"}}'`));
	assert.deepEqual(j.server, { name: "sentry", url: "https://mcp.sentry.dev/mcp", header: { name: "Authorization", value: `Bearer ${KEY}` } });
});

test("the JSON shapes: mcpServers, servers, one entry alone, one server with no name, a fragment, comments and trailing commas", () => {
	const want = { name: "exa", url: "https://mcp.exa.ai/mcp", header: { name: "x-api-key", value: KEY } };
	assert.deepEqual(ok(parsePaste(JSON.stringify({ mcpServers: { exa: { type: "http", url: want.url, headers: { "x-api-key": KEY } } } }))).server, want);
	assert.deepEqual(ok(parsePaste(JSON.stringify({ servers: { exa: { type: "http", url: want.url, headers: { "x-api-key": KEY } } } }))).server, want, "VS Code's servers");
	assert.deepEqual(ok(parsePaste(JSON.stringify({ exa: { serverUrl: want.url, headers: { "x-api-key": KEY } } }))).server, want, "Windsurf's serverUrl, no wrapper");
	assert.deepEqual(ok(parsePaste(JSON.stringify({ exa: { httpUrl: want.url, headers: { "x-api-key": KEY } } }))).server, want, "Gemini's httpUrl");
	assert.deepEqual(ok(parsePaste(`"exa": {"url": "${want.url}", "headers": {"x-api-key": "${KEY}"}},`)).server, want, "a fragment copied from a bigger file");
	const loose = `{
		// my servers
		"mcpServers": {
			/* the search one */
			"Exa Search": { "url": "${want.url}", "description": "Web search", }, // https://not-a-comment-inside-a-string
		},
	}`;
	assert.deepEqual(ok(parsePaste(loose)).server, { name: "exa-search", url: want.url, description: "Web search" });
	const unnamed = ok(parsePaste(JSON.stringify({ type: "streamable-http", url: "https://mcp.deepwiki.com/mcp" })));
	assert.deepEqual(unnamed.server, { name: "deepwiki", url: "https://mcp.deepwiki.com/mcp" });
});

test("stdio servers are refused: bots only adds HTTP servers here", () => {
	const says = /stdio server.*bots only adds HTTP servers here/;
	refused(parsePaste(JSON.stringify({ mcpServers: { fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] } } })), says);
	refused(parsePaste(JSON.stringify({ mcpServers: { git: { command: "uvx", args: ["mcp-server-git"] } } })), says);
	refused(parsePaste(JSON.stringify({ mcpServers: { gh: { command: "docker", args: ["run", "-i", "ghcr.io/github/github-mcp-server"] } } })), says);
	refused(parsePaste(JSON.stringify({ x: { type: "stdio", url: "https://x.example.com" } })), says);
	refused(parsePaste("claude mcp add fs -- npx -y @modelcontextprotocol/server-filesystem ~/"), says);
	refused(parsePaste("claude mcp add fs npx -y something"), says);
	refused(parsePaste("claude mcp add --transport stdio fs https://x.example.com"), says);
	refused(parsePaste("npx -y @modelcontextprotocol/server-memory"), says);
	// mcp-remote is a bridge to an HTTP server: the address it wraps is named.
	refused(parsePaste(JSON.stringify({ mcpServers: { linear: { command: "npx", args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"] } } })), /mcp-remote.*https:\/\/mcp\.linear\.app\/sse.*paste that address/);
});

test("SSE, another transport, several servers, several headers and things that are not a setup are refused with a sentence", () => {
	refused(parsePaste(JSON.stringify({ mcpServers: { a: { type: "sse", url: "https://a.example.com/sse" } } })), /SSE server.*streamable HTTP/);
	refused(parsePaste("claude mcp add --transport sse a https://a.example.com/sse"), /SSE server/);
	refused(parsePaste(JSON.stringify({ mcpServers: { a: { url: "https://a.example.com" }, b: { url: "https://b.example.com" } } })), /holds 2 servers \(a, b\)\. Paste one at a time/);
	refused(parsePaste(JSON.stringify({ mcpServers: { a: { url: "https://a.example.com", headers: { Authorization: `Bearer ${KEY}`, "X-Org": "7" } } } })), /one header.*this has 2 \(Authorization, X-Org\)/);
	refused(parsePaste(JSON.stringify({ mcpServers: {} })), /lists no server/);
	refused(parsePaste(JSON.stringify({ mcpServers: { a: { headers: {} } } })), /no server address/);
	refused(parsePaste("{not json"), /does not read as JSON/);
	refused(parsePaste("hello there"), /none of them/);
	refused(parsePaste(""), /Paste the server's address/);
	refused(parsePaste("claude mcp add only-a-name"), /needs a name and the server's address/);
	refused(parsePaste(`claude mcp add a https://a.example.com -H "no colon"`), /not Name: value/);
	refused(parsePaste(`claude mcp add a 'https://a.example.com`), /quote is not closed/);
	refused(parsePaste(JSON.stringify({ a: { url: "https://a.example.com", headers: { Authorization: 5 } } })), /not text/);
});

test("an address bots does not talk to is refused: http off this computer, a user name, a fragment, a placeholder", () => {
	refused(parsePaste("http://mcp.example.com/mcp"), /only https servers \(http only on this computer/);
	refused(parsePaste("http://100.101.102.103:8080/mcp"), /only https servers/);
	refused(parsePaste("ftp://x.example.com"), /none of them/);
	refused(parsePaste("https://me:pw@x.example.com/mcp"), /user name or password/);
	refused(parsePaste("https://x.example.com/mcp#a"), /fragment/);
	refused(parsePaste(JSON.stringify({ a: { url: "https://${HOST}/mcp" } })), /address holds a placeholder \(\$\{HOST\}\)/);
	refused(parsePaste(JSON.stringify({ a: { url: "https://x.example.com/mcp?key=YOUR_API_KEY" } })), /placeholder \(YOUR_API_KEY\)/);
	// http on this computer is fine, as for any connection.
	assert.equal(ok(parsePaste("http://127.0.0.1:3000/mcp")).server.url, "http://127.0.0.1:3000/mcp");
});

test("a header whose value is a placeholder is read and marked, so the page asks for the real key", () => {
	const cases: [string, string][] = [
		["Bearer $GITHUB_TOKEN", "$GITHUB_TOKEN"],
		["Bearer ${input:github_token}", "${input:github_token}"],
		["Bearer YOUR_API_KEY", "YOUR_API_KEY"],
		["Bearer <token>", "<token>"],
		["Bearer <YOUR TOKEN HERE>", "<YOUR TOKEN HERE>"],
		["xxxxxxxxxxxxxxxx", "xxxxxxxxxxxxxxxx"],
		["sk-...", "..."],
		["sk-proj-abc…", "…"],
		["Bearer {{token}}", "{{token}}"],
		["GITHUB_PAT", "GITHUB_PAT"],
		["Bearer token", "token"],
		["REPLACE_ME", "REPLACE_ME"],
		["********", "********"],
	];
	for (const [value, mark] of cases) {
		const p = ok(parsePaste(JSON.stringify({ a: { url: "https://a.example.com/mcp", headers: { Authorization: value } } })));
		assert.equal(p.placeholder, mark, value);
		assert.equal(p.server.header?.value, value, "the server is still read, for the page to show");
	}
	// Real keys are not placeholders.
	for (const v of [KEY, "sk-proj-Abc123DEF456ghi789", "lin_api_0123456789abcdefABCDEF", "e3b0c44298fc1c149afbf4c8996fb924", "AKIAIOSFODNN7EXAMPLE1"]) assert.equal(placeholderIn(v), undefined, v);
});

test("the header becomes the app's sign-in: Bearer is a bearer token, another scheme a prefix, another header its whole value", () => {
	assert.deepEqual(credentialOf({ name: "Authorization", value: `Bearer ${KEY}` }), { auth: { kind: "bearer" }, secret: KEY });
	assert.deepEqual(credentialOf({ name: "authorization", value: `bearer ${KEY}` }), { auth: { kind: "bearer" }, secret: KEY });
	assert.deepEqual(credentialOf({ name: "Authorization", value: `Token ${KEY}` }), { auth: { kind: "header", name: "Authorization", prefix: "Token " }, secret: KEY });
	assert.deepEqual(credentialOf({ name: "Authorization", value: KEY }), { auth: { kind: "header", name: "Authorization" }, secret: KEY });
	assert.deepEqual(credentialOf({ name: "X-Api-Key", value: KEY }), { auth: { kind: "header", name: "X-Api-Key" }, secret: KEY });
	// What is sent is what was pasted; a key typed again goes in its place.
	assert.deepEqual(headerWith({ name: "Authorization", value: `Bearer ${KEY}` }, KEY), { Authorization: `Bearer ${KEY}` });
	assert.deepEqual(headerWith({ name: "Authorization", value: "Token $T" }, "new"), { Authorization: "Token new" });
	assert.deepEqual(headerWith({ name: "X-Api-Key", value: "YOUR_KEY" }, "new"), { "X-Api-Key": "new" });
	// The definition parses as a connection and never holds the key.
	for (const h of [{ name: "Authorization", value: `Bearer ${KEY}` }, { name: "Authorization", value: `Token ${KEY}` }, { name: "X-Api-Key", value: KEY }, undefined]) {
		const def = pasteDefinition({ name: "a", url: "https://a.example.com/mcp", ...(h ? { header: h } : {}) }, "A");
		assert.equal(parseConnection("a", def).type, "mcp");
		assert.ok(!JSON.stringify(def).includes(KEY), "the key is never in the definition");
	}
	assert.deepEqual(pasteDefinition({ name: "a", url: "https://a.example.com/mcp" }), { type: "mcp", url: "https://a.example.com/mcp", auth: { kind: "none" } });
});

test("names and shell words", () => {
	assert.equal(nameFrom("My GitHub Server!"), "my-github-server");
	assert.equal(nameFrom("--x"), "x");
	assert.equal(nameFrom("a".repeat(40)), "a".repeat(32));
	assert.equal(nameFrom("日本"), "");
	assert.equal(nameFromUrl("https://mcp.atlassian.com/v1/sse"), "atlassian");
	assert.equal(nameFromUrl("https://server.smithery.ai/x/mcp"), "smithery");
	assert.equal(ok(parsePaste(JSON.stringify({ "日本": { url: "https://mcp.example.com/mcp" } }))).server.name, "example", "a name with nothing usable takes the host's");
	assert.deepEqual(shellWords(`a "b c" 'd e' f\\ g "h\\"i" ''`), ["a", "b c", "d e", "f g", 'h"i', ""]);
	assert.deepEqual(shellWords("a `\nb ^\nc"), ["a", "b", "c"], "PowerShell and cmd continuations");
});

// ---- the probe: a real handshake against a local server ----

async function mcpServer(opts: { key?: string; status?: number; tools?: number; redirect?: boolean } = {}) {
	const seen: (string | undefined)[] = [];
	const srv = http.createServer(async (req, res) => {
		seen.push(req.headers.authorization);
		if (opts.redirect) {
			res.writeHead(302, { location: "https://elsewhere.example.com/" });
			return res.end();
		}
		if (opts.status) {
			res.writeHead(opts.status);
			return res.end("nope");
		}
		if (opts.key && req.headers.authorization !== `Bearer ${opts.key}`) {
			res.writeHead(401, { "content-type": "application/json" });
			return res.end(`{"error":"bad key ${req.headers.authorization}"}`);
		}
		let body = "";
		for await (const c of req) body += c;
		const s = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
		s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: Array.from({ length: opts.tools ?? 3 }, (_, i) => ({ name: `t${i}`, inputSchema: { type: "object" as const } })) }));
		const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
		const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => void t.close());
		await s.connect(t);
		await t.handleRequest(req, res, body ? JSON.parse(body) : undefined);
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, seen, close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }) };
}

test("probe: a full handshake counts the tools, with the header on every request", async () => {
	const m = await mcpServer({ key: KEY, tools: 7 });
	try {
		assert.deepEqual(await probe(m.url, { Authorization: `Bearer ${KEY}` }), { ok: true, tools: 7 });
		assert.ok(m.seen.length >= 2 && m.seen.every((a) => a === `Bearer ${KEY}`));
	} finally {
		await m.close();
	}
});

test("probe: a refused key is 401 in our own words, never the server's text; other failures each have a sentence", async () => {
	const m = await mcpServer({ key: KEY });
	const forbidden = await mcpServer({ status: 403 });
	const missing = await mcpServer({ status: 404 });
	const moved = await mcpServer({ redirect: true });
	try {
		const bad = await probe(m.url, { Authorization: "Bearer wrong-key-0123456789" });
		assert.deepEqual(bad, { ok: false, status: 401, why: "The server refused the key (HTTP 401). Check it, then type or paste it again." });
		const no = await probe(forbidden.url, {});
		assert.equal(no.ok === false && no.status, 403);
		const nf = await probe(missing.url, {});
		assert.equal(nf.ok, false);
		assert.match((nf as { why: string }).why, /answered 404 to an MCP handshake/);
		const r = await probe(moved.url, { Authorization: `Bearer ${KEY}` });
		assert.match((r as { why: string }).why, /redirect \(302\), which is not followed/);
		const dead = await probe("http://127.0.0.1:1/mcp", {});
		assert.match((dead as { why: string }).why, /could not be reached|not an MCP server/);
	} finally {
		await Promise.all([m.close(), forbidden.close(), missing.close(), moved.close()]);
	}
});
