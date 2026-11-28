// connection_call(connection, operation, args?): one operation of an api connection, with the credential added by the
// broker (src/broker.ts), never by the persona. A fixed schema, so a grant change never rewrites the tool list. The
// beforeTool hook (index.ts) reads the call with unwrap() below, the same reading this tool runs on, so a card shows and
// hashes the arguments that would run; anything outside the persona's grants is refused the same whether or not it exists.
import { createHash } from "node:crypto";
import { defineTool, type JsonObject, type ToolRegistration } from "@earendil-works/pi-durable";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { map, obj, opt, str, unknown as anyValue } from "@earendil-works/pi-schema";
import { canonical } from "../approval.ts";
import { RunDoc } from "../docs.ts";
import type { Owner } from "../owner.ts";
import { operationSchema, paramsOf, type ApiConnection, type ConnectionsConfig, type Operation } from "../connections.ts";
import { caller, personaOf, type ToolEnv } from "./common.ts";

export const CONNECTION_CALL = "connection_call";

/** What a card is bound to: the operation's definition, the base URL it goes to and the auth that signs it. An edit makes a card stale. */
export const defHash = (c: ApiConnection, op: Operation): string => createHash("sha256").update(canonical({ base: c.base_url, headers: c.headers, auth: c.auth, op })).digest("hex");

export type Unwrapped = { connection: string; operation: string; def: ApiConnection; op: Operation; args: JsonObject; write: boolean };

/**
 * What a connection_call really asks for, or why it is refused. `grants` are the persona's `bots.connections`. A call
 * outside them reads the same whether or not the connection or operation exists. Arguments are checked and coerced against
 * the operation's own schema as the harness checks a direct call.
 */
export function unwrap(config: ConnectionsConfig, grants: Readonly<Record<string, readonly string[]>>, isWrite: (c: string, o: string) => boolean, raw: { connection?: unknown; operation?: unknown; args?: unknown }, owner: Owner): Unwrapped | { refused: string } {
	const conn = typeof raw.connection === "string" ? raw.connection : "";
	const operation = typeof raw.operation === "string" ? raw.operation : "";
	if (!grants[conn]?.includes(operation)) return { refused: `${conn || "that"}${operation ? `/${operation}` : ""} is not one of your connection operations.` };
	const def = config.connections.get(conn);
	if (!def || def.type !== "api") return { refused: `${conn} is not usable now${config.invalid.get(conn) ? ` (${config.invalid.get(conn)})` : ""}; tell ${owner.id} if this needs it.` };
	const op = def.operations[operation];
	if (!op) return { refused: `${conn}/${operation} is not one of your connection operations.` };
	const given = raw.args ?? {};
	if (typeof given !== "object" || Array.isArray(given)) return { refused: `args for ${conn}/${operation} must be an object.` };
	try {
		const reg = { name: `${conn}/${operation}`, description: "", parameters: operationSchema(op) } as unknown as ToolRegistration;
		const args = validateToolArguments(reg as never, { type: "toolCall", id: "", name: reg.name, arguments: given as JsonObject }) as JsonObject;
		return { connection: conn, operation, def, op, args, write: isWrite(conn, operation) };
	} catch (err) {
		return { refused: (err as Error).message.slice(0, 2000) };
	}
}

/** The house-guide line of each connection a persona holds, built only from persona.md and the definitions so the prompt does not depend on what is up. */
export function connectionLines(grants: Readonly<Record<string, readonly string[]>>, config: ConnectionsConfig, isWrite: (c: string, o: string) => boolean, owner: Owner): string[] {
	const lines: string[] = [];
	for (const [name, ops] of Object.entries(grants)) {
		const def = config.connections.get(name);
		if (def?.type !== "api") {
			lines.push(`Connection ${name} is not usable (${config.invalid.get(name) ?? "not defined"}); its calls fail. Say so if a task needs it.`);
			continue;
		}
		const parts = ops.map((o) => {
			const op = def.operations[o];
			if (!op) return `${o} (not defined)`;
			const sig = [...paramsOf(op), ...(op.query.length ? [`query: ${op.query.join(", ")}`] : []), ...(op.body ? ["body"] : [])];
			return `${o}(${sig.join(", ")}) ${isWrite(name, o) ? `asks ${owner.name} first` : "reads"}${op.description ? ` (${op.description})` : ""}`;
		});
		lines.push(`Connection ${name}${def.description ? ` (${def.description})` : ""}, with connection_call: ${parts.join("; ")}. Credentials stay with the house; you never see one.`);
	}
	return lines;
}

/**
 * Marks this run as one that has read third-party data through a connection: a later write needs a card even in a trusted
 * fresh run. `browsed` marks a web page too, which also stops the run from saving to memory or skills or setting a schedule.
 */
export async function taint(api: Parameters<typeof caller>[0] & { commit: (change: (tx: never) => unknown, context: Parameters<typeof caller>[1]) => Promise<unknown> }, context: Parameters<typeof caller>[1], browsed = false): Promise<void> {
	await api.commit(async (tx: { doc: (d: typeof RunDoc, c: unknown) => Promise<{ current?: { tainted?: boolean; browsed?: boolean } }> }) => {
		const doc = await tx.doc(RunDoc, api.conversationId);
		if (doc.current) {
			doc.current.tainted = true;
			if (browsed) doc.current.browsed = true;
		}
	}, context);
}

export function connectionTool(env: ToolEnv): ToolRegistration {
	return defineTool({
		name: CONNECTION_CALL,
		description:
			`Call one operation of one of your connections: a REST API ${env.house.owner.name} gave you, with its credential added for you. connection and operation are the names in your house guide; args holds the operation's path parameters by name, an optional \`query\` object of the query parameters it lists, and \`body\` when it takes one. An operation that only reads runs at once. Any other needs ${env.house.owner.name}'s approval: it makes a card and does not run until it is approved.`,
		parameters: obj({
			connection: str({ description: "The connection's name." }),
			operation: str({ description: "The operation's name." }),
			args: opt(map(anyValue(), { description: "The operation's arguments, as an object." })),
		}),
		// Effects unknown, like every outside call: a crash mid-call reports the call as interrupted, never runs it again.
		replay: "unsafe",
		execute: async (args, api, context) => {
			const c = await caller(api, context);
			const id = personaOf(c);
			const persona = id ? env.personas().personas.get(id) : undefined;
			if (!env.broker || !persona) return { output: [{ type: "text", text: "Connections are not set up." }], isError: true };
			const inner = unwrap(env.broker.config, persona.connections, env.gate.isWrite, args as { connection?: unknown; operation?: unknown; args?: unknown }, env.house.owner);
			if ("refused" in inner) return { output: [{ type: "text", text: inner.refused }], isError: true };
			const r = await env.broker.callApi(inner.connection, inner.operation, inner.args, { persona: persona.id, run: c.run?.runId, via: "tool", signal: context.abortSignal });
			// Whatever came back is outside text; the run may not write through a connection unasked from here on.
			if (c.run) await taint(api as never, context);
			return { output: [{ type: "text", text: r.text }], isError: r.isError };
		},
	}) as ToolRegistration;
}
