// The web page as the tests read it as text: the shell, the styles and the page's source in web/. Only what cannot be a behaviour test reads the page this way: a stylesheet rule, a word that must not be there, a marker-to-marker slice of one file.
import fs from "node:fs";

export const uiFile = (rel: string): string => fs.readFileSync(new URL(`../ui/${rel}`, import.meta.url), "utf8");

/** The stylesheets in ui/css the shell names, and the script it loads (the bundle, ui/app/app.js, built from web/). */
export function uiParts(): { css: string[]; js: string[] } {
	const shell = uiFile("index.html");
	const css = [...shell.matchAll(/<link rel="stylesheet" href="\/ui\/(css\/[\w-]+\.css)">/g)].map((m) => m[1]);
	const js = [...shell.matchAll(/<script type="module" src="\/ui\/(app\/[\w-]+\.js)"><\/script>/g)].map((m) => m[1]);
	return { css, js };
}

/** The styles: the files joined, or the inline <style> while the shell has none. */
export function uiCss(): string {
	const { css } = uiParts();
	if (css.length) return css.map(uiFile).join("\n");
	const shell = uiFile("index.html");
	return shell.slice(shell.indexOf("<style>") + 7, shell.indexOf("</style>"));
}

/** The React code of the page (web/, its tests left out), each file's text. */
export function webSources(): { file: string; text: string }[] {
	const dir = new URL("../web/", import.meta.url);
	if (!fs.existsSync(dir)) return [];
	return (fs.readdirSync(dir, { recursive: true }) as string[])
		.filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !f.startsWith("test/") && !f.includes("node_modules") && !f.endsWith("vite.config.ts"))
		.sort()
		.map((f) => ({ file: "web/" + f, text: fs.readFileSync(new URL(f, dir), "utf8") }));
}

/** The shell, then the styles, then the page's source (web/, not the built bundle): what a test that greps "the page" for a word, or for a word that must be absent, reads. A test of what the page does runs it instead (web/test/page.ts, test/ui-dom.ts). */
export function uiSource(): string {
	const { css } = uiParts();
	return [uiFile("index.html"), css.length ? uiCss() : "", webSources().map((w) => w.text).join("\n")].join("\n");
}

/** The text of `src` from the first `from` to the next `to` after it. A moved or renamed marker fails here instead of leaving an empty slice for a negative assertion to pass on. */
export function between(src: string, from: string, to: string): string {
	const a = src.indexOf(from);
	if (a < 0) throw new Error(`the page no longer has the marker ${JSON.stringify(from)}`);
	const b = src.indexOf(to, a + from.length);
	if (b < 0) throw new Error(`the page has no marker ${JSON.stringify(to)} after ${JSON.stringify(from)}`);
	return src.slice(a, b);
}
