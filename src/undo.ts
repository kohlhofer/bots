// Undo for a call a standing grant let run without a card: the owner presses Undo on its Activity item, and the runtime makes the call that
// takes it back, as the owner, once. Only calls listed here have one, and only from the arguments the use recorded (src/grants.ts): a use
// whose arguments were cut at 1 KB has none. One place of data, like the read lists in src/gate.ts. Undone uses are lines in
// runs/grants/undone.jsonl.
import fs from "node:fs";
import path from "node:path";
import { isObj, isStr, isStrs } from "./approval.ts";
import type { GrantUse } from "./grants.ts";
import type { House } from "./house.ts";
import { localIso } from "./records.ts";

export type Inverse = { tool: string; args: Record<string, unknown> };

/**
 * The call that takes a call back, by tool name (a Composio server is named per house, `composio-gmail`, so the server is the use's own).
 * A Gmail label change is taken back by the opposite change: what it added is removed and what it removed is added. That is exact only for
 * labels the messages did not already have, which the Activity item says.
 */
export const UNDO: Record<string, (args: Record<string, unknown>) => Inverse | undefined> = {
	GMAIL_BATCH_MODIFY_MESSAGES: (a) => {
		const add = a.addLabelIds ?? [];
		const remove = a.removeLabelIds ?? [];
		if (!isStrs(a.messageIds) || !a.messageIds.length || !isStrs(add) || !isStrs(remove) || (!add.length && !remove.length)) return undefined;
		return { tool: "GMAIL_BATCH_MODIFY_MESSAGES", args: { messageIds: a.messageIds, addLabelIds: remove, removeLabelIds: add } };
	},
};

/** The call that takes this use back, or undefined: no inverse for its tool, arguments that were cut or do not parse, or a connection's operation. */
export function inverseOf(u: GrantUse): Inverse | undefined {
	const f = UNDO[u.tool];
	if (!f || !u.args || u.args.endsWith("...")) return undefined;
	try {
		const args = JSON.parse(u.args) as unknown;
		return isObj(args) ? f(args) : undefined;
	} catch {
		return undefined;
	}
}

export type Undone = { at: string; use: string; ok: boolean };
const file = (house: House) => path.join(house.runsDir(), "grants", "undone.jsonl");

/** The ids of the uses already undone (or tried: an undo is made once, whatever came back). */
export function readUndone(house: House): Map<string, Undone> {
	const out = new Map<string, Undone>();
	let text = "";
	try {
		text = fs.readFileSync(file(house), "utf8");
	} catch {
		return out;
	}
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const u = JSON.parse(line) as Undone;
			if (isStr(u.use)) out.set(u.use, u);
		} catch {}
	}
	return out;
}

/** Written before the call is made, so a crash never makes it twice; `ok` is the line written after. */
export function markUndone(house: House, use: string, ok: boolean, now: number): void {
	fs.mkdirSync(path.dirname(file(house)), { recursive: true });
	fs.appendFileSync(file(house), JSON.stringify({ at: localIso(now), use, ok }) + "\n");
}
