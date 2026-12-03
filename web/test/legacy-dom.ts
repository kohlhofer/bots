// The node fake document's reading API (test/ui-dom.ts: findAll, pageText, fire) over the real DOM of a Vitest page, so a test written
// against the legacy page moves here with its assertions as they were. A node is read through a view with the same fields: tag, attrs
// (a bare attribute is true; a field's value and a box's checked are read off the element, as the page set them), kids and text.
import { act } from "react";
import { settle } from "./page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type LNode = { tag?: string; attrs: Record<string, any>; kids: LNode[]; text?: string; el: Node; parentNode: LNode | null; open?: boolean };

const views = new WeakMap<Node, LNode>();

export function view(n: Node): LNode {
	const had = views.get(n);
	if (had) return had;
	let v: LNode;
	// Read live: React changes a text node's data in place.
	if (n.nodeType === 3) v = { get text() { return n.textContent ?? ""; }, attrs: {}, kids: [], el: n, get parentNode() { return n.parentNode ? view(n.parentNode) : null; } } as LNode;
	else {
		const el = n as Element;
		v = {
			tag: el.localName,
			el,
			get attrs() {
				const out: Record<string, any> = {};
				// class is a string even when empty, as the fake document kept className; any other bare attribute is true.
				for (const a of Array.from(el.attributes ?? [])) out[a.name] = a.value === "" && a.name !== "class" ? true : a.value;
				const f = el as HTMLInputElement;
				if (el.localName === "input" || el.localName === "textarea" || el.localName === "select") {
					out.value = f.value;
					if (f.type === "checkbox" || f.type === "radio") { if (f.checked) out.checked = true; else delete out.checked; }
					if (f.disabled) out.disabled = true;
				}
				if (el.localName === "button" && (el as HTMLButtonElement).disabled) out.disabled = true;
				return out;
			},
			get kids() { return Array.from(el.childNodes).filter((k) => k.nodeType === 1 || k.nodeType === 3).map(view); },
			get parentNode() { return el.parentNode && el.parentNode.nodeType === 1 ? view(el.parentNode) : null; },
			get open() { return (el as HTMLDetailsElement).open; },
			set open(v: boolean) { (el as HTMLDetailsElement).open = v; },
		} as LNode;
	}
	views.set(n, v);
	return v;
}

const of = (n: LNode | Node): Node => ((n as LNode).el ? (n as LNode).el : (n as Node));

/** Text nodes joined by a space, as the fake document read a page. */
export const pageText = (n: LNode | Node): string => {
	const v = view(of(n));
	return (v.text ?? "") + v.kids.map(pageText).join(" ");
};

export function findAll(root: LNode | Node, pick: (n: LNode) => boolean): LNode[] {
	const out: LNode[] = [];
	const walk = (v: LNode) => { if (pick(v)) out.push(v); for (const k of v.kids) walk(k); };
	walk(view(of(root)));
	return out;
}

const setNative = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
};

/**
 * Does what the browser does for an event the old tests fired by hand: a click clicks; input and change with a target value set the field
 * through its native setter and send the event React listens for; a box's change clicks it when it is to change; a key goes as a KeyboardEvent.
 * Then the page settles.
 */
export async function fire(n: LNode | Node, type: string, e: any = {}): Promise<void> {
	const el = of(n) as HTMLElement;
	await act(async () => {
		if (type === "click") el.click();
		else if (type === "input" || type === "change") {
			const f = el as HTMLInputElement;
			const want = e.target ?? {};
			if ((f.type === "checkbox" || f.type === "radio") && "checked" in want) { if (f.checked !== !!want.checked) f.click(); }
			// A change on a radio with nothing said is the radio being picked.
			else if (f.type === "radio") { if (!f.checked) f.click(); }
			else {
				if ("value" in want) setNative(f, String(want.value));
				el.dispatchEvent(new Event(type === "input" || el.localName !== "select" ? "input" : "change", { bubbles: true }));
				if (el.localName === "select") el.dispatchEvent(new Event("change", { bubbles: true }));
			}
		} else if (type === "keydown" || type === "keyup") el.dispatchEvent(new KeyboardEvent(type, { key: e.key, metaKey: !!e.metaKey, ctrlKey: !!e.ctrlKey, shiftKey: !!e.shiftKey, bubbles: true, cancelable: true }));
		else if (type === "submit") el.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		else el.dispatchEvent(new Event(type, { bubbles: true }));
	});
	await settle();
}
