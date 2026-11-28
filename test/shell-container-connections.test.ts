// A container shell's connections: the guest's listener on 127.0.0.1:3129 carried through the mux (stream `/c`) to the host's
// ConnectionProxy, the capability and git's configuration given in files in the container's tmpfs, taint and output masking as for the
// Mac's shell. The fake CLI runs the real guest agent on the host (test/shell-fake.ts), and a local git server stands in for GitHub.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Broker } from "../src/broker.ts";
import { serveGuest } from "../src/browser-mux.ts";
import { ConnectionProxy } from "../src/connection-proxy.ts";
import { connectionsOf } from "../src/connections.ts";
import { memoryStore } from "../src/keychain.ts";
import { gitConfig, gitIdentity } from "../src/shell-container.ts";
import { until, scanForSecrets } from "./helpers.ts";
import { calls } from "./shell-fake.ts";
import { CONNECT, echoServer, outside, rig, script, spec } from "./shell-rig.ts";

/** A git smart-HTTP server over a bare repository that wants Basic auth with `token`, through git-http-backend (as test/shell.test.ts). */
async function gitServer(root: string, token: string) {
	const gitExec = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
	const want = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
	const server = http.createServer((req, res) => {
		if (req.headers.authorization !== want) {
			res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
			return;
		}
		const url = new URL(req.url ?? "/", "http://x");
		const cgi = spawn(path.join(gitExec, "git-http-backend"), [], {
			env: { GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x-access-token", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method ?? "GET", CONTENT_TYPE: req.headers["content-type"] ?? "", PATH: process.env.PATH ?? "" },
		});
		req.pipe(cgi.stdin);
		const chunks: Buffer[] = [];
		cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
		cgi.on("close", () => {
			const out = Buffer.concat(chunks);
			const end = out.indexOf("\r\n\r\n");
			const head = out.subarray(0, end).toString().split("\r\n");
			const headers: Record<string, string> = {};
			let status = 200;
			for (const h of head) {
				const [k, ...v] = h.split(": ");
				if (k.toLowerCase() === "status") status = Number(v.join(": ").split(" ")[0]);
				else headers[k] = v.join(": ");
			}
			res.writeHead(status, headers).end(out.subarray(end + 4));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { server, port: (server.address() as { port: number }).port };
}
const connDef = (origin: string, shell: unknown = true) => ({
	type: "api",
	base_url: `${origin}/kb.git`,
	auth: { kind: "basic", username: "x-access-token" },
	operations: { ping: { method: "GET", path: "/ping", read: true } },
	shell,
});

test("a container shell's connection: a git push through /c with the clone's remote as written and no credential in it; the capability is only in files of the guest's tmpfs", async (t) => {
	const root = outside(t);
	const token = "github_pat_fake_0123456789abcdef";
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
	git(root, "init", "-q", "--bare", "-b", "main", path.join(root, "kb.git"));
	const { server, port: gitPort } = await gitServer(root, token);
	t.after(() => server.close());
	const origin = `http://127.0.0.1:${gitPort}`;
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: connDef(origin) }), store: memoryStore({ "kb.secret": token }), audit: () => {} });
	const proxy = new ConnectionProxy(broker);
	t.after(() => proxy.close());
	const link = { broker, proxy, run: "r1" } as { broker: Broker; proxy: ConnectionProxy; run: string; served?: boolean };
	const { house, dir, boxes, conn, gtmp, sockets } = await rig(t);
	const clone = path.join(root, "clone");
	git(root, "init", "-q", "-b", "main", clone);
	fs.writeFileSync(path.join(clone, "a.md"), "one\n");
	git(clone, "add", "a.md");
	git(clone, "commit", "-qm", "one");
	git(clone, "remote", "add", "origin", `${origin}/kb.git`);
	const sp = spec({ write: [clone], connections: ["kb"] });
	const run = (cmd: string, s = sp) => boxes.run(house, "kb", s, cmd, 60_000, undefined, link);
	// Without the connection the guest has no credential for the server: it asks for one and is refused.
	const direct = await boxes.run(house, "kb", spec({ write: [clone] }), `GIT_TERMINAL_PROMPT=0 git -C ${JSON.stringify(clone)} ls-remote origin 2>&1`, 60_000, undefined, link);
	assert.notEqual(direct.exit_code, 0, direct.stdout);
	assert.equal(link.served, undefined);
	const push = await run(`GIT_TERMINAL_PROMPT=0 git -C ${JSON.stringify(clone)} push -q origin main 2>&1`);
	assert.equal(push.exit_code, 0, `${push.stdout}\n${push.stderr}`);
	assert.equal(git(root, "--git-dir", path.join(root, "kb.git"), "log", "--format=%s", "main").trim(), "one");
	assert.equal(link.served, true, "a connection answered the command: the run is tainted");
	const config = fs.readFileSync(path.join(clone, ".git", "config"), "utf8");
	assert.doesNotMatch(config, /credential|insteadOf|bots/i, "the clone holds no credential and no redirect");
	assert.ok(config.includes(`url = ${origin}/kb.git`), "its remote is as written");
	// What the command sees: paths in the environment, the capability only in files, git asking for it through the helper.
	const look = await run(
		`T=$(cat "$CONNECTIONS_TOKEN_FILE"); echo "in env: $(env | grep -F -c "$T")"; (stat -c %a "$CONNECTIONS_TOKEN_FILE" "$CONNECTIONS_CURLRC" "$CONNECTIONS_NETRC" "$(dirname "$CONNECTIONS_TOKEN_FILE")" 2>/dev/null || stat -f %Lp "$CONNECTIONS_TOKEN_FILE" "$CONNECTIONS_CURLRC" "$CONNECTIONS_NETRC" "$(dirname "$CONNECTIONS_TOKEN_FILE")"); echo "url: $CONNECTIONS_URL"; printf 'protocol=http\nhost=127.0.0.1:${conn}\n\n' | git credential fill`,
	);
	assert.equal(look.exit_code, 0, look.stderr);
	assert.match(look.stdout, /^in env: 0\n600\n600\n600\n700\n/);
	assert.ok(look.stdout.includes(`url: http://127.0.0.1:${conn}\n`));
	assert.match(look.stdout, /username=bots\npassword=\[secret connections\]/, "git is given the capability, and the output masks it");
	assert.ok(!look.stdout.includes(token) && !look.stderr.includes(token));
	for (const how of [`-K "$CONNECTIONS_CURLRC"`, `--netrc-file "$CONNECTIONS_NETRC"`]) {
		const curl = await run(`curl -sS ${how} -o /dev/null -w '%{http_code}' "$CONNECTIONS_URL/kb/info/refs?service=git-upload-pack"`);
		assert.equal(curl.stdout, "200", `${how}: ${curl.stderr}`);
	}
	const other = await run(`curl -sS -K "$CONNECTIONS_CURLRC" -o /dev/null -w '%{http_code}' "$CONNECTIONS_URL/kb/refs/heads"`);
	assert.equal(other.stdout, "403", "only git's smart-HTTP paths are open under shell: true");
	// A command given no connection finds nothing behind the listener: the leg is refused, whatever it sends.
	const none = await boxes.run(house, "kb", spec({ write: [clone] }), `curl -sS -m 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:${conn}/kb/info/refs`, 30_000, undefined, link);
	assert.notEqual(none.exit_code, 0);
	assert.ok(!none.stdout.includes("200") && !none.stdout.includes("401"), none.stdout);
	// The capability is in no argv or environment while the command runs, nor in a file of the host but the guest's tmpfs, and is dead once it ends.
	// A process of node's, not /bin/sleep: ps hides the environment of the system's own (SIP) binaries.
	const running = run(`${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 4000)"`);
	let cap = "";
	await until(() => {
		try {
			cap = fs.readFileSync(path.join(gtmp, ".bots", "connections-token"), "utf8");
		} catch {}
		return cap.length === 64;
	}, 10_000, "the capability file");
	const ps = () => execFileSync("/bin/ps", process.platform === "darwin" ? ["-wwE", "-ax", "-o", "command="] : ["ewwax", "-o", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	// The file is written before the command starts: wait for the command's own process, whose environment ps does show.
	await until(() => /CONNECTIONS_CURLRC=/.test(ps()), 10_000, "the command's process");
	const everything = ps();
	assert.ok(!everything.includes(cap), "the capability is in no argv or environment of any process");
	assert.ok(!everything.includes(token));
	assert.deepEqual(scanForSecrets([house.root, path.join(dir, "argv.log"), sockets], [token, cap]), [], "not in the house, in argv, or in a socket folder");
	assert.equal((await running).exit_code, 0);
	const host = await proxy.start();
	const after = await new Promise<number>((resolve) => http.get(`http://${host}/kb/info/refs`, { headers: { authorization: `Basic ${Buffer.from(`bots:${cap}`).toString("base64")}` } }, (r) => (r.resume(), resolve(r.statusCode!))));
	assert.equal(after, 401, "revoked when its command ended");
	assert.ok(!calls(dir).some((a) => a.some((x) => x.includes(cap) || x.includes(token))), "no argv of the CLI holds either");
	assert.deepEqual(scanForSecrets([house.root, path.join(dir, "argv.log")], [token, cap]), []);
	// The output masks the capability, even where the command prints it whole.
	const printed = await run(`cat "$CONNECTIONS_TOKEN_FILE"; echo; cat "$CONNECTIONS_NETRC"`);
	assert.ok(!/[0-9a-f]{64}/.test(printed.stdout), printed.stdout);
	assert.match(printed.stdout, /\[secret connections\]/);
});

test("a connection with no credential is said in the output and the command still runs", async (t) => {
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: connDef("http://127.0.0.1:1") }), store: memoryStore({}), audit: () => {} });
	const proxy = new ConnectionProxy(broker);
	t.after(() => proxy.close());
	const { house, boxes } = await rig(t);
	const r = await boxes.run(house, "kb", spec({ connections: ["kb"] }), "echo ran; echo \"url=${CONNECTIONS_URL:-none}\"", 30_000, undefined, { broker, proxy, run: "r1" });
	assert.equal(r.exit_code, 0);
	assert.match(r.stdout, /^ran\nurl=none$/, "no usable connection: no capability and no URL");
	assert.match(r.stderr, /\[sandbox\] The connection kb is not usable: /);
	const unset = await boxes.run(house, "kb", spec({ connections: ["kb"] }), "true", 30_000);
	assert.match(unset.stderr, /\[sandbox\] The connection kb is not usable: connections are not set up\./);
});

test("a command given connections reaches only the persona's listed hosts from its start, with no taint and no browsing; one without connections still reaches any public site", async (t) => {
	const echo = await echoServer(t);
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: connDef("http://127.0.0.1:1") }), store: memoryStore({ "kb.secret": "tok_0123456789abcdef" }), audit: () => {} });
	const proxy = new ConnectionProxy(broker);
	t.after(() => proxy.close());
	const { house, dir, boxes, port } = await rig(t, { egress: { port: echo, allow: ["127.0.0.1"], resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) } });
	const connect = script(dir, "connect.cjs", CONNECT);
	const cmd = `${connect} ${port} pub.test:${echo} 10; ${connect} ${port} other.test:${echo} 10`;
	const withConn = await boxes.run(house, "kb", spec({ connections: ["kb"], hosts: ["pub.test"] }), cmd, 30_000, undefined, { broker, proxy, run: "r1" });
	assert.deepEqual(withConn.stdout.split("\n").filter((l) => l.startsWith("HTTP/1.1")), ["HTTP/1.1 200 Connection Established", "HTTP/1.1 403 Forbidden"], withConn.stderr);
	assert.match(withConn.stderr, /refused: other\.test:\d+ \(not one of the hosts listed for this persona/);
	const noHosts = await boxes.run(house, "kb", spec({ connections: ["kb"] }), `${connect} ${port} pub.test:${echo} 10`, 30_000, undefined, { broker, proxy, run: "r1" });
	assert.equal(noHosts.stdout, "HTTP/1.1 403 Forbidden", "none listed: no network");
	// The connection is not usable (no credential), so nothing is mounted: the whole public internet, as without connections.
	const bare = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: connDef("http://127.0.0.1:1") }), store: memoryStore({}), audit: () => {} });
	const free = await boxes.run(house, "kb", spec({ connections: ["kb"] }), cmd, 30_000, undefined, { broker: bare, proxy, run: "r2" });
	assert.equal(free.stdout.split("\n").filter((l) => l.startsWith("HTTP/1.1 200")).length, 2, free.stdout);
	const plain = await boxes.run(house, "kb", spec(), cmd, 30_000);
	assert.equal(plain.stdout.split("\n").filter((l) => l.startsWith("HTTP/1.1 200")).length, 2, plain.stdout);
});

test("the guest's listener carries a request and its half-close: the answer still comes back", async (t) => {
	const broker = new Broker({ ownerId: "alex", ownerName: "Alex", config: connectionsOf({ kb: connDef("http://127.0.0.1:1") }), store: memoryStore({ "kb.secret": "x".repeat(20) }), audit: () => {} });
	const proxy = new ConnectionProxy(broker);
	t.after(() => proxy.close());
	const { house, dir, boxes, conn } = await rig(t);
	fs.writeFileSync(
		path.join(dir, "half.cjs"),
		`const s = require("node:net").connect(${conn}, "127.0.0.1"); let got = ""; s.on("data", (d) => (got += d)); s.on("close", () => { console.log(got.split("\\r\\n")[0]); process.exit(0); }); s.end("GET /kb/info/refs HTTP/1.0\\r\\n\\r\\n");`,
	);
	const r = await boxes.run(house, "kb", spec({ connections: ["kb"] }), `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(dir, "half.cjs"))}`, 30_000, undefined, { broker, proxy, run: "r1" });
	assert.equal(r.stdout, "HTTP/1.1 401 Unauthorized", `no capability, so a challenge; it came back after the guest ended its side: ${r.stderr}`);
});

test("gitConfig: Alex's identity, ssh to GitHub as https, and for connections the helper and the rewrites; real git reads it", async (t) => {
	const home = outside(t);
	fs.mkdirSync(path.join(home, ".config", "git"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "git", "config"), '[user]\n\tname = Old Name\n\temail = old@example.com\n');
	fs.writeFileSync(path.join(home, ".gitconfig"), '# mine\n[core]\n\tname = not-a-user-name\n[user]\n\tname = "Alex K"\n\temail = alex@example.com\n[alias]\n\temail = nope\n');
	assert.deepEqual(gitIdentity(home), { name: "Alex K", email: "alex@example.com" }, "the home file wins over the XDG one, and only [user] counts");
	fs.writeFileSync(path.join(home, ".gitconfig"), '[user]\n\tname = Evil" \\\\ Name\n\temail = a@b\n');
	assert.deepEqual(gitIdentity(home), { name: "Old Name", email: "a@b" }, "a value with a quote or a backslash is not taken");
	assert.deepEqual(gitIdentity(path.join(home, "none")), {});
	const url = "http://127.0.0.1:3129";
	const file = path.join(home, "gitconfig");
	fs.writeFileSync(file, gitConfig({ name: "Alex K", email: "alex@example.com" }, { url, rewrites: [["kb", "https://example.test/kb.git"]] }));
	const get = (key: string) => execFileSync("git", ["config", "--file", file, "--get-all", key], { encoding: "utf8" }).trimEnd();
	assert.equal(get("user.name"), "Alex K");
	assert.equal(get("user.email"), "alex@example.com");
	assert.equal(get("url.https://github.com/.insteadOf"), "git@github.com:");
	assert.equal(get("credential.helper"), "", "an empty helper first: no other one");
	assert.equal(get(`credential.${url}.helper`), '!f() { test "$1" = get && echo username=bots && echo password=$(cat "$CONNECTIONS_TOKEN_FILE"); }; f');
	assert.equal(get(`url.${url}/kb.insteadOf`), "https://example.test/kb.git");
	// With no connection: no helper, no rewrite of a base URL, and no identity when Alex has none.
	const plain = gitConfig({});
	assert.equal(plain, '[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n');
});

test("the mux's extra paths: /c opens a leg of its own kind after /cdp; with no `paths`, or before /cdp, it is a violation", async (t) => {
	async function attempt(paths: Record<string, "K"> | undefined, order: string[]) {
		const opened: string[] = [];
		const violations: string[] = [];
		const echo = net.createServer((c) => (c.on("error", () => {}), c.pipe(c)));
		await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
		const server = net.createServer((sock) => serveGuest(sock, { open: (kind) => (opened.push(kind), net.connect((echo.address() as net.AddressInfo).port, "127.0.0.1")), maxStreams: 4, ...(paths ? { paths } : {}), onViolation: (why) => violations.push(why) }));
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const client = http2.connect("http://guest", { createConnection: () => net.connect((server.address() as net.AddressInfo).port, "127.0.0.1") });
		client.on("error", () => {});
		for (const p of order) {
			const req = client.request({ ":method": "POST", ":path": p }, { endStream: false });
			req.on("error", () => {});
			await new Promise((r) => setTimeout(r, 50));
		}
		await until(() => opened.length + violations.length > 0 && (violations.length > 0 || opened.length === order.length), 5000, "legs or a violation").catch(() => {});
		client.destroy();
		server.close();
		echo.close();
		return { opened, violations };
	}
	assert.deepEqual(await attempt({ "/c": "K" }, ["/cdp", "/p", "/c", "/c"]), { opened: ["C", "P", "K", "K"], violations: [] });
	assert.equal((await attempt(undefined, ["/cdp", "/c"])).violations.length, 1, "unknown to the browser");
	assert.equal((await attempt({ "/c": "K" }, ["/c"])).violations.length, 1, "the control stream comes first");
	assert.equal((await attempt({ "/c": "K" }, ["/cdp", "/cdp"])).violations.length, 1, "and only once");
	assert.equal((await attempt({ "/c": "K", "/cdp": "K" } as never, ["/cdp"])).opened[0], "C", "a path cannot be given another kind than its own for /cdp and /p");
});
