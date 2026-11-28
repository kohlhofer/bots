// The web page as the tests read it as text: the shell, the styles and the modules, wherever the shell says they live. Only what cannot be a behaviour test reads the page this way: a stylesheet rule, a word that must not be there, a marker-to-marker slice of one file.
import fs from "node:fs";

export const uiFile = (rel: string): string => fs.readFileSync(new URL(`../ui/${rel}`, import.meta.url), "utf8");

/** The files the shell names: its stylesheets, then its modules (the preloads in order, then the module script). */
export function uiParts(): { css: string[]; js: string[] } {
	const shell = uiFile("index.html");
	const css = [...shell.matchAll(/<link rel="stylesheet" href="\/ui\/(css\/[\w-]+\.css)">/g)].map((m) => m[1]);
	const js = [...shell.matchAll(/<link rel="modulepreload" href="\/ui\/(js\/[\w-]+\.js)">/g)].map((m) => m[1]);
	const main = /<script type="module" src="\/ui\/(js\/[\w-]+\.js)"><\/script>/.exec(shell)?.[1];
	if (main && !js.includes(main)) js.push(main);
	return { css, js };
}

/** The styles: the files joined, or the inline <style> while the shell has none. */
export function uiCss(): string {
	const { css } = uiParts();
	if (css.length) return css.map(uiFile).join("\n");
	const shell = uiFile("index.html");
	return shell.slice(shell.indexOf("<style>") + 7, shell.indexOf("</style>"));
}

/** The shell, then the styles, then the modules (each only when it lives in files of its own), joined: what a test that greps "the page" for a word, or for a word that must be absent, reads. A test of what the page does imports its modules instead (test/ui-dom.ts). */
export function uiSource(): string {
	const { css, js } = uiParts();
	return [uiFile("index.html"), css.length ? uiCss() : "", js.map(uiFile).join("\n")].join("\n");
}

/** The text of `src` from the first `from` to the next `to` after it. A moved or renamed marker fails here instead of leaving an empty slice for a negative assertion to pass on. */
export function between(src: string, from: string, to: string): string {
	const a = src.indexOf(from);
	if (a < 0) throw new Error(`the page no longer has the marker ${JSON.stringify(from)}`);
	const b = src.indexOf(to, a + from.length);
	if (b < 0) throw new Error(`the page has no marker ${JSON.stringify(to)} after ${JSON.stringify(from)}`);
	return src.slice(a, b);
}
