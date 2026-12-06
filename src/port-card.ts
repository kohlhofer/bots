// A persona asks to share a port of its workspace with this Mac (`shell(share_port: 3000, why)`): a card the owner answers on the
// Approvals page. Approving it serves that port of the workspace on a loopback port of this Mac (Workspaces.share) until the
// workspace stops, and the persona is told the address; nothing listens beyond 127.0.0.1. Files are the truth:
// runs/proposals/ports/pending/<id>.json, answered ones in done/.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readCardFile } from "./approval.ts";
import { ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { cap } from "./owner.ts";
import { localIso } from "./records.ts";
import { escapeControls, hasHidden } from "./text.ts";
import { dropAnswered } from "./pending-cards.ts";
import type { CardKind } from "./cards.ts";

export const MAX_PENDING_PORTS = 3;
const MAX_WHY = 300;
export const PORT_CARD_ID = /^port_[0-9A-Z]{26}$/;

export type PortCard = { id: string; persona: string; run: string; port: number; why: string; hash: string; asked_at: string; decision?: string; decided_at?: string; url?: string; note?: string };

const isStr = (v: unknown): v is string => typeof v === "string";
export function isPortCard(c: unknown): c is PortCard {
	if (!c || typeof c !== "object" || Array.isArray(c)) return false;
	const o = c as Record<string, unknown>;
	return ["id", "persona", "run", "why", "hash", "asked_at"].every((k) => isStr(o[k])) && Number.isInteger(o.port);
}

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "ports", "pending"), done: path.join(house.runsDir(), "proposals", "ports", "done") });
export const portCardHash = (c: Pick<PortCard, "persona" | "run" | "port" | "why" | "asked_at">) => createHash("sha256").update(JSON.stringify(["port-card/1", c.persona, c.run, c.port, c.why, c.asked_at])).digest("hex");

function readDir(dir: string): PortCard[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	return names
		.sort()
		.filter((n) => !n.startsWith(".") && n.endsWith(".json"))
		.flatMap((n) => {
			const c = readCardFile(path.join(dir, n), n.slice(0, -5), isPortCard, "a port card");
			return c ? [c] : [];
		});
}

export function readPendingPorts(house: House): PortCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readPortCard(house: House, id: string): { card: PortCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isPortCard, "a port card");
		if (card) return { card, done };
	}
	return undefined;
}

export type PortCardEnv = { house: House; now(): number; log(line: string): void };

/** Makes the card, or says why not. `id` and `asked_at` are fixed by the caller (memoized across a crash). Returns what the model is told. */
export function askPort(env: PortCardEnv & { added?(c: PortCard): void }, fixed: { id: string; asked_at: string }, persona: string, run: string, port: number, why: string): string {
	const owner = env.house.owner;
	const told = (id: string) => `Asked as card ${id}. Nothing is shared yet: when ${owner.name} approves it, a message gives you the address on this Mac. It lasts until your workspace stops.`;
	if (readPortCard(env.house, fixed.id)) return told(fixed.id);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return "Not asked: a port is a whole number from 1 to 65535.";
	const w = why.trim();
	if (!w || w.length > MAX_WHY || /[\r\n]/.test(w) || hasHidden(w)) return `Not asked: say why in one line of at most ${MAX_WHY} characters (why).`;
	const pending = readPendingPorts(env.house).filter((c) => c.persona === persona);
	if (pending.some((c) => c.port === port)) return `Not asked: a card to share port ${port} is already waiting.`;
	if (pending.length >= MAX_PENDING_PORTS) return `Not asked: ${MAX_PENDING_PORTS} port cards of yours are already waiting.`;
	const shown = { persona, run, port, why: w, asked_at: fixed.asked_at };
	const card: PortCard = { id: fixed.id, ...shown, hash: portCardHash(shown) };
	writeAtomic(path.join(dirs(env.house).pending, `${card.id}.json`), JSON.stringify(card, null, 2));
	env.log(`EVENT port-card ${card.id} ${persona} ${port}`);
	env.added?.(card);
	return told(card.id);
}

export const newPortCardId = (now: number) => ({ id: `port_${ulid(now)}`, asked_at: localIso(now) });

/**
 * Answers a card: approve shares the port (the workspace is started if it is not running), reject tells the persona. A card whose
 * workspace is gone (the persona no longer works in one, `stale`, or its files were deleted, a share refused as stale) is ended as
 * stale on approve: nothing is shared or made, the persona is told, and the owner gets a 409 saying why.
 */
export async function answerPort(
	env: PortCardEnv & { emit(type: string, persona: string, run: string, data: unknown): void; tell(persona: string, text: string, id: string): void; share(persona: string, port: number): Promise<number>; stale?(persona: string): string | undefined },
	id: string,
	decision: "once" | "reject",
	body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
	const found = readPortCard(env.house, id);
	if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
	const c = found.card;
	const note = typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()).slice(0, MAX_WHY) : undefined;
	if (decision === "once") {
		if (portCardHash(c) !== c.hash) return { status: 409, body: { error: "the card was altered after it was made; reject it and ask again" } };
		if (body.hash !== c.hash) return { status: 409, body: { error: "this card is not the one you saw; reload the page and look again" } };
		let why = env.stale?.(c.persona);
		if (!why) {
			try {
				c.url = `http://127.0.0.1:${await env.share(c.persona, c.port)}/`;
			} catch (err) {
				if (!(err as { stale?: boolean }).stale) return { status: 409, body: { error: `the port could not be shared: ${(err as Error).message}` } };
				why = (err as Error).message;
			}
		}
		if (why) {
			why = why.replace(/\.+$/, "");
			c.decision = "stale";
			c.decided_at = localIso(env.now());
			c.note = why;
			finish(env, c);
			env.tell(c.persona, `Card ${c.id} to share port ${c.port} went stale and nothing was shared: ${why}.`, `port-card-stale-${c.id}`);
			return { status: 409, body: { error: `the card went stale and nothing was shared: ${why}`, stale: true } };
		}
	}
	c.decision = decision === "once" ? "approved" : "rejected";
	c.decided_at = localIso(env.now());
	if (note) c.note = note;
	finish(env, c);
	const who = cap(env.house.owner.name);
	env.tell(
		c.persona,
		decision === "once"
			? `${who} approved card ${c.id}: port ${c.port} of your workspace is at ${c.url} on this Mac until your workspace stops. Tell ${env.house.owner.name} that address when there is something to look at.`
			: `${who} rejected card ${c.id} to share port ${c.port}${note ? `: ${note.replace(/\.+$/, "")}` : ""}.`,
		`port-card-${c.decision}-${c.id}`,
	);
	return { status: 200, body: { ok: true, ...(c.url ? { url: c.url } : {}) } };
}

/** The card to done/, out of pending/, and off the page. */
function finish(env: PortCardEnv & { emit(type: string, persona: string, run: string, data: unknown): void }, c: PortCard): void {
	const { pending, done } = dirs(env.house);
	writeAtomic(path.join(done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(pending, `${c.id}.json`), { force: true });
	env.emit("approval.removed", c.persona, c.run, { id: c.id });
	env.log(`EVENT port-card-done ${c.id} ${c.decision}`);
}

export function portCardJson(c: PortCard, name: (id: string) => string) {
	return { kind: "port", id: c.id, from: c.persona, from_name: name(c.persona), port: c.port, why: c.why, hash: c.hash, asked_at: c.asked_at };
}

export const portCardNotice = (c: PortCard, name: (id: string) => string) => `${cap(name(c.persona))} asks to share port ${c.port} of its workspace with this Mac: ${c.why}`;

/** The port card as one kind of card (src/cards.ts). */
export const portCardKind = (env: Parameters<typeof answerPort>[0] & { name(id: string): string }): CardKind<PortCard> => ({
	kind: "port",
	id: PORT_CARD_ID,
	pending: () => readPendingPorts(env.house),
	json: (c) => portCardJson(c, env.name),
	who: (c) => ({ persona: c.persona, run: c.run }),
	notice: (c) => ({ text: portCardNotice(c, env.name), id: `port-card-${c.id}` }),
	answer: (id, decision, body) => answerPort(env, id, decision, body),
});
