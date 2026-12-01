// Embeddings (docs/learning.md, Search by meaning): recall's second ranking, by meaning. The core's recall finds words; this finds the same thing
// said in other words. It claims bots.yaml's `embeddings:` block, embeds every text recall indexes through an OpenAI-compatible
// `POST <base_url>/embeddings`, keeps the vectors in runs/embeddings/vectors.sqlite (one row per text, by the core's key, with the model that made
// it), and answers recall's searches by cosine similarity over the texts the asker may see (HouseHooks.recall, API 4). It is bundled
// (src/plugin.ts BUNDLED): a house whose bots.yaml has an `embeddings:` block loads it. It sees text only, never who wrote it or who may read it:
// the core keeps that and asks `allow` per key.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HouseEnv, Plugin } from "../../src/plugin-api.ts";
import { embeddingKey, parseEmbeddingsBlock, type EmbeddingSettings } from "./config.ts";

/** The most of one text sent: a chunk is far smaller, and a long one is cut rather than refused by the server. */
const TEXT_MAX = 8000;
/** How long one request may take. */
const REQUEST_MS = 120_000;
/** Waits after a failed request, doubling up to the last. */
const BACKOFF_MS = [15_000, 60_000, 300_000, 600_000];
/** Query vectors kept, by the query's text. */
const QUERY_CACHE = 64;

export type EmbedOpts = { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; backoff?: readonly number[] };
type Status = { model: string; server: string; vectors: number; queued: number; error: string | null; error_at: string | null };

function normalize(v: number[]): Float32Array {
	let n = 0;
	for (const x of v) n += x * x;
	const s = n > 0 ? 1 / Math.sqrt(n) : 0;
	return Float32Array.from(v, (x) => x * s);
}

/** The vectors, the queue of texts still to embed, and the one loop that works it off. */
export class Embedder {
	private readonly s: EmbeddingSettings;
	private readonly db: DatabaseSync;
	private readonly vectors = new Map<string, Float32Array>();
	private readonly queue = new Map<string, string>();
	private readonly queries = new Map<string, Float32Array>();
	private readonly fetch: typeof fetch;
	private readonly env: NodeJS.ProcessEnv;
	private readonly backoff: readonly number[];
	private readonly log: (line: string) => void;
	private working = false;
	private closed = false;
	private failures = 0;
	private timer: NodeJS.Timeout | undefined;
	private error: { text: string; at: string } | null = null;

	constructor(s: EmbeddingSettings, dataDir: string, log: (line: string) => void, opts: EmbedOpts = {}) {
		this.s = s;
		this.log = log;
		this.fetch = opts.fetch ?? fetch;
		this.env = opts.env ?? process.env;
		this.backoff = opts.backoff ?? BACKOFF_MS;
		this.db = new DatabaseSync(path.join(dataDir, "vectors.sqlite"));
		this.db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, model TEXT NOT NULL, v BLOB NOT NULL) STRICT;");
		// A vector of another model is of no use to this one: it is made again when its text is synced.
		for (const r of this.db.prepare("SELECT key, v FROM vectors WHERE model = ?").all(s.id) as { key: string; v: Uint8Array }[])
			this.vectors.set(r.key, new Float32Array(r.v.buffer.slice(r.v.byteOffset, r.v.byteOffset + r.v.byteLength)));
	}

	sync(added: readonly { key: string; text: string }[], removed: readonly string[]): void {
		for (const k of removed) {
			this.queue.delete(k);
			if (this.vectors.delete(k)) this.db.prepare("DELETE FROM vectors WHERE key = ?").run(k);
		}
		for (const a of added) if (!this.vectors.has(a.key)) this.queue.set(a.key, a.text);
		this.kick();
	}

	async search(query: string, limit: number, allow: (key: string) => boolean): Promise<{ key: string; score: number }[]> {
		if (!this.vectors.size) return [];
		const q = await this.queryVector(query);
		const best: { key: string; score: number }[] = [];
		for (const [key, v] of this.vectors) {
			if (v.length !== q.length || !allow(key)) continue;
			let dot = 0;
			for (let i = 0; i < q.length; i++) dot += q[i] * v[i];
			if (best.length < limit || dot > best[best.length - 1].score) {
				best.push({ key, score: dot });
				best.sort((a, b) => b.score - a.score);
				if (best.length > limit) best.pop();
			}
		}
		return best;
	}

	status(): Status {
		return { model: this.s.id, server: this.s.baseUrl, vectors: this.vectors.size, queued: this.queue.size, error: this.error?.text ?? null, error_at: this.error?.at ?? null };
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.timer);
		try {
			this.db.close();
		} catch {}
	}

	private async queryVector(query: string): Promise<Float32Array> {
		const hit = this.queries.get(query);
		if (hit) return hit;
		const [v] = await this.embed([`${this.s.queryPrefix}${query}`]);
		this.queries.set(query, v);
		if (this.queries.size > QUERY_CACHE) this.queries.delete(this.queries.keys().next().value!);
		return v;
	}

	private async embed(input: string[]): Promise<Float32Array[]> {
		const key = embeddingKey(this.s, this.env);
		const res = await this.fetch(`${this.s.baseUrl}/embeddings`, {
			method: "POST",
			headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
			body: JSON.stringify({ model: this.s.id, input: input.map((t) => t.slice(0, TEXT_MAX)) }),
			signal: AbortSignal.timeout(REQUEST_MS),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(this.s.baseUrl).host}`);
		const body = (await res.json()) as { data?: { index?: number; embedding?: unknown }[] };
		const data = Array.isArray(body.data) ? [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
		if (data.length !== input.length || data.some((d) => !Array.isArray(d.embedding) || !d.embedding.length || d.embedding.some((x) => typeof x !== "number")))
			throw new Error(`the server answered with ${data.length} vectors for ${input.length} texts`);
		return data.map((d) => normalize(d.embedding as number[]));
	}

	/** Starts the loop unless it runs or waits out a failure. */
	private kick(): void {
		if (this.working || this.closed || this.timer || !this.queue.size) return;
		this.working = true;
		void this.work().finally(() => {
			this.working = false;
		});
	}

	private async work(): Promise<void> {
		const put = this.db.prepare("INSERT OR REPLACE INTO vectors (key, model, v) VALUES (?, ?, ?)");
		const before = this.vectors.size;
		while (this.queue.size && !this.closed) {
			const batch = [...this.queue].slice(0, this.s.batch);
			let vs: Float32Array[];
			try {
				vs = await this.embed(batch.map(([, t]) => t));
			} catch (err) {
				const wait = this.backoff[Math.min(this.failures, this.backoff.length - 1)];
				if (!this.failures) this.log(`WARN embeddings: ${(err as Error).message}; ${this.queue.size} texts wait, trying again in ${Math.round(wait / 1000)} s`);
				this.failures++;
				this.error = { text: (err as Error).message, at: new Date().toISOString() };
				this.timer = setTimeout(() => {
					this.timer = undefined;
					this.kick();
				}, wait);
				this.timer.unref();
				return;
			}
			if (this.closed) return;
			if (this.failures) this.log("INFO embeddings: the server answers again");
			this.failures = 0;
			this.error = null;
			batch.forEach(([key], i) => {
				// Removed while it was being embedded: not kept.
				if (!this.queue.delete(key)) return;
				this.vectors.set(key, vs[i]);
				put.run(key, this.s.id, new Uint8Array(vs[i].buffer));
			});
		}
		if (this.vectors.size !== before) this.log(`INFO embeddings: ${this.vectors.size} texts embedded with ${this.s.id}`);
	}
}

/** Each house's embedder, by its work/ folder: house() makes it, the service's close and route use it. */
const open = new Map<string, Embedder>();

export function embeddingsPlugin(opts: EmbedOpts = {}): Plugin {
	return {
		name: "embeddings",
		description: "Search by meaning: recall also finds what was said in other words, with an embedding model of your choice.",
		api: 7,
		config: {
			key: "embeddings",
			// On the Settings page's Model tab; with no block there, filling in the model turns search by meaning on.
			place: "model",
			settings: [
				{ at: "id", label: "Embedding model", kind: "model", required: true, help: "The model's id, as its server lists it, for example Qwen3-Embedding-0.6B or nomic-embed-text." },
				{ at: "base_url", label: "Server", kind: "server", help: "An OpenAI-compatible server's address ending at /v1. Empty: the house model's server." },
				{ at: "key_file", label: "Key", kind: "key_file", help: "The file in bots' config folder that holds the server's key." },
				{ at: "query_prefix", label: "Query prefix", kind: "text", help: "Put before every search, for models that want an instruction there (Qwen3-Embedding, E5)." },
			],
			parse: (raw, ctx) => parseEmbeddingsBlock(raw, ctx.file, ctx.model),
		},
		house(e: HouseEnv) {
			if (!e.config) return undefined;
			const emb = new Embedder(e.config as EmbeddingSettings, e.dataDir, e.log, opts);
			open.get(e.work)?.close();
			open.set(e.work, emb);
			return { recall: { sync: (a, r) => emb.sync(a, r), search: (q, n, allow) => emb.search(q, n, allow) } };
		},
		start: (env) => ({
			// GET /api/plugins/embeddings/status: how far it got, for Settings and for a check by hand.
			route: (req) => {
				const emb = open.get(env.work);
				if (req.method === "GET" && req.path.replace(/^\/+/, "") === "status") return emb ? { body: emb.status() } : { status: 404, body: { error: "embeddings are off" } };
				return { status: 404, body: { error: "no such route" } };
			},
			close: () => {
				open.get(env.work)?.close();
				open.delete(env.work);
			},
		}),
	};
}

export default embeddingsPlugin();
