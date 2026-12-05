// The page's motion that CSS alone cannot start: a page arriving after the address changed, and lines arriving in a list that is already
// on screen (a chat's new message). Both use the Web Animations API on elements React already drew, so no markup changes and nothing
// remounts. The easing is the spring pages.css names (--spring); nothing moves for a reader who asks for reduced motion (docs/ui.md).
import { useEffect, useLayoutEffect, type RefObject } from "react";

/** The spring of `--spring` in base.css: a little past the mark, then settled. */
export const SPRING = "linear(0, 0.08, 0.257, 0.462, 0.652, 0.807, 0.919, 0.993, 1.034, 1.052, 1.054, 1.047, 1.037, 1.026, 1.016, 1.008, 1.003, 0.999, 0.998, 0.997, 0.997, 0.998, 1)";

/** Whether the reader asked for reduced motion, or the page cannot animate at all (jsdom). */
export function still(): boolean {
	if (typeof window === "undefined" || typeof Element === "undefined" || typeof Element.prototype.animate !== "function") return true;
	return !window.matchMedia || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function rise(el: Element, from: number, ms: number) {
	try {
		el.animate([{ opacity: 0, transform: `translateY(${from}px)` }, { opacity: 1, transform: "none" }], { duration: ms, easing: SPRING });
	} catch { /* an engine without linear(): the line simply appears */ }
}

/** A new page settles into the sheet each time `key` (the address) changes: the sheet's `main` rises a few pixels as it fades in. */
export function usePageEnter(key: string) {
	useLayoutEffect(() => {
		if (still()) return;
		for (const el of document.querySelectorAll(".col > main")) rise(el, 8, 520);
	}, [key]);
}

/**
 * Lines added to `ref`'s element after it was first drawn rise into place: a new chat message, a card that arrives. A batch of more than
 * three at once is a new list (another chat opened, a page of history), which the page's own arrival already covers, so it does not move.
 */
export function useArrivals(ref: RefObject<HTMLElement | null>, key: string, match = "*") {
	useEffect(() => {
		const box = ref.current;
		if (!box || still() || typeof MutationObserver === "undefined") return;
		const seen = new MutationObserver((records) => {
			const added = records.flatMap((r) => [...r.addedNodes]).filter((n): n is Element => n instanceof Element && n.matches(match));
			if (added.length && added.length <= 3) for (const el of added) rise(el, 14, 560);
		});
		seen.observe(box, { childList: true });
		return () => seen.disconnect();
	}, [ref, key, match]);
}
