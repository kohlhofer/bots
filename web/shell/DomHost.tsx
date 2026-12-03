// An element a plugin's module built (with its context's h(), web/plugins/dom.ts) placed where React says, in a wrapper with no box (display: contents), so the page's CSS sees it where it was.
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function DomHost({ nodes, children }: { nodes: (Node | null)[]; children?: ReactNode }) {
	const host = useRef<HTMLDivElement>(null);
	// The React children (the banners) go into a slot that keeps its place among the hosted nodes, at the first null.
	const slot = useRef<HTMLDivElement | null>(null);
	if (!slot.current && typeof document !== "undefined") {
		slot.current = document.createElement("div");
		slot.current.style.display = "contents";
	}
	useLayoutEffect(() => {
		const el = host.current!;
		const want = nodes.map((n) => n ?? slot.current!).filter((n, i, all) => all.indexOf(n) === i);
		if (!want.includes(slot.current!)) want.push(slot.current!);
		if (want.length !== el.childNodes.length || want.some((n, i) => el.childNodes[i] !== n)) el.replaceChildren(...want);
	});
	return (
		<div ref={host} style={{ display: "contents" }}>
			{children && slot.current ? createPortal(children, slot.current) : null}
		</div>
	);
}
