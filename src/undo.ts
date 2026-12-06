// Undo for a call a standing grant (or the owner's words) let run without a card: the owner presses Undo on its Activity item, and the runtime
// makes the call that takes it back, as the owner, once. Only calls listed here have one. The use's `allowed` line in the decision log keeps
// that inverse call (src/grants.ts recordUse); a use from an older file has it from the arguments it recorded, and none when they were cut at
// 1 KB. One place of data, like the read lists in src/gate.ts. Whether a use was undone is the decision log's `undo` lines for it, and for
// presses before the log held them, the lines of runs/grants/undone.jsonl, read and never written now.
import fs from "node:fs";
import path from "node:path";
import { isStr, isStrs } from "./approval.ts";
import { scanBack, type Decision } from "./decisions.ts";
import type { GrantUse } from "./grants.ts";
import type { House } from "./house.ts";
import { isObj } from "./text.ts";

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

/** The call that takes this call back, or undefined: no inverse for its tool, or arguments it cannot take back. */
export function inverseOfCall(tool: string, args: unknown): Inverse | undefined {
	return Object.hasOwn(UNDO, tool) && isObj(args) ? UNDO[tool](args) : undefined;
}

/** The call that takes this use back, or undefined: no inverse for its tool, arguments that were cut or do not parse, or a connection's operation. */
export function inverseOf(u: GrantUse): Inverse | undefined {
	if (u.inverse) return u.inverse;
	if (!Object.hasOwn(UNDO, u.tool) || !u.args || u.args.endsWith("...")) return undefined;
	try {
		return inverseOfCall(u.tool, JSON.parse(u.args));
	} catch {
		return undefined;
	}
}

/** The `undo` line written before the inverse call, and the one written after it went through. */
export const UNDO_STARTED = "making the call that takes it back";
export const UNDO_WENT = "it went through";
export const UNDO_FAILED = "it did not go through";

export type Undone = { at: string; use: string; ok: boolean };
const oldFile = (house: House) => path.join(house.runsDir(), "grants", "undone.jsonl");

/** The presses in runs/grants/undone.jsonl, from before the decision log held them. */
function oldUndone(house: House): Map<string, Undone> {
	const out = new Map<string, Undone>();
	let text = "";
	try {
		text = fs.readFileSync(oldFile(house), "utf8");
	} catch {
		return out;
	}
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const u = JSON.parse(line) as Undone;
			if (isStr(u.use)) out.set(u.use, { ...u, ok: out.get(u.use)?.ok === true || u.ok === true });
		} catch {}
	}
	return out;
}

/**
 * The uses already undone (or tried: an undo is made once, whatever came back), from the decision lines given and the older file. `ok` is
 * whether it is known to have gone through.
 */
export function undoneFrom(house: House, lines: readonly Decision[]): Map<string, Undone> {
	const out = oldUndone(house);
	for (const d of lines) {
		if (d.kind !== "undo" || !d.use) continue;
		const was = out.get(d.use);
		out.set(d.use, { at: was?.at ?? d.at, use: d.use, ok: was?.ok === true || d.outcome === UNDO_WENT });
	}
	return out;
}

/** The uses undone in the last `days` days (the window Activity lists), and those in the older file. */
export function readUndone(house: House, now: number, days = 14): Map<string, Undone> {
	const lines: Decision[] = [];
	scanBack(house, now - days * 86_400_000, now, (d) => {
		if (d.kind === "undo" && d.use) lines.push(d);
		return true;
	});
	return undoneFrom(house, lines);
}
