// The one password field of a secret: a DOM node made once per key and kept in web/lib/conn.ts secretFields until it is sent, cancelled or the
// page is left (clearSecretFields on pagehide empties every one). React never holds its value: the field is not controlled, it is placed as a
// node of its own, and its value is read only when it is sent. No draft, storage or log ever sees it.
import { useLayoutEffect, useRef } from "react";
import { secretFields } from "../lib/index.ts";

/** The field for a key: made once, off the autofill lists, in no form, with no length limit of its own. */
export function secretField(label: string, key: string, onEnter?: (el: HTMLInputElement) => void): HTMLInputElement {
	let el = secretFields.get(key);
	if (!el) {
		el = document.createElement("input");
		el.type = "password";
		el.className = "del-in secret-input";
		el.autocomplete = "off";
		for (const [k, v] of Object.entries({ autocapitalize: "off", spellcheck: "false", "data-1p-ignore": "", "data-lpignore": "true", "data-key": "secret:" + key, "aria-label": label })) el.setAttribute(k, v);
		if (onEnter) {
			const field = el;
			field.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(field); } });
		}
		secretFields.set(key, el);
	}
	return el;
}

/** Empties a field and forgets it: nothing typed in it reaches the next form or a different sign-in. */
export function dropSecret(key: string) {
	const el = secretFields.get(key);
	if (el) el.value = "";
	secretFields.delete(key);
}

/** Places a secret field where React says, as the same node across every draw, so its value, focus and caret stay. */
export function SecretField({ label, k, onEnter }: { label: string; k: string; onEnter?: (el: HTMLInputElement) => void }) {
	const host = useRef<HTMLSpanElement>(null);
	const el = secretField(label, k, onEnter);
	useLayoutEffect(() => {
		const h = host.current!;
		if (h.firstChild !== el) h.replaceChildren(el);
	});
	return <span ref={host} style={{ display: "contents" }} />;
}
