// What the owner has not seen yet: the messages still in alex/inbox, with done/ as the one read state. A persona's messages to
// him and the house's notices about it (the failure notice of each of its runs among them) are read together when he opens
// that persona's conversation; a notice about no persona (a deploy) is read by its Dismiss on the home page.
//
// A thread an agent started over MCP is the agent's, not his: a persona's answers in it are marked `agent_thread` as they are written
// (sendMessage in src/tools/house.ts asks agentThread) and are not counted, until he writes in that thread himself. They are still
// in his inbox, shown in the chat, and read with the rest when he opens it.
import fs from "node:fs";
import path from "node:path";
import { parse, TOKEN, type House, type Message, type Meta } from "./house.ts";

/** Whether opening this persona's conversation reads the message: it sent it, or it is a notice about the persona. */
export function readsWith(meta: Pick<Meta, "from" | "about">, persona: string): boolean {
	return meta.from === persona || (meta.from === "bots" && meta.about === persona);
}

/** Whether it counts as unread: everything in the inbox but a persona's answer in an agent's thread he has not joined. */
export const counts = (m: Message): boolean => !m.meta.agent_thread;

/** Persona → its unread messages and notices, for each persona given. */
export function unreadCounts(house: House, personas: Iterable<string>): Record<string, number> {
	const messages = house.scan(house.owner.id).messages.filter(counts);
	const out: Record<string, number> = {};
	for (const id of personas) out[id] = messages.filter((m) => readsWith(m.meta, id)).length;
	return out;
}

/** The owner opened the persona's conversation: what it sent him and the notices about it move to done/. Returns how many. */
export function markPersonaRead(house: House, persona: string): number {
	let n = 0;
	for (const m of house.scan(house.owner.id).messages) {
		if (!readsWith(m.meta, persona)) continue;
		house.moveToDone(m);
		n++;
	}
	return n;
}

/** A message of the persona's box by id, waiting or done. */
function inBox(house: House, persona: string, id: string): Message | undefined {
	const dir = house.inbox(persona);
	for (const p of [path.join(dir, `${id}.md`), path.join(dir, "done", `${id}.md`)])
		try {
			return { ...parse(fs.readFileSync(p, "utf8"), id, persona), path: p };
		} catch {}
	return undefined;
}

/** The agent whose request started this thread of the persona's: the thread's first message is the request (its id is the thread's, src/surface-host.ts voiceAsk). */
export function agentOf(house: House, persona: string, thread: string): string | undefined {
	if (!TOKEN.test(thread)) return undefined;
	const first = inBox(house, persona, thread);
	return first && first.meta.kind === "voice" && first.meta.from === "bots" ? first.meta.voice?.agent : undefined;
}

/**
 * The agent whose request started this thread of the persona's, while the owner has not written in it; else undefined. He joined it when a
 * message of his in the persona's box is in the thread (a reply, a "Not right" note), or his answer on a surface shown there; only messages
 * written after the request are read.
 */
export function agentThread(house: House, persona: string, thread: string): string | undefined {
	const agent = agentOf(house, persona, thread);
	if (!agent) return undefined;
	const dir = house.inbox(persona);
	for (const d of [dir, path.join(dir, "done")]) {
		let names: string[] = [];
		try {
			names = fs.readdirSync(d);
		} catch {}
		for (const name of names) {
			// Ids are ULIDs: one that sorts before the request was written before it, and cannot be in its thread.
			if (!name.endsWith(".md") || name.slice(0, -3) <= thread) continue;
			let m: { meta: Meta };
			try {
				m = parse(fs.readFileSync(path.join(d, name), "utf8"), name.slice(0, -3), persona);
			} catch {
				continue;
			}
			if (m.meta.thread !== thread) continue;
			if (m.meta.from === house.owner.id || (m.meta.from === "bots" && m.meta.kind === "ui-action" && m.meta.ui)) return undefined;
		}
	}
	return agent;
}
