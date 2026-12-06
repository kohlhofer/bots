// The one way out of the browser's container (src/browser.ts): srt's HTTP proxy, driven with the connections the guest
// opens to the runtime, and its resolved-address guard (deep imports, as src/srt-exec-hook.ts). The rule: any public host,
// port 443 only, through CONNECT. Plain http, an Upgrade, any other port and any name or literal that is, or resolves to,
// an address of this Mac or its network are refused with a fixed 403 and counted. Names are resolved here, every address
// is judged, and the connection goes to that exact address with no second lookup. The guest is never trusted to say what
// was refused: only these counts are shown to the persona.
import dc from "node:diagnostics_channel";
import dns from "node:dns";
import net, { isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { LookupAddress } from "node:dns";
import type { Duplex } from "node:stream";
import { createHttpProxyServer } from "@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js";
import { canonicalizeHost } from "@anthropic-ai/sandbox-runtime/dist/sandbox/parent-proxy.js";
import { createResolvedAddressGuard, ResolvedAddressDeniedError } from "@anthropic-ai/sandbox-runtime/dist/sandbox/resolved-address-guard.js";

/** What srt's guard leaves allowed that a page must not reach: private, tailnet and special-use space. The local-use NAT64 prefix (RFC 8215) is denied whole: the guard does not decode it. Loopback, link-local, multicast, `::` and this Mac's own addresses are the guard's own; so is the IPv4 address a `64:ff9b::/96` or `2002::/16` form carries, which every rule here is applied to as well (address.js embeddedIPv4). */
export const DENIED_RESOLVED = [
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"100.64.0.0/10",
	"fc00::/7",
	"::/96",
	"64:ff9b:1::/48",
	"192.0.0.0/24",
	"198.18.0.0/15",
	"240.0.0.0/4",
];

const PRIVATE = (() => {
	const b = new net.BlockList();
	for (const cidr of [...DENIED_RESOLVED, "127.0.0.0/8", "0.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "::1/128", "fe80::/10", "ff00::/8"]) {
		const [a, n] = cidr.split("/");
		b.addSubnet(a, Number(n), isIP(a) === 6 ? "ipv6" : "ipv4");
	}
	return b;
})();

/**
 * Whether a URL's host, as written, names this computer or its network: loopback, private, tailnet (100.64/10, `*.ts.net`), link-local and
 * special-use addresses, `localhost`, a one-label name and the local-only suffixes. It reads the text only and resolves nothing, so a public
 * name that resolves to such an address passes: it is for a request someone else wrote (an Admin card), not a guard on a connection.
 */
export function privateHost(host: string): boolean {
	let h = host.toLowerCase().replace(/\.$/, "");
	if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
	const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
	if (mapped) {
		const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
		h = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
	} else if (h.startsWith("::ffff:") && isIP(h.slice(7)) === 4) h = h.slice(7);
	const v = isIP(h);
	if (v) return PRIVATE.check(h, v === 6 ? "ipv6" : "ipv4");
	if (!h.includes(".")) return true;
	return /\.(localhost|local|internal|lan|home\.arpa|ts\.net)$/.test(h);
}

/** At most this many bytes through the proxy in one run, both directions. */
export const MAX_BYTES = 256 * 1024 * 1024;
/**
 * How many CONNECTs may be in lookup or dial at once, for one browser. srt notices a client that left only after its dial
 * settles (30 s for a name that never answers), and node cannot cancel a lookup, so a guest that sends a CONNECT and resets
 * its stream a few ms later would otherwise start 300 of them a second. A slot is held until the lookup has answered and the
 * connect has completed or failed (its time is DIAL_MS), whether the client waits or not; a CONNECT past the limit is refused
 * at once. A tunnel that is up holds no slot (the guest's streams bound those), so what one browser has outbound at once is
 * the tunnels (at most its streams) plus at most MAX_DIALS sockets dialing (node tries a name's addresses one after another, measured with eight: one connect in flight).
 */
export const MAX_DIALS = 64;
/** A name that has not been answered by then, its time in the gate's queue included, refuses the CONNECT (a lookup already in the pool keeps its slot and its gate place until it does answer: node cannot cancel it). */
export const LOOKUP_MS = 10_000;
/** A connect that has not completed by then is cut, counted from the moment the address is handed to the socket (a literal address: from its creation), so the wait for a lookup does not eat it. srt's own limit is 30 s from the socket's creation. */
export const DIAL_MS = 10_000;
/**
 * `dns.lookup` runs getaddrinfo on libuv's thread pool, which the whole process shares (every other lookup, async fs, zlib,
 * crypto) and which a lookup holds a thread of until the OS resolver gives up; node cannot cancel one. So the lookups of all
 * egresses go through one gate: at most this many of one egress's are inside `dns.lookup` at once, at most LOOKUPS_TOTAL of all
 * egresses' (the checker's too), and the rest wait in a queue here, served round-robin per egress, never touching the pool.
 * src/pool-size.ts makes the pool 16, so the browsers hold at most half of it. 4 per egress: 120 hosts at 200 ms each take
 * 6 s through it (12 s at 2, past LOOKUP_MS).
 */
export const LOOKUPS_PER_EGRESS = 4;
export const LOOKUPS_TOTAL = 8;
/** Once the guest has ended its side of a connection, a site that sends nothing for this long loses the tunnel: srt keeps a tunnel half open after its client's end, and the mux's end of the leg (a stream it cut after the same silence, or gave up for a new one) cannot tell this end that it is gone, so a site that never closes would hold the leg's socket, its count and the tunnel for ever. What the site does send keeps it. Equals the mux's wait for a stream the guest ended (HALF_MS). */
export const QUIET_MS = 2_000;
/** A client socket srt destroyed with bytes still queued (src/egress.ts `serve`) is let drain: it is destroyed when it has taken nothing for this long, and in any case after the ceiling, so a guest that never reads, or drips a byte at a time, holds nothing for longer. */
export const DRAIN_STALL_MS = 10_000;
export const DRAIN_CEILING_MS = 60_000;
/** How many distinct refused targets are kept. */
const MAX_TARGETS = 50;
/** srt's guard keeps `localhost` and `*.localhost` reachable at loopback for a name it is told to allow; every address is judged under this name instead, so no name earns that. */
const NAMELESS = "name.invalid";

/** `lookup` is no refusal: the name did not resolve at all. It is kept so a failed navigation can say so. */
export type Refusal = { target: string; count: number; why: "address" | "port" | "http" | "lookup" | "busy" };

export type EgressOptions = {
	/** The resolver (dns.lookup's shape); tests inject answers. */
	resolve?: (host: string, options: { all: true }, cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
	/** This Mac's own addresses and subnets; default every interface's CIDR, read at each check. */
	localAddresses?: () => string[];
	/** The interfaces the default of `localAddresses` reads (os.networkInterfaces' shape); tests inject them. */
	interfaces?: () => Record<string, NetworkInterfaceInfo[] | undefined>;
	/** Addresses (IP literals) a test lets through the guard. Never set in the runtime. */
	allow?: string[];
	/** The one port a CONNECT may name. Default 443; a test points it at a server it runs. */
	port?: number;
	/** The cap through the proxy. Default MAX_BYTES. */
	maxBytes?: number;
	/** Bytes the rest of this egress's run carried (its other commands, ended or still running), counted against the same cap. Default none. */
	others?: () => number;
	/** The times above, for tests. */
	lookupMs?: number;
	dialMs?: number;
	maxDials?: number;
	quietMs?: number;
	/** How long srt's destroy of a client socket still queued waits for the client to read something, and how long in all (DRAIN_STALL_MS, DRAIN_CEILING_MS). */
	drainStallMs?: number;
	drainCeilingMs?: number;
};

export type Egress = {
	/** Hands a connection the guest opened to the proxy. */
	serve(socket: Duplex): void;
	/** Why a page address is refused before anything starts, or undefined: https, no userinfo, port 443, and a literal address the guard allows. */
	checkUrl(raw: string): { url: string } | { refused: string };
	/** What was refused (and which names did not resolve), most first. */
	refused(): Refusal[];
	/** Whether the byte cap cut the connections. */
	capped(): boolean;
	/** Bytes through the proxy so far. */
	bytes(): number;
	/** CONNECTs holding a slot now (in lookup or dial), and the sockets dialing. */
	dialing(): { slots: number; sockets: number };
	/** This egress's lookups inside `dns.lookup` now, and those waiting for the gate. */
	lookups(): { inPool: number; queued: number };
	close(): void;
};

/** One egress's place in the lookup gate. */
type Lane = { inPool: number; queue: { start: () => void; drop: () => void }[] };
const lanes = new Set<Lane>();
/** Lookups inside `dns.lookup` now, of every egress and those of closed ones too: the count of pool threads actually held. */
let heldTotal = 0;
let turn = 0;
/** How many lookups are inside the lookup function now, all egresses together. */
export const lookupsHeld = () => heldTotal;
/** Starts queued lookups while the gate has room, one egress after another so none takes another's turn. */
function pump() {
	while (heldTotal < LOOKUPS_TOTAL) {
		const list = [...lanes];
		let picked: Lane | undefined;
		for (let k = 0; k < list.length && !picked; k++) {
			const l = list[(turn + k) % list.length];
			if (l.queue.length && l.inPool < LOOKUPS_PER_EGRESS) (picked = l), (turn = (turn + k + 1) % list.length);
		}
		if (!picked) return;
		picked.queue.shift()!.start();
	}
}

/** An interface's subnet to deny, or only its address when it has no CIDR or a prefix so short (under /16 for IPv4, /48 for IPv6) that denying the range could deny the internet. */
function subnetOf(i: NetworkInterfaceInfo): string {
	const prefix = Number(i.cidr?.split("/")[1]);
	return i.cidr && Number.isInteger(prefix) && prefix >= (i.family === "IPv6" ? 48 : 16) ? i.cidr : i.address;
}

export function createEgress(opts: EgressOptions = {}): Egress {
	const port = opts.port ?? 443;
	const cap = opts.maxBytes ?? MAX_BYTES;
	const resolve: NonNullable<EgressOptions["resolve"]> = opts.resolve ?? ((h, o, cb) => dns.lookup(h, o, cb as never));
	const guard = createResolvedAddressGuard({
		deniedResolvedAddresses: DENIED_RESOLVED,
		resolve: resolve as never,
		// The subnets, not only the addresses: a LAN host answers inside an interface's own /64 or /24. Read per check, so a network change is followed.
		localAddresses: opts.localAddresses ?? (() => Object.values((opts.interfaces ?? networkInterfaces)()).flatMap((l) => (l ?? []).map(subnetOf))),
		...(opts.allow ? { allowedDomains: opts.allow } : {}),
	});
	const refusals = new Map<string, Refusal>();
	const note = (target: string, why: Refusal["why"]) => {
		const key = `${why} ${target}`;
		const r = refusals.get(key);
		if (r) r.count++;
		else if (refusals.size < MAX_TARGETS) refusals.set(key, { target, count: 1, why });
	};
	/** `.local` and single-label names (a trailing dot is no different) resolve through the system resolver to LAN devices, so they are refused before any lookup. */
	const lanName = (name: string) => {
		const n = name.toLowerCase().replace(/\.$/, "");
		return !isIP(n) && (n.endsWith(".local") || !n.includes("."));
	};
	/** A literal address is judged as a resolved one, under no name. */
	const literalDenied = (address: string) => !guard.permits(NAMELESS, address, port);
	type Counted = Duplex & { bytesRead?: number; bytesWritten?: number };
	const sockets = new Set<Counted>();
	let closedBytes = 0;
	const total = () => closedBytes + [...sockets].reduce((n, s) => n + (s.bytesRead ?? 0) + (s.bytesWritten ?? 0), 0);

	// What is in lookup or dial. A slot is made when the filter lets a CONNECT through and is handed on in the same turn: to the
	// lookup function srt asks for (`lookupFor`), and to the socket srt then makes (it announces it on the diagnostics channel,
	// synchronously inside the call that dials). Slots are alike, so a CONNECT whose client went before srt got that far
	// leaves its slot to be freed at the end of the turn. `parts` counts what still holds the slot: the dial, and a lookup
	// that has not answered.
	const maxDials = opts.maxDials ?? MAX_DIALS;
	type Slot = { parts: number; claimed: boolean; client?: Duplex; looking: boolean; startDial?: () => void };
	const slots = new Set<Slot>();
	const fresh: Slot[] = [];
	const dials = new Set<net.Socket>();
	const lane: Lane = { inPool: 0, queue: [] };
	lanes.add(lane);
	let armed: Slot | undefined;
	let subscriberLogged = false;
	const release = (s: Slot) => {
		if (--s.parts === 0) slots.delete(s);
	};
	const onSocket = (m: unknown) => {
		const slot = armed;
		if (!slot) return;
		try {
			const socket = (m as { socket?: unknown } | null)?.socket;
			// Anything that is not a socket leaves the claim for the one that is.
			if (!(socket instanceof net.Socket)) return;
			armed = undefined;
			dials.add(socket);
			let t: NodeJS.Timeout | undefined;
			let done = false;
			const settle = () => {
				if (done) return;
				done = true;
				clearTimeout(t);
				dials.delete(socket);
				release(slot);
			};
			// The connect's time starts when the socket has an address to dial: the gated lookup's answer, or at once for a literal.
			slot.startDial = () => {
				slot.startDial = undefined;
				if (done || t) return;
				t = setTimeout(() => socket.destroy(), opts.dialMs ?? DIAL_MS);
				t.unref();
			};
			socket.once("connect", settle);
			socket.once("close", settle);
			// A name's lookup function runs in this same synchronous call (after this subscriber); a literal never calls one.
			queueMicrotask(() => {
				if (!slot.looking) slot.startDial?.();
			});
		} catch (err) {
			// A subscriber that throws is an uncaughtException that ends the host.
			if (!subscriberLogged) {
				subscriberLogged = true;
				console.error("egress: net.client.socket subscriber failed:", err);
			}
		}
	};
	dc.subscribe("net.client.socket", onSocket);
	const proxy = createHttpProxyServer({
		filter: (p, host, socket, _command, explain) => {
			const name = canonicalizeHost(host) ?? host;
			if (p !== port) {
				note(`${host}:${p}`, "port");
				explain?.("only https on port 443");
				return false;
			}
			if (lanName(name) || (isIP(name) && literalDenied(name))) {
				note(`${host}:${p}`, "address");
				explain?.("not a public address");
				return false;
			}
			if (slots.size >= maxDials) {
				note(`${host}:${p}`, "busy");
				explain?.("too many connections are opening");
				return false;
			}
			const slot: Slot = { parts: 1, claimed: false, client: socket, looking: false };
			slots.add(slot);
			fresh.push(slot);
			setImmediate(() => {
				if (slot.claimed) return;
				const i = fresh.indexOf(slot);
				if (i >= 0) fresh.splice(i, 1);
				release(slot);
			});
			return true;
		},
		// The whole answer is judged: one denied address refuses the name, where srt's own lookup would drop it and dial the rest.
		lookupFor: (p) => {
			const slot = fresh.shift();
			if (!slot) {
				// Not a CONNECT the filter let through: no slot, so no lookup and no dial.
				return (host, _options, callback) => {
					note(`${host}:${p}`, "busy");
					callback(Object.assign(new Error(`lookup ${host} refused: no slot`), { code: "EBUSY" }), []);
				};
			}
			slot.claimed = true;
			// srt dials in this same synchronous call (nothing awaits between this and the socket's creation); a dial that made no socket frees the slot.
			armed = slot;
			queueMicrotask(() => {
				if (armed !== slot) return;
				armed = undefined;
				release(slot);
			});
			return (host, options, callback) => {
				slot.parts++;
				slot.looking = true;
				let phase: "queued" | "pool" | "done" = "queued";
				let answered = false;
				const deliver = (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => {
					if (answered) return;
					answered = true;
					if (err) return callback(err, []);
					slot.startDial?.();
					if (options.all) callback(null, addresses);
					else callback(null, addresses[0].address, addresses[0].family);
				};
				const leaveQueue = () => {
					const i = lane.queue.indexOf(entry);
					if (i >= 0) lane.queue.splice(i, 1);
					phase = "done";
					clearTimeout(timer);
					slot.client?.off("close", gone);
					release(slot);
				};
				// The client left, or the egress closed: a queued name never reaches the pool. One in the pool is answered when it answers.
				const gone = () => {
					if (phase !== "queued") return;
					leaveQueue();
					deliver(Object.assign(new Error(`lookup ${host} dropped`), { code: "ECANCELED" }), []);
				};
				const timer = setTimeout(() => {
					note(`${host}:${p}`, "lookup");
					if (phase === "queued") leaveQueue();
					deliver(Object.assign(new Error(`lookup ${host} timed out`), { code: "ETIMEDOUT" }), []);
				}, opts.lookupMs ?? LOOKUP_MS);
				timer.unref();
				const settle = (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => {
					if (phase !== "pool") return;
					phase = "done";
					clearTimeout(timer);
					slot.client?.off("close", gone);
					lane.inPool--;
					heldTotal--;
					release(slot);
					try {
						if (answered) return;
						if (err) {
							note(`${host}:${p}`, "lookup");
							return deliver(err, []);
						}
						if (!addresses.length || addresses.some((a) => !isIP(a.address) || literalDenied(a.address))) {
							note(`${host}:${p}`, "address");
							return deliver(new ResolvedAddressDeniedError(host, "resolved to an address that is not public", addresses.map((a) => a.address)) as never, []);
						}
						deliver(null, addresses);
					} finally {
						pump();
					}
				};
				const entry = {
					start: () => {
						phase = "pool";
						slot.client?.off("close", gone);
						lane.inPool++;
						heldTotal++;
						try {
							resolve(host, { all: true }, settle);
						} catch (err) {
							settle(err as NodeJS.ErrnoException, []);
						}
					},
					drop: gone,
				};
				if (slot.client?.destroyed) return gone();
				slot.client?.once("close", gone);
				lane.queue.push(entry);
				pump();
			};
		},
	});
	// Plain http and an Upgrade are never served: a fixed 403, counted.
	proxy.removeAllListeners("request");
	const forbid = (url: string | undefined) => {
		let target = "http";
		try {
			const u = new URL(url ?? "");
			target = `${u.hostname}:${u.port || 80}`;
		} catch {}
		note(target, "http");
	};
	proxy.on("request", (req, res) => {
		forbid(req.url);
		res.writeHead(403, { "content-length": "0", connection: "close" });
		res.end();
	});
	proxy.on("upgrade", (req, socket) => {
		forbid(req.url);
		socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
	});

	let ended = false;
	let capped = false;
	// A runaway download is cut at the cap: checked on a short timer, so it needs no hook in srt's pipes.
	const meter = setInterval(() => {
		if (total() + (opts.others?.() ?? 0) > cap) {
			ended = true;
			capped = true;
			for (const s of sockets) s.destroy();
		}
	}, 100);
	meter.unref();

	return {
		serve(socket: Counted) {
			if (ended) return void socket.destroy();
			sockets.add(socket);
			socket.on("error", () => {});
			// srt's tunnel destroys the client's socket the moment the site's connection closes (http-proxy.js, `upstream.on('close', () => socket.destroy())`),
			// after the pipe has ended it, and destroy drops what the socket still has queued. Over TCP the kernel holds that tail; over a unix
			// socket (how the guest reaches this) the buffer is small, so the last tens of KB of a body of about 450 KB or more were lost and the
			// client saw its response abort. A destroy that finds queued bytes is turned into an end that lets them out, then destroys. It is
			// the one linger policy here: the socket is destroyed once it has flushed (`finish`), when the client has taken nothing for
			// DRAIN_STALL_MS, or at DRAIN_CEILING_MS in all, so a guest that never reads or drips a byte at a time holds it no longer. What
			// the client has taken is `bytesWritten - writableLength`: Node counts queued bytes in bytesWritten. Ours (the cap, close()) set
			// `ended` first and are not held back.
			const destroy = socket.destroy.bind(socket);
			let lingering = false;
			socket.destroy = (err?: Error) => {
				if (err || ended || socket.destroyed) return destroy(err);
				// A second destroy with no error (srt calls it for the site's `error` and again for its `close`) must not cut the drain.
				if (lingering) return socket;
				if (!socket.writableLength) return destroy(err);
				lingering = true;
				// Counted per completed write request: a partly written one shows nothing until it is whole, which srt's pipe backpressure bounds in production (it writes what the client has room for).
				const flushed = () => (socket.bytesWritten ?? 0) - socket.writableLength;
				let seen = flushed();
				let since = Date.now();
				const stall = opts.drainStallMs ?? DRAIN_STALL_MS;
				const t = setInterval(() => {
					if (flushed() !== seen) ((seen = flushed()), (since = Date.now()));
					else if (Date.now() - since >= stall) destroy();
				}, Math.max(10, Math.min(stall, 250)));
				const ceiling = setTimeout(() => destroy(), opts.drainCeilingMs ?? DRAIN_CEILING_MS);
				t.unref();
				ceiling.unref();
				socket.once("close", () => (clearInterval(t), clearTimeout(ceiling)));
				socket.once("finish", () => destroy());
				// srt has usually ended it already (the pipe does, when the site's side ends); ending twice is harmless.
				if (!socket.writableEnded) socket.end();
				return socket;
			};
			socket.once("close", () => {
				closedBytes += (socket.bytesRead ?? 0) + (socket.bytesWritten ?? 0);
				sockets.delete(socket);
			});
			socket.once("end", () => {
				let seen = socket.bytesWritten ?? 0;
				// A drain already pending (above) has its own policy; this one is for a site that went quiet while the client is waiting.
				const t = setInterval(() => (lingering ? (seen = socket.bytesWritten ?? 0) : (socket.bytesWritten ?? 0) === seen ? socket.destroy() : (seen = socket.bytesWritten ?? 0)), opts.quietMs ?? QUIET_MS);
				t.unref();
				socket.once("close", () => clearInterval(t));
			});
			proxy.emit("connection", socket);
		},
		checkUrl(raw) {
			let u: URL;
			try {
				u = new URL(raw);
			} catch {
				return { refused: "that is not a URL" };
			}
			if (u.protocol !== "https:") return { refused: "only https pages open" };
			if (u.username || u.password) return { refused: "a URL with a user name or password does not open" };
			if (u.port && Number(u.port) !== port) return { refused: "only port 443 opens" };
			const name = canonicalizeHost(u.hostname) ?? u.hostname;
			if (isIP(name) && literalDenied(name)) return { refused: "that address is not a public one" };
			return { url: u.href };
		},
		refused: () => [...refusals.values()].sort((a, b) => b.count - a.count),
		capped: () => capped,
		bytes: total,
		dialing: () => ({ slots: slots.size, sockets: dials.size }),
		lookups: () => ({ inPool: lane.inPool, queued: lane.queue.length }),
		close() {
			ended = true;
			clearInterval(meter);
			dc.unsubscribe("net.client.socket", onSocket);
			// Queued lookups are dropped and never reach the pool; those inside it keep their place in the gate until they settle.
			lanes.delete(lane);
			for (const e of lane.queue.splice(0)) e.drop();
			for (const d of dials) d.destroy();
			for (const s of sockets) s.destroy();
			proxy.closeAllConnections();
		},
	};
}

/**
 * The address guard's own verdict, in process: a name the resolver answers with loopback must be refused with a 403 and counted
 * as an address refusal. `browser setup` runs it, since a page on `localhost` no longer gets as far as the guard (single-label
 * names are refused by name first).
 */
export async function guardRefusesLoopbackName(): Promise<boolean> {
	const egress = createEgress({ resolve: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) });
	const server = net.createServer((s) => egress.serve(s));
	try {
		await new Promise<void>((resolve, reject) => (server.once("error", reject), server.listen(0, "127.0.0.1", resolve)));
		const head = await new Promise<string>((resolve) => {
			const c = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
			let got = "";
			const done = () => (c.destroy(), resolve(got));
			c.setTimeout(5000, done);
			c.on("error", done);
			c.on("data", (d) => ((got += d.toString("latin1")), got.includes("\r\n") && done()));
			c.on("close", done);
			c.write("CONNECT guard-check.example:443 HTTP/1.1\r\nHost: guard-check.example:443\r\n\r\n");
		});
		return head.startsWith("HTTP/1.1 403") && egress.refused().some((r) => r.target === "guard-check.example:443" && r.why === "address");
	} finally {
		egress.close();
		server.close();
	}
}
