// A time as the page shows it: words ("4 min ago") with the full date on hover. The words move on with a minute clock that only the times
// subscribe to, so a minute passing redraws the times and nothing else.
import { useSyncExternalStore } from "react";
import { ago, fullDate } from "../lib/index.ts";

let minute = 0;
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
function subscribe(f: () => void) {
	subs.add(f);
	if (!timer) timer = setInterval(() => {
		// Not while someone is selecting text: a redraw under a selection loses it.
		if (document.hidden || window.getSelection()?.toString()) return;
		minute++;
		for (const s of subs) s();
	}, 60_000);
	return () => {
		subs.delete(f);
		if (!subs.size && timer) { clearInterval(timer); timer = null; }
	};
}

/** The minute clock: a component that shows a relative time redraws when it moves. */
export const useMinute = () => useSyncExternalStore(subscribe, () => minute);

export function Time({ at, as = ago }: { at: string; as?: (iso: string) => string }) {
	useMinute();
	return <time dateTime={at || undefined} title={fullDate(at)}>{as(at)}</time>;
}
