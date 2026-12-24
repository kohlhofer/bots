// `node src/cli.ts connection list | set <name> [slot] | delete <name> [slot]`: the owner's side of connections. Secrets are
// entered here (from a terminal with echo off, or piped with `< file`) or on the Settings page from a browser on the
// computer bots runs on (src/web-connections.ts); never from a persona. `list` shows whether each slot is set, never a value.
import { CMD } from "./cmd-name.ts";
import { CONNECTIONS_FILE, ownItemSentence, readConnections, slotsOf, type Connection, type Slot } from "./connections.ts";
import type { SecretStore } from "./keychain.ts";
import { host } from "./platform.ts";
import { secretStore } from "./secret-file.ts";
import { escapeControls } from "./text.ts";

const USAGE = `usage: ${CMD} connection list | set <name> [slot] | delete <name> [slot]   (slots: secret, client_secret, refresh_token)`;
const SLOT_NAMES: Slot[] = ["secret", "client_secret", "refresh_token"];

export type ConnectionDeps = { file?: string; store?: SecretStore; out?: (line: string) => void; err?: (line: string) => void; read?: (prompt: string) => Promise<string> };

/** A secret from the terminal with echo off, or from a pipe: the whole input without its last newline. */
export async function readSecretInput(prompt: string): Promise<string> {
	const stdin = process.stdin;
	if (!stdin.isTTY) {
		const chunks: Buffer[] = [];
		for await (const c of stdin) chunks.push(c as Buffer);
		return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
	}
	process.stderr.write(prompt);
	stdin.setRawMode(true);
	stdin.resume();
	stdin.setEncoding("utf8");
	return new Promise((resolve, reject) => {
		let v = "";
		const done = (fn: () => void) => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.removeListener("data", on);
			process.stderr.write("\n");
			fn();
		};
		const on = (chunk: string) => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") return done(() => resolve(v));
				if (ch === "\x03") return done(() => reject(new Error("cancelled")));
				if (ch === "\x7f") v = v.slice(0, -1);
				else v += ch;
			}
		};
		stdin.on("data", on);
	});
}

/** `connection <args>`: prints what happened, returns the exit code. */
export async function connectionCommand(args: string[], deps: ConnectionDeps = {}): Promise<number> {
	const out = deps.out ?? ((l) => console.log(l));
	const err = deps.err ?? ((l) => console.error(l));
	const [sub, name, slotArg, ...extra] = args;
	if (!["list", "set", "delete"].includes(sub ?? "") || extra.length || (sub === "list" && name !== undefined) || (sub !== "list" && !name)) {
		err(USAGE);
		return 2;
	}
	const cfg = readConnections(deps.file ?? CONNECTIONS_FILE);
	if (cfg.error) {
		err(cfg.error);
		return 1;
	}
	const store = deps.store ?? secretStore(host());
	try {
		if (sub === "list") {
			if (!cfg.connections.size && !cfg.invalid.size) out(`No connections in ${cfg.file}.`);
			for (const [n, c] of cfg.connections) {
				const marks = await Promise.all(slotsOf(c).map(async (s) => `${s} ${(await store.has(n, s)) ? "set" : "NOT SET"}`));
				out(`${n}  ${c.type}  ${escapeControls(c.description ?? "")}${marks.length ? `\n    ${marks.join(", ")}` : "\n    no secret"}`);
			}
			for (const [n, why] of cfg.invalid) out(`${escapeControls(n)}  INVALID: ${escapeControls(why)}`);
			return 0;
		}
		const c: Connection | undefined = cfg.connections.get(name!);
		if (!c) {
			err(`No connection ${JSON.stringify(escapeControls(name!))} in ${cfg.file}${cfg.invalid.has(name!) ? `: ${escapeControls(cfg.invalid.get(name!)!)}` : ""}.`);
			return 1;
		}
		const slots = slotsOf(c);
		if (slotArg !== undefined && !SLOT_NAMES.includes(slotArg as Slot)) {
			err(USAGE);
			return 2;
		}
		if (sub === "delete") {
			const del = slotArg ? [slotArg as Slot] : SLOT_NAMES;
			let n = 0;
			for (const s of del) if (await store.delete(name!, s)) n++;
			out(`Deleted ${n} ${n === 1 ? "item" : "items"} of ${name}.`);
			// A running runtime holds the secrets it read: a static one until the next command reads it afresh or a call is refused.
			out(`The running bots keep using ${name}'s secret from memory until the runtime restarts.`);
			return 0;
		}
		const own = ownItemSentence(c);
		if (own) {
			err(`${own}.`);
			return 2;
		}
		const slot = (slotArg as Slot | undefined) ?? (slots.length === 1 ? slots[0] : undefined);
		if (!slot || !slots.includes(slot)) {
			err(slots.length ? `${name} takes the slot ${slots.join(" or ")}: connection set ${name} <slot>` : `${name} has no secret to set.`);
			return 2;
		}
		const value = await (deps.read ?? readSecretInput)(`${name} ${slot}: `);
		await store.set(name!, slot, value);
		out(`Set ${slot} of ${name}.`);
		return 0;
	} catch (e) {
		err(`Not done: ${escapeControls(String((e as Error).message).split("\n")[0])}`);
		return 1;
	}
}
