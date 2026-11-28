// The browser's texts to a persona name the owner from the house: no pronoun, no Studio, no stray "Alex" in a new house.
// The checker's own prompt is not among them (test/owner-render.test.ts pins it).
import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeBody } from "../src/browser-card.ts";
import { sentences } from "../src/browser-page.ts";
import { accept, type AcceptInput } from "../src/browser-trust.ts";
import { capSentence, noteSentence, stopSentence } from "../src/browser-veto.ts";
import { FormGone } from "../src/browser.ts";
import type { Owner } from "../src/owner.ts";

const ALEX: Owner = { id: "alex", name: "Alex", named: true, why: "legacy" };
const THE_OWNER: Owner = { id: "owner", name: "the owner", named: false, why: "new" };
const SAM: Owner = { id: "owner", name: "Sam", named: true, why: "new" };

function texts(owner: Owner): Record<string, string> {
	const out: Record<string, string> = {};
	const S = sentences(owner) as Record<string, unknown>;
	for (const [k, v] of Object.entries(S)) {
		if (typeof v === "string") out[`S.${k}`] = v;
		else {
			try {
				const r = (v as (...a: unknown[]) => unknown)("x", "y", "z", "w");
				if (typeof r === "string") out[`S.${k}`] = r;
			} catch {}
		}
	}
	for (const kind of ["form", "formTab", "redirect", "tab", "unclear"] as const) {
		out[`stop.${kind}`] = stopSentence(owner, kind, "you clicked button “Book” (e9)", "POST", "https://example.com/book");
		out[`stopChecked.${kind}`] = stopSentence(owner, kind, "you clicked button “Book” (e9)", "POST", "https://example.com/book", true);
		out[`note.${kind}`] = noteSentence(owner, kind, "POST", "https://example.com/book");
	}
	out.cap = capSentence(owner);
	const gone = new FormGone("m", "The browser let the form go as it was checked");
	out["gone.sentence"] = gone.sentence(owner);
	out["gone.closed"] = gone.closed(owner);
	const c = { host: "tasca.pt", site: "tasca.pt", site_ascii: "tasca.pt", form: { fields: [{ name: "a", value: "b", hidden: false, by: "persona" }] }, allow_until: Date.parse("2026-11-20T14:10:00") };
	out.wake = wakeBody(c as never, owner);
	// A refusal phrase of the runtime's last word on a verdict.
	const base = { verdict: { kind: "allow", source: "m1", quote: "q", terms: [] }, words: { alex: [], any: true, bare: false }, effect: "form", form: "post", entered: false, signedIn: false, step: [], echo: [] };
	const r = accept(base as unknown as AcceptInput, owner);
	if (!r.run) out.accept = `${r.why} ${r.sentence ?? ""}`;
	return out;
}

for (const owner of [ALEX, THE_OWNER, SAM]) {
	test(`the browser's texts have no pronoun and no Studio, and name ${owner.name}`, () => {
		const t = texts(owner);
		assert.ok(Object.keys(t).length > 50 && t.accept, `${Object.keys(t).length} texts`);
		for (const [k, v] of Object.entries(t)) {
			assert.doesNotMatch(v, /\b(he|him|his|himself)\b/i, `${k}: ${v.slice(0, 300)}`);
			assert.doesNotMatch(v, /Studio/, k);
			assert.doesNotMatch(v, /\$\{/, k);
			assert.doesNotMatch(v, /([a-z][ \t]+|\()The owner/, `${k}: ${v.slice(0, 300)}`);
			assert.doesNotMatch(v, /^(true|false|undefined|\[object)/, k);
			assert.doesNotMatch(v, /(^|[.!?:]\s+)the owner/, `${k}: ${v.slice(0, 300)}`);
			if (owner.why === "new") assert.doesNotMatch(v, /\bAlex\b/, `${k}: ${v.slice(0, 300)}`);
		}
		assert.match(t["S.notCovered"], new RegExp(`^Not done: ${owner.name === "the owner" ? "The owner" : owner.name}'s words do not cover this step`));
		assert.match(t["S.cardSteered"], new RegExp(`Read ${owner.name}'s message, which comes next; if ${owner.name}'s words now cover the step, take it again`));
		assert.match(t["stop.form"], new RegExp(`Tell ${owner.name} with bots_send${owner.id === "alex" ? "" : " \\(to: owner\\)"}`));
		// A persona can only type the id: it is given wherever the name is not the id.
		for (const [k, v] of Object.entries(t)) {
			if (owner.id === "alex") assert.doesNotMatch(v, /\(to: /, k);
			else assert.doesNotMatch(v, /with bots_send(?! \(to: owner\))/, `${k}: ${v.slice(0, 300)}`);
		}
		assert.match(t.wake, new RegExp(`^${owner.name === "the owner" ? "The owner" : owner.name} allowed, once, a form on tasca\\.pt`));
	});
}
