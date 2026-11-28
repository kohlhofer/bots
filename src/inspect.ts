// Prints what the storage holds, read-only: per conversation in the index (every persona's and worker's), its
// transcript (also before resets), its RunDoc and LiveDoc; then the live tasks. Evidence for the crash tests.
//   BOTS_HOUSE=<house> node src/inspect.ts [--all] [persona|worker:<id>]
import path from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, Harness, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { IndexDoc, RunDoc } from "./docs.ts";
import { loadConfig } from "./config.ts";
import { houseModels, resolveModel } from "./model.ts";

const house = process.env.BOTS_HOUSE ?? path.join(process.env.HOME!, "Bots");
const all = process.argv.includes("--all");
const only = process.argv.slice(2).find((a) => !a.startsWith("--"));
const harness = await Harness.open(
	await openNodeSqliteStorage(path.join(house, "runs", "pi-bots.sqlite")),
	{ models: houseModels(resolveModel(loadConfig(house)).settings), registry: createRegistry(), readOnly: true },
	context,
);
const cut = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n)}…` : s).replace(/\n/g, "⏎");
const idx = await harness.snapshot(IndexDoc, context);
const convs: [string, ConversationId][] = [];
for (const [p, list] of Object.entries(idx?.personas ?? {})) for (const e of list) convs.push([`${p}${e.archived ? " (archived)" : ""}`, e.conv]);
for (const [w, c] of Object.entries(idx?.workers ?? {})) convs.push([`worker:${w}`, c]);
for (const [name, id] of convs) {
	if (only && !name.startsWith(only)) continue;
	const conv = await harness.conversation(id, context);
	if (!conv) continue;
	const rows: string[] = [];
	let cursor: Parameters<typeof conv.entries>[2];
	do {
		const page = await conv.entries({ order: "ascending" }, 200, cursor, context);
		for (const e of page.items) {
			const parts: string[] = [];
			for (const m of e.model ?? []) {
				if (m.role === "user") parts.push(`user: ${cut(typeof m.content === "string" ? m.content : JSON.stringify(m.content), 80)}`);
				else if (m.role === "assistant") {
					for (const c of m.content) {
						if (c.type === "text") parts.push(`text: ${cut(c.text)}`);
						else if (c.type === "toolCall") parts.push(`call ${c.name}(${cut(JSON.stringify(c.arguments), 100)}) id=${c.id}`);
					}
					if (m.stopReason !== "stop" && m.stopReason !== "toolUse") parts.push(`stop=${m.stopReason}${m.errorMessage ? ` error=${cut(m.errorMessage, 120)}` : ""}`);
				} else if (m.role === "toolResult")
					parts.push(`result ${m.toolName}${m.isError ? " ERROR" : ""}: ${cut(m.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join(""), 120)}`);
			}
			if (e.kind === "bots.run") parts.push(`data=${JSON.stringify(e.data)}`);
			rows.push(`${e.id} ${e.kind} ${parts.join(" | ")}`);
		}
		cursor = page.next;
	} while (cursor);
	console.log(`\n# ${name} conversation ${id} (${rows.length} entries${all ? "" : ", last 30"})`);
	for (const r of all ? rows : rows.slice(-30)) console.log(r);
	console.log("## run", JSON.stringify(await harness.snapshot(RunDoc, id, context)));
	console.log("## live", JSON.stringify(await harness.snapshot(LiveDoc, id, context)).slice(0, 1500));
}
const inspection = await harness.inspect(context);
console.log("\n## tasks");
console.log(JSON.stringify(inspection, (_k, v) => (typeof v === "string" && v.length > 200 ? `${v.slice(0, 200)}…` : v), 1).slice(0, 4000));
await harness.close(context);
