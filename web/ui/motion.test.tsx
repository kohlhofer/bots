// The page's motion (web/ui/motion.ts, web/ui/Pill.tsx): the pill sits behind the entry that is on and goes when none is, a line that arrives
// in an open list rises while a whole new list does not, and nothing animates for a reader who asks for reduced motion.
import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { Pill } from "./Pill.tsx";
import { useArrivals } from "./motion.ts";

afterEach(() => vi.restoreAllMocks());

function sized() {
	// jsdom lays nothing out: each entry is 100 by 30, stacked.
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
	vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) { return [...(this.parentElement?.children ?? [])].indexOf(this) * 30; });
	vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockReturnValue(0);
}

function Nav({ on }: { on: string | null }) {
	return (
		<nav>
			<Pill />
			{["a", "b", "c"].map((id) => <a key={id} href={"#/" + id} className={on === id ? "on" : ""}>{id}</a>)}
		</nav>
	);
}

test("the pill: its list draws no background of its own, the pill takes the size and place of the entry that is on, and fades with none on", () => {
	sized();
	const { container, rerender } = render(<Nav on="b" />);
	const nav = container.querySelector("nav")!;
	const pill = container.querySelector(".pill") as HTMLElement;
	expect(nav.classList.contains("has-pill")).toBe(true);
	expect(pill.getAttribute("aria-hidden")).toBe("true");
	expect(pill.classList.contains("shown")).toBe(true);
	expect([pill.style.width, pill.style.height, pill.style.transform]).toEqual(["100px", "30px", "translate(0px, 60px)"]);
	rerender(<Nav on="c" />);
	expect(pill.style.transform).toBe("translate(0px, 90px)");
	rerender(<Nav on={null} />);
	expect(pill.classList.contains("shown")).toBe(false);
});

function List({ items }: { items: string[] }) {
	const ref = useRef<HTMLDivElement>(null);
	useArrivals(ref, "k", ".msg");
	return <div ref={ref}>{items.map((i) => <div key={i} className="msg">{i}</div>)}</div>;
}

function moving(reduce: boolean) {
	const animate = vi.fn();
	Object.defineProperty(Element.prototype, "animate", { value: animate, configurable: true, writable: true });
	// jsdom has no matchMedia: the reader's setting is set here, and taken away again after.
	Object.defineProperty(window, "matchMedia", { value: (q: string) => ({ matches: reduce && q.includes("reduce"), media: q }), configurable: true, writable: true });
	return animate;
}

test("arrivals: one new line rises into place; a new list of more than three does not; reduced motion moves nothing", async () => {
	const animate = moving(false);
	try {
		const { rerender } = render(<List items={["1", "2"]} />);
		expect(animate).not.toHaveBeenCalled();
		await act(async () => { rerender(<List items={["1", "2", "3"]} />); });
		expect(animate).toHaveBeenCalledTimes(1);
		expect((animate.mock.contexts[0] as Element).textContent).toBe("3");
		await act(async () => { rerender(<List items={["1", "2", "3", "4", "5", "6", "7"]} />); });
		expect(animate, "a batch of four is a new list").toHaveBeenCalledTimes(1);
	} finally {
		delete (Element.prototype as { animate?: unknown }).animate;
		delete (window as { matchMedia?: unknown }).matchMedia;
	}
	const still = moving(true);
	try {
		const { rerender } = render(<List items={["1"]} />);
		await act(async () => { rerender(<List items={["1", "2"]} />); });
		expect(still).not.toHaveBeenCalled();
	} finally {
		delete (Element.prototype as { animate?: unknown }).animate;
		delete (window as { matchMedia?: unknown }).matchMedia;
	}
});
