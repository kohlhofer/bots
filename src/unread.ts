// What the owner has not seen yet: the messages still in alex/inbox, with done/ as the one read state. A persona's messages to
// him and the house's notices about it (the failure notice of each of its runs among them) are read together when he opens
// that persona's conversation; a notice about no persona (a deploy) is read by its Dismiss on the home page.
import type { House, Meta } from "./house.ts";

/** Whether opening this persona's conversation reads the message: it sent it, or it is a notice about the persona. */
export function readsWith(meta: Pick<Meta, "from" | "about">, persona: string): boolean {
	return meta.from === persona || (meta.from === "bots" && meta.about === persona);
}

/** Persona → its unread messages and notices, for each persona given. */
export function unreadCounts(house: House, personas: Iterable<string>): Record<string, number> {
	const { messages } = house.scan(house.owner.id);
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
