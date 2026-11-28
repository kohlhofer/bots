// The deferred MCP tools: a persona whose entries give many tools searches them with mcp_search and runs one with mcp_call,
// so its context holds two schemas instead of dozens. mcp_call reaches only what its entries give; the beforeTool hook
// (index.ts) has already refused anything else and sent the real call through the gate, and this runs that same reading.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { map, obj, opt, str, unknown as anyValue } from "@earendil-works/pi-schema";
import { MCP_CALL, MCP_SEARCH } from "../mcp.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";

const MAX_HITS = 10;
const MAX_BYTES = 16 * 1024;
/** The first hit may pass MAX_BYTES, up to this, under the harness's 50 KB output limit (and on one line each, under its 2000): a tool whose schema cannot be read cannot be called. */
const MAX_FIRST = 40 * 1024;
/** Bare names of the matches past the cap, so a persona can still see what exists and search for one by name. */
const MAX_NAMES = 4 * 1024;

/** A tool's search score: how many of the query's words its name and description hold, a name hit weighing most. */
function score(words: string[], t: { name: string; description: string }): number {
	const name = t.name.toLowerCase();
	const about = t.description.toLowerCase();
	return words.reduce((n, w) => n + (name === w || name.endsWith(`/${w}`) ? 10 : name.includes(w) ? 3 : 0) + (about.includes(w) ? 1 : 0), 0);
}

export function mcpTools(env: ToolEnv): { search: ToolRegistration; call: ToolRegistration } {
	const entriesOf = async (api: Parameters<typeof caller>[0], context: Parameters<typeof caller>[1]) => {
		const id = personaOf(await caller(api, context));
		return (id && env.personas().personas.get(id)?.mcp) || [];
	};

	const search = defineTool({
		name: MCP_SEARCH,
		description: "Search your MCP tools by words in their names and descriptions. Returns each match's name (as server/tool, for mcp_call), description and JSON schema. An empty query lists them, the first with their schemas.",
		parameters: obj({ query: str({ description: "Words to look for, e.g. execute workflow." }) }),
		replay: "safe",
		execute: async ({ query }, api, context) => {
			const entries = await entriesOf(api, context);
			const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
			const tools = env.mcp?.given(entries) ?? [];
			const hits = tools
				.map((t) => ({ t, n: score(words, t) }))
				.filter((x) => !words.length || x.n > 0)
				.sort((a, b) => b.n - a.n || a.t.name.localeCompare(b.t.name))
				.map((x) => x.t);
			const down = env.mcp ? env.mcp.describe(entries).down.map((d) => `${d.name} is unavailable now (${d.why}), so its tools are not listed; do not retry, and tell whoever asked if the task needs it.`) : [];
			const shown: { name: string }[] = [];
			let left = MAX_BYTES;
			for (const t of hits) {
				if (shown.length === MAX_HITS) break;
				const whole = JSON.stringify(t);
				// Later hits stop at the cap; their names follow, so a search for one by name brings its schema.
				if (Buffer.byteLength(whole) > (shown.length ? left : MAX_FIRST)) {
					if (!shown.length) shown.push({ name: t.name, description: t.description, schema: "too large to show here" } as { name: string });
					break;
				}
				shown.push(t);
				left -= Buffer.byteLength(whole);
			}
			const rest = hits.slice(shown.length).map((t) => t.name);
			const lines: string[] = [];
			if (rest.length) {
				let names = "";
				let listed = 0;
				for (const n of rest) {
					if (names.length + n.length + 2 > MAX_NAMES) break;
					names += `${names ? ", " : ""}${n}`;
					listed++;
				}
				lines.push(`${rest.length} more matched, without schemas (search for one by name to see its schema): ${names}${listed < rest.length ? ", and others" : ""}.`);
			}
			if (!hits.length && tools.length) lines.push("Nothing matched; try other words, or an empty query.");
			if (!tools.length && !down.length) lines.push("Your entries give no tools now.");
			return text([...down, `[${shown.map((t) => JSON.stringify(t)).join(",\n")}]`, ...lines].join("\n"));
		},
	}) as ToolRegistration;

	const call = defineTool({
		name: MCP_CALL,
		description: `Run one of your MCP tools. tool is the name mcp_search gave, as server/tool; arguments follow its JSON schema. A tool that needs ${env.house.owner.name}'s approval makes a card and does not run until it is approved.`,
		parameters: obj({ tool: str({ description: "The tool, as server/tool." }), arguments: opt(map(anyValue(), { description: "The tool's arguments, as an object." })) }),
		// Effects unknown, like every MCP tool: a crash mid-call reports the call as interrupted, never runs it again.
		replay: "unsafe",
		execute: async (args, api, context) => {
			const inner = env.mcp?.unwrap(await entriesOf(api, context), args as { tool?: unknown; arguments?: unknown }) ?? { refused: "MCP is not set up." };
			if ("refused" in inner) return { output: [{ type: "text", text: inner.refused }], isError: true };
			return inner.reg.execute(inner.args, api, context);
		},
	}) as ToolRegistration;

	return { search, call };
}
