// The `voice:` block of bots.yaml: the realtime voice model the web UI's Voice page talks to, and the persona its spoken requests go to.
// Absent block: voice is off and the page says so. The block is checked like the model block (src/model.ts parseModelBlock); a persona id
// that names no persona of the house is not a start failure (the config does not know the personas): the page says it (src/voice.ts).
import fs from "node:fs";
import path from "node:path";
type ModelSettings = { readonly baseUrl: string; readonly keyFile?: string };
import { PERSONA } from "../../src/house.ts";

export type VoiceSettings = {
	/** The realtime model's id, as the server lists it. */
	id: string;
	/** The server's root, ending at /v1: voice.base_url, else the model's. */
	baseUrl: string;
	/** A file name in ~/.config/bots/ that holds the key; absent: no key is sent. */
	keyFile?: string;
	/** The persona a spoken request goes to. */
	persona: string;
	/** base_url was not written: the server is the house model's, and so is its key. */
	sharesModel: boolean;
};

const KEYS = new Set(["id", "base_url", "key_file", "persona"]);

function isMapping(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The settings of a bots.yaml `voice:` block, or an error naming the file and the key (`parsing <file>: voice.<key> ...`). `model` is the house's model block, the default for base_url and key_file. */
export function parseVoiceBlock(raw: unknown, file: string, model: ModelSettings | undefined): VoiceSettings {
	const bad = (key: string, why: string): never => {
		throw new Error(`parsing ${file}: voice.${key} ${why}`);
	};
	if (!isMapping(raw)) throw new Error(`parsing ${file}: voice must be a mapping`);
	for (const k of Object.keys(raw)) if (!KEYS.has(k)) throw new Error(`parsing ${file}: unknown field \`voice.${k}\``);
	const own = (k: string) => raw[k] !== undefined && raw[k] !== null;
	const str = (k: string): string => (typeof raw[k] === "string" ? (raw[k] as string).trim() : bad(k, "must be text"));
	if (!own("id")) bad("id", "is required: the realtime model's id, as the server lists it at GET <base_url>/models");
	const id = str("id");
	if (!/^[^\s\p{C}]{1,200}$/u.test(id)) bad("id", "must be one word of up to 200 characters, as the server lists it");
	if (!own("persona")) bad("persona", "is required: the id of the persona that spoken requests go to");
	const persona = str("persona");
	if (!PERSONA.test(persona)) bad("persona", "must be a persona id: lower case letters, digits, dashes and underscores");
	let baseUrl: string;
	let keyFile: string | undefined;
	const sharesModel = !own("base_url");
	if (sharesModel) {
		if (!model) bad("base_url", "is required when bots.yaml has no model block: the server's URL, for example http://127.0.0.1:8000/v1");
		baseUrl = model!.baseUrl;
		// The model's key goes only to the model's server: a key_file of its own is the only key a voice server of its own gets.
		keyFile = own("key_file") ? undefined : model!.keyFile;
	} else {
		let url: URL;
		try {
			url = new URL(str("base_url"));
		} catch {
			return bad("base_url", "must be a URL such as http://127.0.0.1:8000/v1");
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") bad("base_url", "must start with http:// or https://");
		if (url.username || url.password) bad("base_url", "must not hold a user name or password (the key goes in key_file)");
		if (url.search || url.hash) bad("base_url", "must not have a query or a fragment");
		if (/\/(chat\/completions|models|realtime)\/*$/.test(url.pathname)) bad("base_url", "must be the server's root, which ends at /v1");
		baseUrl = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	}
	if (own("key_file")) {
		keyFile = str("key_file");
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyFile)) bad("key_file", "must be a file name in ~/.config/bots/, no folder");
		if (["token", "connections.json", "store.key"].includes(keyFile.toLowerCase())) bad("key_file", `must not be ${keyFile}: that file is not a model's key`);
	}
	return { id, baseUrl, persona, sharesModel, ...(keyFile ? { keyFile } : {}) };
}

/** The voice server's key, read when asked so a new key needs no restart; undefined when there is none. */
export function voiceKey(s: Pick<VoiceSettings, "keyFile">, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (!s.keyFile) return undefined;
	try {
		return fs.readFileSync(path.join(env.HOME ?? "/", ".config", "bots", s.keyFile), "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}
