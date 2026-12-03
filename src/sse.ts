// One frame to one client of the event stream (GET /api/events), and the limit on what a client that does not read may hold.
//
// run.live carries the whole answer so far every 250 ms, so a page that stopped reading (a laptop asleep, a tab in the background on a
// slow link) would hold an ever larger copy of every answer in this process's memory. A client whose unsent bytes pass SSE_MAX_BUFFERED
// is dropped instead: its page reconnects (web/lib/events.ts retries a stream that ends) and reloads what it shows.

/** What a client may hold unsent before it is dropped. */
export const SSE_MAX_BUFFERED = 1024 * 1024;

export type SseRes = { readonly writableLength: number; readonly destroyed: boolean; write(chunk: string): boolean; destroy(): void };

/** Writes `frame` to `res`; false, and the response destroyed, when the client holds too much unsent already (or is gone). */
export function sseWrite(res: SseRes, frame: string, max = SSE_MAX_BUFFERED): boolean {
	if (res.destroyed) return false;
	if (res.writableLength > max) {
		res.destroy();
		return false;
	}
	res.write(frame);
	return true;
}
