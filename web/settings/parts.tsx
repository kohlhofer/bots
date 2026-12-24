// The pieces the Settings cards are made of: a card, its head, a labelled row, the small texts, the state a component reads after an await, and the page's POST.
import { useReducer, useRef, type ReactNode } from "react";
import { api } from "../lib/index.ts";
import { render } from "../ui/rerender.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const post = (path: string, body: object) => api(path, { method: "POST", body: JSON.stringify(body) }) as Promise<any>;

export const Sub = ({ children, tone }: { children: ReactNode; tone?: string }) => <span className={"sub" + (tone ? " tone-" + tone : "")}>{children}</span>;
export const Mono = ({ children }: { children: ReactNode }) => <span className="mono">{children}</span>;
export const Help = ({ children }: { children: ReactNode }) => <span className="sub">{children}</span>;
/** A labelled row: its name at the left, what it holds at the right. */
export const Row = ({ k, children }: { k: ReactNode; children?: ReactNode }) => <div className="set-row"><div className="k">{k}</div><div className="v">{children}</div></div>;
/** A section's head inside a card: the first one is the card's own title. */
export const Head = ({ title, aside }: { title: string; aside?: ReactNode }) => <div className="set-card-h"><h2>{title}</h2>{aside || null}</div>;
/** A titled card, its parts as children; nothing at all when it has none. */
export const CardOf = ({ label, children }: { label: string; children: ReactNode }) => <section className="set-card" aria-label={label}>{children}</section>;
export const plural = (n: number, w: string) => n + " " + w + (n === 1 ? "" : "s");
export const list = (names: string[]) => (names.length < 3 ? names.join(" and ") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);
export const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
export const fieldKey = (k: string) => "settings:" + k;

// A change of the page's state draws the page once more after it, as redraw() does for every page, so the shell around it (the
// pane's marks, the title count) and this page agree; changes made together are drawn once.
let redrawQueued = false;
const redraw = () => {
	if (redrawQueued) return;
	redrawQueued = true;
	queueMicrotask(() => { redrawQueued = false; render(); });
};

/** State a component keeps across renders and reads after an await: set merges a patch and draws again; ref.current is always the latest. */
export function useStore<T extends object>(init: () => T): [T, (patch: Partial<T> | ((s: T) => Partial<T>)) => void, { current: T }] {
	const ref = useRef<T | null>(null);
	if (!ref.current) ref.current = init();
	const [, bump] = useReducer((n: number) => n + 1, 0);
	const set = useRef((patch: Partial<T> | ((s: T) => Partial<T>)) => {
		ref.current = { ...ref.current!, ...(typeof patch === "function" ? patch(ref.current!) : patch) };
		bump();
		redraw();
	}).current;
	return [ref.current, set, ref as { current: T }];
}
