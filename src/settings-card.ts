// Admin asks to change a setting: a card the owner answers on the Approvals page. The card holds only the request (the settings the Settings
// page writes, their new values and why); it changes nothing. Its Stage button is the owner's own save on the Settings page, from the card
// (src/settings-write.ts POST /api/settings/card, guarded as every Settings write is), and bots.yaml is written only by Apply and restart after
// it. No persona path reaches the staged file or bots.yaml. Files are the truth: runs/proposals/settings/pending/<id>.json, answered ones in done/.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { readCardFile } from "./approval.ts";
import { readCandidate } from "./config-apply.ts";
import { parseConfig, readConfigText, type Config } from "./config.ts";
import { ulid, type House } from "./house.ts";
import { writeAtomic } from "./fsx.ts";
import { cap } from "./owner.ts";
import { ADMIN } from "./persona.ts";
import { providerFor, providers } from "./providers.ts";
import { localIso } from "./records.ts";
import { changeOps, CORE_PAGE_MODEL_KEYS, LIMITS, limitValue, type PluginField } from "./settings-fields.ts";
import { escapeControls, hasHidden } from "./text.ts";
import { dropAnswered } from "./pending-cards.ts";
import type { CardKind } from "./cards.ts";

export const MAX_PENDING_SETTINGS = 3;
const MAX_TEXT = 500;

type Value = string | number | boolean | null;
/** One change as the card shows it: the setting, its label, what it is in the file now and what it would be. */
export type SettingLine = { key: string; label: string; from: Value; to: Value };

export type SettingsCard = {
	id: string;
	/** Who asked: the admin. */
	persona: string;
	run: string;
	/** For POST /api/settings/change: the owner's name, the limits, the plugins' settings. */
	set: Record<string, Value>;
	/** For POST /api/settings/model: keys of the default model's entry. */
	model: Record<string, Value>;
	lines: SettingLine[];
	/** What the owner should know before staging it: a server the house's key would go to. */
	warnings: string[];
	why: string;
	/** What the owner stages, and sends back. */
	hash: string;
	asked_at: string;
	decision?: string;
	decided_at?: string;
	note?: string;
};

const isStr = (v: unknown): v is string => typeof v === "string";
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export function isSettingsCard(c: unknown): c is SettingsCard {
	if (!isMap(c)) return false;
	return ["id", "persona", "run", "why", "hash", "asked_at"].every((k) => isStr(c[k])) && isMap(c.set) && isMap(c.model) && Array.isArray(c.lines) && Array.isArray(c.warnings);
}

const dirs = (house: House) => ({ pending: path.join(house.runsDir(), "proposals", "settings", "pending"), done: path.join(house.runsDir(), "proposals", "settings", "done") });
type Hashed = Pick<SettingsCard, "set" | "model" | "lines" | "warnings" | "why" | "persona" | "run" | "asked_at">;
/** Everything the card shows, hashed: an edit of any of it after the owner looked makes Stage a 409. */
export const settingsCardHash = (c: Hashed) => createHash("sha256").update(JSON.stringify(["settings-card/1", c.set, c.model, c.lines, c.warnings, c.why, c.persona, c.run, c.asked_at])).digest("hex");

function readDir(dir: string): SettingsCard[] {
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
			const c = readCardFile(path.join(dir, n), n.slice(0, -5), isSettingsCard, "a settings card");
			return c ? [c] : [];
		});
}

/** Pending cards. done/ is authoritative: a pending file left beside its answer is removed. */
export function readPendingSettings(house: House): SettingsCard[] {
	const d = dirs(house);
	return dropAnswered(readDir(d.pending), d);
}

export function readSettingsCard(house: House, id: string): { card: SettingsCard; done: boolean } | undefined {
	for (const [dir, done] of [
		[dirs(house).done, true],
		[dirs(house).pending, false],
	] as const) {
		const card = readCardFile(path.join(dir, `${id}.json`), id, isSettingsCard, "a settings card");
		if (card) return { card, done };
	}
	return undefined;
}

/** What the settings are now, as the Settings page would show them: bots.yaml with any staged change on top, and the fields the page writes. */
export type SettingsNow = {
	/** The text the next start reads: the staged candidate, else bots.yaml. */
	text: string;
	staged: boolean;
	config?: Config;
	error?: string;
	/** The plugin settings the page writes now, offered ones among them. */
	fields: PluginField[];
	/** Plugins whose block is absent: the page shows them off. */
	off: Set<string>;
	personas: string[];
};

export type SettingsCardEnv = {
	house: House;
	now(): number;
	log(line: string): void;
	/** The plugin settings the page writes and which plugins are off, read at each call. */
	view(): Promise<{ fields: PluginField[]; off: Set<string>; personas: string[] }>;
	added?(c: SettingsCard): void;
};

/** Reads the settings as the next start would (the staged file when there is one). */
export async function settingsNow(env: SettingsCardEnv): Promise<SettingsNow> {
	const v = await env.view();
	const cand = readCandidate(env.house.root);
	let text = "";
	try {
		text = cand ? cand.text : readConfigText(env.house.root);
	} catch (err) {
		return { text, staged: !!cand, error: (err as Error).message, ...v };
	}
	try {
		return { text, staged: !!cand, config: parseConfig(text, env.house.root, process.env), ...v };
	} catch (err) {
		return { text, staged: !!cand, error: (err as Error).message.split("\n")[0], ...v };
	}
}

/** The keys of the default model's entry a card may change: the core's, and the fields its provider declares. Never its kind. */
function modelKeys(cfg: Config | undefined): string[] {
	const p = cfg?.model ? providerFor(cfg.model.kind) : providers()[0];
	return [...new Set([...(p?.fields ?? []).map((f) => f.key), ...CORE_PAGE_MODEL_KEYS])];
}

/** A value as the file holds it now, for `from` on a card. */
function current(now: SettingsNow, key: string): Value {
	const cfg = now.config;
	if (!cfg) return null;
	if (key === "owner.name") {
		try {
			const raw = YAML.parse(now.text) as { owner?: { name?: unknown } } | null;
			return typeof raw?.owner?.name === "string" ? raw.owner.name : null;
		} catch {
			return null;
		}
	}
	if (LIMITS.some((l) => l.key === key)) return limitValue(cfg, key);
	if (key.startsWith("model.")) {
		const k = key.slice(6);
		const m = cfg.model;
		if (!m) return null;
		const p = providerFor(m.kind);
		// The endpoint as src/settings-write.ts endpointOf gives it to the provider.
		const endpoint = { api: m.api, baseUrl: m.baseUrl, ...(m.keyFile ? { keyFile: m.keyFile } : {}), compat: m.compat, label: m.provider, ...(m.catalog ? { catalog: m.catalog } : {}), ...(m.signIn ? { signIn: true } : {}) };
		const values: Record<string, unknown> = { ...(p ? p.values(endpoint as never) : {}), id: m.id, thinking: m.thinking, chat_thinking: m.chatThinking, context_window: m.contextWindow, max_tokens: m.maxTokens, images: m.images };
		const v = values[k];
		return v === undefined ? null : (v as Value);
	}
	const f = now.fields.find((x) => x.id === key);
	if (!f) return null;
	let raw: unknown;
	try {
		raw = YAML.parse(now.text);
	} catch {
		return null;
	}
	const v = f.path.reduce<unknown>((o, k) => (isMap(o) ? o[k] : undefined), raw);
	return v === undefined || isMap(v) || Array.isArray(v) ? null : (v as Value);
}

function labelOf(now: SettingsNow, key: string): string {
	if (key === "owner.name") return "Your name";
	const l = LIMITS.find((x) => x.key === key);
	if (l) return l.label;
	if (key.startsWith("model.")) {
		const k = key.slice(6);
		const words: Record<string, string> = { id: "Model", thinking: "Thinking", chat_thinking: "Thinking in chats", context_window: "Context window", max_tokens: "Longest reply", images: "Pictures", base_url: "Model server", key_file: "Model key file" };
		return words[k] ?? `Model ${k}`;
	}
	const f = now.fields.find((x) => x.id === key);
	return f ? `${cap(f.plugin)}: ${f.label}` : key;
}

const hostOf = (v: unknown) => {
	try {
		return new URL(String(v)).host;
	} catch {
		return String(v);
	}
};

/** Why a request cannot be a card, or the card's lines and warnings. */
export function settingsRequest(now: SettingsNow, req: { set: Record<string, unknown>; model: Record<string, unknown>; why: string }): string | { lines: SettingLine[]; warnings: string[] } {
	if (now.error) return `bots.yaml does not read as it is (${now.error}); ${"the owner"} fixes it by hand first`;
	if (!Object.keys(req.set).length && !Object.keys(req.model).length) return "name at least one setting to change";
	const why = req.why;
	if (!why.trim()) return "say why, in one line";
	if (why.length > MAX_TEXT || /[\r\n]/.test(why) || hasHidden(why)) return `why is one line of at most ${MAX_TEXT} characters`;
	const ops = changeOps(req.set, now.fields, now.personas);
	if (typeof ops === "string") return ops.replace(/\.$/, "");
	if (Object.keys(req.model).length && !now.config?.model) return "there is no model block to change; the owner adds the model on Settings, Model";
	const allowed = modelKeys(now.config);
	for (const [k, v] of Object.entries(req.model)) {
		if (!allowed.includes(k)) return `model.${k.slice(0, 40)} is not one the page changes; it may change ${allowed.join(", ")}`;
		if (v !== null && !["string", "number", "boolean"].includes(typeof v)) return `model.${k} must be text, a number, yes or no, or null to leave it out`;
		if (typeof v === "string" && (v.length > MAX_TEXT || /[\r\n]/.test(v) || hasHidden(v))) return `model.${k} must be one line`;
	}
	const norm = (v: unknown): Value => (typeof v === "string" ? v.trim() : (v as Value));
	const lines: SettingLine[] = [
		...Object.entries(req.set).map(([k, v]) => ({ key: k, label: labelOf(now, k), from: current(now, k), to: norm(v) })),
		...Object.entries(req.model).map(([k, v]) => ({ key: `model.${k}`, label: labelOf(now, `model.${k}`), from: current(now, `model.${k}`), to: norm(v) })),
	];
	const warnings: string[] = [];
	// A server the house's key would go to is the one change that can carry a secret off this computer: the card says so in words.
	const server = (to: Value, keyFile: Value, what: string) => {
		if (typeof to !== "string" || !to) return;
		warnings.push(`${what} would talk to ${hostOf(to)}${keyFile ? `, and send it the key in the key file ${keyFile}` : ""}. Stage it only if you know that server.`);
	};
	if (typeof req.model.base_url === "string") server(norm(req.model.base_url), (req.model.key_file !== undefined ? norm(req.model.key_file) : current(now, "model.key_file")) ?? null, "The house's model");
	else if (typeof req.model.key_file === "string") warnings.push(`The house's model would read its key from the key file ${norm(req.model.key_file)}.`);
	for (const f of now.fields.filter((x) => x.kind === "server" && typeof req.set[x.id] === "string")) {
		const kf = now.fields.find((x) => x.kind === "key_file" && x.plugin === f.plugin);
		server(norm(req.set[f.id]), kf ? (req.set[kf.id] !== undefined ? norm(req.set[kf.id]) : current(now, kf.id)) : null, cap(f.plugin));
	}
	for (const f of now.fields.filter((x) => x.kind === "key_file" && typeof req.set[x.id] === "string")) {
		const sf = now.fields.find((x) => x.kind === "server" && x.plugin === f.plugin);
		if (!sf || typeof req.set[sf.id] !== "string") warnings.push(`${cap(f.plugin)} would read its key from the key file ${norm(req.set[f.id])}${sf && current(now, sf.id) ? ` and send it to ${hostOf(current(now, sf.id))}` : ""}.`);
	}
	return { lines, warnings };
}

/** The tool: makes the card once across a crash, or says why not. Returns what the model is told. */
export async function proposeSettings(env: SettingsCardEnv, api: ToolExecutionApi, context: Context, run: string, req: { set: Record<string, unknown>; model: Record<string, unknown>; why: string }): Promise<string> {
	const owner = env.house.owner;
	const told = (id: string) =>
		`Proposed as card ${id}. Nothing has changed: ${cap(owner.name)} stages it from the card, then applies it with a restart on the Settings page. The outcome comes back as a message. End your turn now.`;
	const fixed = await api.memo<{ id: string; asked_at: string }>("settings-card", { id: `set_${ulid(env.now())}`, asked_at: localIso(env.now()) }, context);
	if (readSettingsCard(env.house, fixed.id)) return told(fixed.id);
	if (readPendingSettings(env.house).length >= MAX_PENDING_SETTINGS) return `Not proposed: ${MAX_PENDING_SETTINGS} settings cards are already waiting.`;
	const now = await settingsNow(env);
	const why = req.why.trim();
	const got = settingsRequest(now, { ...req, why });
	if (typeof got === "string") return `Not proposed: ${got}.`;
	const trim = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "string" ? v.trim() : (v as Value)])) as Record<string, Value>;
	const shown = { persona: ADMIN, run, set: trim(req.set), model: trim(req.model), lines: got.lines, warnings: got.warnings, why, asked_at: fixed.asked_at };
	const card: SettingsCard = { id: fixed.id, ...shown, hash: settingsCardHash(shown) };
	writeAtomic(path.join(dirs(env.house).pending, `${card.id}.json`), JSON.stringify(card, null, 2));
	env.log(`EVENT settings-card ${card.id} ${card.lines.map((l) => l.key).join(",")}`);
	env.added?.(card);
	return told(card.id);
}

/** Answers a card: "staged" only from the Settings route once the change is staged, "reject" from the Approvals page any time. */
export function answerSettings(
	env: { house: House; now(): number; log(line: string): void; emit(type: string, persona: string, run: string, data: unknown): void; tell(text: string, id: string): void },
	id: string,
	decision: "staged" | "reject",
	body: Record<string, unknown> = {},
): { status: number; body: unknown } {
	const found = readSettingsCard(env.house, id);
	if (!found || found.done) return { status: 404, body: { error: `no pending approval ${id}` } };
	const c = found.card;
	const note = typeof body.message === "string" && body.message.trim() ? escapeControls(body.message.trim()).slice(0, MAX_TEXT) : undefined;
	c.decision = decision === "staged" ? "approved" : "rejected";
	c.decided_at = localIso(env.now());
	if (note) c.note = note;
	const { pending, done } = dirs(env.house);
	writeAtomic(path.join(done, `${c.id}.json`), JSON.stringify(c, null, 2));
	fs.rmSync(path.join(pending, `${c.id}.json`), { force: true });
	env.emit("approval.removed", c.persona, c.run, { id: c.id });
	env.log(`EVENT settings-card-done ${c.id} ${c.decision}`);
	const who = cap(env.house.owner.name);
	const what = c.lines.map((l) => l.label).join(", ");
	env.tell(
		decision === "staged"
			? `${who} staged your settings change (${what}, card ${c.id}). It takes effect when ${env.house.owner.name} applies it and bots restarts on the Settings page; until then nothing runs differently.`
			: `${who} rejected your settings card ${c.id} (${what})${note ? `: ${note.replace(/\.+$/, "")}` : ""}.`,
		`settings-card-${c.decision}-${c.id}`,
	);
	return { status: 200, body: { ok: true } };
}

/** The card as the Approvals page draws it. */
export function settingsCardJson(c: SettingsCard, name: (id: string) => string) {
	return { kind: "settings", id: c.id, from: c.persona, from_name: name(c.persona), run: c.run, lines: c.lines, warnings: c.warnings, why: c.why, hash: c.hash, asked_at: c.asked_at };
}

/** The owner's notice that a card waits. */
export const settingsCardNotice = (c: SettingsCard, name: (id: string) => string) => `${cap(name(c.persona))} asks to change ${c.lines.map((l) => l.label).join(", ")}: ${c.why}`;

/** The settings as words, for the admin's bots_settings_read: what the page shows, never a key. */
export function settingsText(now: SettingsNow, ownerName: string): string {
	if (now.error || !now.config) return `bots.yaml does not read as it is: ${now.error ?? "unknown"}. ${cap(ownerName)} fixes it by hand.`;
	const cfg = now.config;
	const v = (x: Value) => (x === null ? "not set" : typeof x === "boolean" ? (x ? "yes" : "no") : String(x));
	const out: string[] = [now.staged ? `Settings as the next start reads them (a change is staged and waits for ${ownerName} to apply it):` : "Settings:"];
	out.push(`- owner.name (Your name): ${v(current(now, "owner.name"))}`);
	out.push("Limits:");
	for (const l of LIMITS) out.push(`- ${l.key} (${l.label}): ${limitValue(cfg, l.key) ?? "not set"}. ${l.help}`);
	out.push("Model (change with model: {...}):");
	if (!cfg.model) out.push(`- none: ${ownerName} adds it on Settings, Model`);
	else {
		const p = providerFor(cfg.model.kind);
		out.push(`- provider: ${p?.label ?? cfg.model.kind} (not changed by a card)`);
		for (const k of modelKeys(cfg)) out.push(`- ${k}: ${v(current(now, `model.${k}`))}`);
	}
	const byPlugin = new Map<string, PluginField[]>();
	for (const f of now.fields) byPlugin.set(f.plugin, [...(byPlugin.get(f.plugin) ?? []), f]);
	for (const [plugin, fs] of byPlugin) {
		out.push(`${cap(plugin)}${now.off.has(plugin) ? " (off: its block is absent; setting its required fields turns it on)" : ""}, on the ${fs[0]!.place === "model" ? "Model" : "General"} tab:`);
		for (const f of fs) out.push(`- ${f.id} (${f.label}, ${f.kind}${f.required ? ", required" : ""}${f.default !== undefined ? `, default ${String(f.default)}` : ""}): ${v(current(now, f.id))}${f.help ? `. ${f.help}` : ""}`);
	}
	out.push(`Everything else in bots.yaml is changed by hand. Propose a change with bots_settings_propose(set, model, why): set takes the dotted names above (null leaves a field out), model the model's keys. ${cap(ownerName)} stages it from a card and applies it with a restart.`);
	return out.map(escapeControls).join("\n");
}

/** The settings card as one kind of card (src/cards.ts). It is staged from the Settings page's own route (POST /api/settings/card), never approved here. */
export const settingsCardKind = (env: Parameters<typeof answerSettings>[0] & { name(id: string): string }): CardKind<SettingsCard> => ({
	kind: "settings",
	id: /^set_[0-9A-Z]{26}$/,
	pending: () => readPendingSettings(env.house),
	json: (c) => settingsCardJson(c, env.name),
	who: (c) => ({ persona: c.persona, run: c.run }),
	notice: (c) => ({ text: settingsCardNotice(c, env.name), id: `settings-card-${c.id}` }),
	answer: (id, decision, body) =>
		decision === "once" ? { status: 409, body: { error: "press Stage it on the card: a settings change is staged from your own device, then applied on the Settings page" } } : answerSettings(env, id, "reject", body),
});
