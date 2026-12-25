// The page's grey text is readable: --muted and --faint have at least 4.5:1 on the backgrounds text sits on, in both schemes (WCAG 1.4.3).
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const css = fs.readFileSync(new URL("../ui/css/base.css", import.meta.url), "utf8");
const lum = (hex: string) => {
	const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test("grey text has 4.5:1 on the page and on a tinted box, light and dark", () => {
	const dark = css.indexOf("prefers-color-scheme: dark");
	assert.ok(dark > 0);
	for (const [scheme, part] of [["light", css.slice(0, dark)], ["dark", css.slice(dark)]]) {
		const v = (name: string) => { const m = new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(part); assert.ok(m, `${scheme} --${name}`); return m[1]; };
		for (const text of ["muted", "faint"]) for (const bg of ["bg", "tint"]) assert.ok(ratio(v(text), v(bg)) >= 4.5, `${scheme} --${text} on --${bg}: ${ratio(v(text), v(bg)).toFixed(2)}`);
	}
});
