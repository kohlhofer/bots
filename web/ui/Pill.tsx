// The selection that slides: drawn as the first child of a list of places (the rail, a pane's sections, the pane's bots), it sits behind the
// entry marked `on` and glides to the next one on the spring of pages.css, stretching to its size. The entry itself then draws no
// background of its own (`.has-pill`). It is placed after every draw and when the list changes size; with no entry on, it fades out.
import { useLayoutEffect, useRef } from "react";

export function Pill() {
	const ref = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		const pill = ref.current;
		const list = pill?.parentElement;
		if (!pill || !list) return;
		list.classList.add("has-pill");
		const place = () => {
			const on = list.querySelector<HTMLElement>(":scope > a.on");
			if (!on || !on.offsetWidth) { pill.classList.remove("shown"); return; }
			// A pill that was hidden appears where it is, with no glide from where it last was.
			if (!pill.classList.contains("shown")) pill.classList.remove("glide");
			pill.style.width = on.offsetWidth + "px";
			pill.style.height = on.offsetHeight + "px";
			pill.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
			pill.classList.add("shown");
			// Glides from the next frame on, so the first placement is not animated in from the corner.
			requestAnimationFrame(() => pill.classList.add("glide"));
		};
		place();
		const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		sized?.observe(list);
		return () => sized?.disconnect();
	});
	return <span ref={ref} className="pill" aria-hidden="true" />;
}
