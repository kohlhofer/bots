// What Escape closes on a React page: each open confirm, form or dialog registers its closer with a rank while it is open, and one Escape
// closes the open thing of the highest rank (the controller asks through late.js escapePage, after a dialog and the phone's menu).
import { useEffect, useRef } from "react";
import { setPageEscape } from "../lib/late.ts";

type Entry = { rank: number; close(): void; at: number };
const open = new Set<Entry>();
let count = 0;

function escape(): boolean {
	let best: Entry | null = null;
	for (const e of open) if (!best || e.rank > best.rank || (e.rank === best.rank && e.at > best.at)) best = e;
	if (!best) return false;
	best.close();
	return true;
}
(setPageEscape as (fn: () => boolean) => void)(escape);

/** While `active`, Escape may close this thing; a higher rank goes first, and of equal ranks the latest opened. */
export function useEscape(active: boolean, rank: number, close: () => void) {
	const ref = useRef(close);
	ref.current = close;
	useEffect(() => {
		if (!active) return;
		const e: Entry = { rank, close: () => ref.current(), at: ++count };
		open.add(e);
		return () => { open.delete(e); };
	}, [active, rank]);
}

export function resetForTest() { open.clear(); count = 0; }
