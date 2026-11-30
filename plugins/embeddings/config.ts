// The `embeddings:` block of bots.yaml: which embedding model recall's search by meaning uses, on which OpenAI-compatible server
// (`POST <base_url>/embeddings`). Any server that speaks that works: oMLX, LM Studio, Ollama, llama.cpp, a hosted one. Absent base_url: the house
// model's server and key, so `embeddings: {id: Qwen3-Embedding-0.6B}` is enough where the model's server also serves embeddings.
import fs from "node:fs";
import path from "node:path";

export type EmbeddingSettings = {
	/** The embedding model's id, as its server lists it. */
	id: string;
	/** The server's root, ending at /v1. */
	baseUrl: string;
	/** A file name in ~/.config/bots/ that holds the key; absent: no key is sent. */
	keyFile?: string;
	/** Put before a search's words, never before a document: some models (Qwen3-Embedding, E5) want an instruction on the query side. */
	queryPrefix: string;
	/** Texts sent in one request. */
	batch: number;
};

const KEYS = new Set(["id", "base_url", "key_file", "query_prefix", "batch"]);
const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The settings of a bots.yaml `embeddings:` block, or an error naming the file and the key. `model` is the house's model block, the default server. */
export function parseEmbeddingsBlock(raw: unknown, file: string, model: { readonly baseUrl: string; readonly keyFile?: string } | undefined): EmbeddingSettings {
	const bad = (key: string, why: string): never => {
		throw new Error(`parsing ${file}: embeddings.${key} ${why}`);
	};
	if (!isMapping(raw)) throw new Error(`parsing ${file}: embeddings must be a mapping, for example {id: Qwen3-Embedding-0.6B}`);
	for (const k of Object.keys(raw)) if (!KEYS.has(k)) throw new Error(`parsing ${file}: unknown field \`embeddings.${k}\``);
	const own = (k: string) => raw[k] !== undefined && raw[k] !== null && raw[k] !== "";
	const str = (k: string): string => (typeof raw[k] === "string" ? (raw[k] as string).trim() : bad(k, "must be text"));
	if (!own("id")) bad("id", "is required: the embedding model's id, as the server lists it at GET <base_url>/models");
	const id = str("id");
	if (!/^[^\s\p{C}]{1,200}$/u.test(id)) bad("id", "must be one word of up to 200 characters, as the server lists it");
	let baseUrl: string;
	let keyFile: string | undefined;
	if (!own("base_url")) {
		if (!model) bad("base_url", "is required when bots.yaml has no model block: the server's URL, for example http://127.0.0.1:1234/v1");
		baseUrl = model!.baseUrl;
		// The model's key goes only to the model's server.
		keyFile = model!.keyFile;
	} else {
		let url: URL;
		try {
			url = new URL(str("base_url"));
		} catch {
			return bad("base_url", "must be a URL such as http://127.0.0.1:1234/v1");
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") bad("base_url", "must start with http:// or https://");
		if (url.username || url.password) bad("base_url", "must not hold a user name or password (the key goes in key_file)");
		if (url.search || url.hash) bad("base_url", "must not have a query or a fragment");
		if (/\/(embeddings|models)\/*$/.test(url.pathname)) bad("base_url", "must be the server's root, which ends at /v1");
		baseUrl = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	}
	if (own("key_file")) {
		keyFile = str("key_file");
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyFile)) bad("key_file", "must be a file name in ~/.config/bots/, no folder");
		if (["token", "connections.json", "store.key"].includes(keyFile.toLowerCase())) bad("key_file", `must not be ${keyFile}: that file is not a model's key`);
	}
	const queryPrefix = own("query_prefix") ? (typeof raw.query_prefix === "string" ? raw.query_prefix : bad("query_prefix", "must be text")) : "";
	if (queryPrefix.length > 500) bad("query_prefix", "must be at most 500 characters");
	const batch = own("batch") ? raw.batch : 32;
	if (!Number.isInteger(batch) || (batch as number) < 1 || (batch as number) > 256) bad("batch", "must be a whole number from 1 to 256");
	return { id, baseUrl, queryPrefix, batch: batch as number, ...(keyFile ? { keyFile } : {}) };
}

/** The server's key, read when asked so a new key needs no restart. */
export function embeddingKey(s: Pick<EmbeddingSettings, "keyFile">, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (!s.keyFile) return undefined;
	try {
		return fs.readFileSync(path.join(env.HOME ?? "/", ".config", "bots", s.keyFile), "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}
