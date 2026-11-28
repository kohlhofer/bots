// The event bus the web UI's SSE stream reads, in the Rust daemon's shape:
// {source: "bots", type, persona, run, data}.
import { EventEmitter } from "node:events";

export type BotsEvent = { source: "bots"; type: string; persona: string | null; run: string | null; data: unknown };

/**
 * Past this many subscribers Node warns once (MaxListenersExceededWarning, in the log): each page's event stream is one and a plugin's
 * service may add one, so this many means streams that did not end. Nothing is refused: a page past it still gets its events.
 */
export const BUS_SUBSCRIBERS_WARN = 64;

export class Bus {
	private emitter = new EventEmitter();
	constructor() {
		this.emitter.setMaxListeners(BUS_SUBSCRIBERS_WARN);
	}
	/** How many subscribe now. */
	get subscribers(): number {
		return this.emitter.listenerCount("event");
	}
	emitBots(type: string, persona: string | null, run: string | null, data: unknown = {}): void {
		this.emitter.emit("event", { source: "bots", type, persona, run, data } satisfies BotsEvent);
	}
	subscribe(fn: (e: BotsEvent) => void): () => void {
		this.emitter.on("event", fn);
		return () => this.emitter.off("event", fn);
	}
}
