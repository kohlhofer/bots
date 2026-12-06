// The Setup page's ledger of tool changes and the shape of its answers, apart from the pages that write them so they need not import each other.
import path from "node:path";
import type { House } from "./house.ts";
import { appendOnce, readTailLines } from "./memory-log.ts";

export type ToolChange = {
	id: string;
	at: string;
	persona: string;
	by: string;
	via: "setup" | "apps";
	tool: string;
	action: "on" | "off";
	before: string[];
	after: string[];
	/** The sentences in force when it was written, which are not always the ones the page showed (`confirm` is not bound to them). */
	warnings: string[];
};

export const toolChangesFile = (house: House) => path.join(house.runsDir(), "tool-changes.jsonl");
export const MAX_TOOL_CHANGES = 200;
export const MAX_TOOL_CHANGE_BYTES = 512 * 1024;

/** Appends the change unless one with its id is in the ledger's tail. */
export const logToolChange = (house: House, change: ToolChange): boolean => appendOnce(toolChangesFile(house), change.id, change);

/** The newest changes, oldest first, from the ledger's last 512 KB; lines that do not parse are skipped. */
export function readToolChanges(house: House, opts: { records?: number; bytes?: number } = {}): ToolChange[] {
	const out: ToolChange[] = [];
	for (const line of readTailLines(toolChangesFile(house), { records: opts.records ?? MAX_TOOL_CHANGES, bytes: opts.bytes ?? MAX_TOOL_CHANGE_BYTES })) {
		try {
			const c = JSON.parse(line) as ToolChange;
			if (typeof c?.id === "string" && typeof c.persona === "string" && typeof c.tool === "string" && (c.action === "on" || c.action === "off") && Array.isArray(c.before) && Array.isArray(c.after)) out.push(c);
		} catch {}
	}
	return out;
}

export type Answer = { status: number; body: Record<string, unknown> };
