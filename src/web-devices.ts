// The Devices card's routes (Settings, System; src/devices.ts): who can get in. The browsers let in with a token of their own, a link for one
// more, what plugins let in (an agent, a companion: PluginService.access), Remove and Sign out everywhere. Removing a device takes the links and
// the agents it made with it; Sign out everywhere takes every agent. web.ts checks the Host and the bearer token before a request reaches here. Making a link, removing another device and
// signing everything out need the owner's own device (fromOwnerDevice), as every Settings change does; a device may always remove itself.
import type http from "node:http";
import type { Config } from "./config.ts";
import { Devices, linkOrigins, type Device } from "./devices.ts";
import type { AccessView } from "./plugin-web.ts";
import { bearerOf, ctEq, fromOwnerDevice, json, jsonOf, type Res } from "./web-http.ts";

export type DevicesHost = { log: (line: string) => void };

export function deviceRoutes(o: {
	config: Config;
	devices: Devices;
	/** This computer's token, as it is now. */
	main: () => string;
	/** Makes a new token for this computer (the file and this process) and answers it. */
	rotate: () => string;
	/** One device was removed, or every browser signed out: what it held open or turned on goes. */
	dropped: (device: string | "all") => void;
	/** What plugins let in: the list, one shut out, and those a removed device made (or all but the ones that stay). */
	access: { list(): AccessView[]; revoke(plugin: string, id: string): boolean; gone(device: string | "all"): { revoked: number; left: string[] } };
}) {
	const { config, devices } = o;
	const headers = { "cache-control": "no-store" };
	const elsewhere = `Devices are let in and removed from the computer bots runs on, or from your own devices through Tailscale Serve. Open http://127.0.0.1:${config.port}/#/settings there.`;

	/** Answers a route under /api/devices, or says it is not one. `device` is the one the request's token is, when it is a device's. */
	async function handle(r: DevicesHost, req: http.IncomingMessage, res: Res, method: string, route: string, device: Device | undefined): Promise<boolean> {
		const reply = (status: number, body: unknown) => (json(res, status, body, headers), true);
		const own = fromOwnerDevice(config, req);
		if (method === "GET" && route === "/api/devices") {
			return reply(200, { devices: devices.list(), access: o.access.list(), current: device?.id ?? null, can: own, where: `http://127.0.0.1:${config.port}/#/settings`, origins: linkOrigins(config.allowedHosts, config.port, req.headers.host) });
		}
		if (method !== "POST") return false;
		const revoke = /^\/api\/devices\/([a-f0-9]{12})\/revoke$/.exec(route);
		const shut = /^\/api\/devices\/access\/([a-z][a-z0-9-]{0,31})\/([A-Za-z0-9_-]{1,64})\/revoke$/.exec(route);
		if (route !== "/api/devices/link" && route !== "/api/devices/signout" && !revoke && !shut) return false;
		const got = await jsonOf(req, { max: 1024, ms: 10_000, type: true, object: true });
		if (!got.ok) return reply(got.status, { error: got.error });
		const body = got.value as Record<string, unknown>;
		if (revoke) {
			if (!own && revoke[1] !== device?.id) return reply(403, { error: elsewhere });
			if (!devices.revoke(revoke[1])) return reply(404, { error: "That device is not let in any more. Look at the page again." });
			o.dropped(revoke[1]);
			const its = o.access.gone(revoke[1]);
			r.log(`INFO devices: ${revoke[1]} was removed${revoke[1] === device?.id ? " by itself" : ""}, with ${its.revoked} agent${its.revoked === 1 ? "" : "s"} it let in`);
			return reply(200, { removed: true, self: revoke[1] === device?.id, agents: its.revoked, ...(its.left.length ? { left: its.left } : {}) });
		}
		if (!own) return reply(403, { error: elsewhere });
		if (shut) {
			if (!o.access.revoke(shut[1], shut[2])) return reply(404, { error: "That one is not let in any more. Look at the page again." });
			r.log(`INFO devices: ${shut[1]} ${shut[2]} was shut out`);
			return reply(200, { removed: true });
		}
		if (route === "/api/devices/link") {
			const made = devices.link(typeof body.name === "string" ? body.name : "", device?.id ?? null);
			if ("error" in made) return reply(made.status, { error: made.error });
			r.log("INFO devices: a link for a new device was made");
			return reply(200, { ...made, links: linkOrigins(config.allowedHosts, config.port, req.headers.host).map((origin) => ({ origin, url: `${origin}/#/signin/${made.code}` })) });
		}
		if (body.confirm !== true) {
			const all = o.access.list();
			const go = all.filter((a) => !a.stays).length;
			const stay = all.filter((a) => a.stays).map((a) => a.name);
			return reply(200, {
				needs_confirm: true,
				error: `Every browser is signed out, this one too unless it is on this computer, and each device must be let in again. ${go ? `${go === 1 ? "The agent you let in is" : `All ${go} agents you let in are`} shut out too and ${go === 1 ? "needs" : "need"} a new token. ` : ""}Notifications are turned off everywhere.${stay.length ? ` Not signed out: ${stay.join(", ")}. Remove ${stay.length === 1 ? "it" : "them"} from this list if you no longer have ${stay.length === 1 ? "it" : "them"}.` : ""}`,
			});
		}
		// The browser that asked keeps working only when it held this computer's token: it is handed the new one. A device is signed out with the rest.
		const held = ctEq(bearerOf(req), o.main());
		const n = devices.revokeAll();
		const token = o.rotate();
		o.dropped("all");
		const its = o.access.gone("all");
		r.log(`INFO devices: signed out everywhere (${n} device${n === 1 ? "" : "s"} and ${its.revoked} agent${its.revoked === 1 ? "" : "s"} removed, a new token for this computer)`);
		return reply(200, { signed_out: true, devices: n, agents: its.revoked, ...(its.left.length ? { left: its.left } : {}), ...(held ? { token } : {}) });
	}
	return { handle };
}
