// A local https site for the opt-in real-container tests (test/browser-real.test.ts): static pages from this folder, a few made
// on the fly (the very large ones), and a record of every request it receives, so a test can say "the server saw no POST".
// The certificate is self-signed and made at test time with the system's openssl; the tests have the browser ignore certificate
// errors through DevTools after the first, failed, load (no change to the guest). No dependency; nothing here outlives the test
// process, and `close()` ends the server and removes the certificate.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";

export type Hit = { method: string; path: string; body: string; /** The host the request was for (the second name a test sends a form to is other.test), and the query. */ host: string; query: string };
export type Site = { port: number; hits: Hit[]; posts(): Hit[]; close(): Promise<void> };

const DIR = path.dirname(new URL(import.meta.url).pathname);

const page = (title: string, body: string) => `<!doctype html><meta charset=utf-8><title>${title}</title>${body}`;
const num = (q: URLSearchParams, k: string, d: number) => Math.min(Math.max(0, Number(q.get(k) ?? d) || 0), 50_000_000);
const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Pages built per request: what is too large to keep as a file. */
const made: Record<string, (q: URLSearchParams) => string> = {
	// 16,000 list items: over the limit (12,000) where the snapshot stops asking for the accessibility tree and walks the page.
	"/many": () => page("Many elements", `<h1>Many elements</h1><a href="/plain" id=plain>Plain link</a><ul>${"<li>row</li>".repeat(16_000)}</ul>`),
	// One text node of about 10 MB in a page of a handful of elements: over the budget of text the tree may carry.
	"/bigtext": () => page("Big text", `<h1>Big text</h1><a href="/plain" id=plain>Plain link</a><p>${"lorem ipsum dolor sit amet ".repeat(400_000).slice(0, 10_000_000)}</p>`),
	// A form with a submit button and a drop-down whose change handler submits it (`requestSubmit`, after `delay` ms): a choice that route() reads as a step that only prepares, and that natively sends. Query: `method` (post or get), `target` (the form's target), `action` (its address).
	"/select-submit": (q) =>
		page(
			"Select submit",
			`<h1>Select submit</h1><form id=f method="${escape(q.get("method") ?? "post")}" action="${escape(q.get("action") ?? "/confirm")}"${q.get("target") ? ` target="${escape(q.get("target")!)}"` : ""}><label>Party <select id=party name=party><option>1 guest<option>2 guests</select></label> <button type=submit>Book</button></form><script>document.getElementById("party").addEventListener("change", function () { var f = this.form; var go = function () { f.requestSubmit(); }; var d = ${num(q, "delay", 0)}; if (d) setTimeout(go, d); else go(); });</script>`,
		),
	// A form to the address `action` (method `method`, default post), with one field and a button: the page of the redirect tests.
	"/form": (q) => page("Form", `<h1>Form</h1><form id=f method="${escape(q.get("method") ?? "post")}" action="${escape(q.get("action") ?? "/confirm")}"><p><label>Name <input id=name name=name type=text></label></p><button id=go type=submit>Go</button></form>`),
	// What the accessibility tree carries besides elements and their text (the pages of the size guard's measurement; `n` and `count` size them).
	// One attribute of n characters (`chr=euro`: of three bytes in UTF-8 each).
	"/ax-desc": (q) => page("ax desc", `<h1>Desc</h1><a href="/plain" id=plain>Plain link</a><div aria-description="${(q.get("chr") === "euro" ? "\u20ac" : "A").repeat(num(q, "n", 1000))}">x</div>`),
	// `count` inputs whose value is `size` characters.
	"/ax-values": (q) => page("ax values", `<h1>Values</h1><a href="/plain" id=plain>Plain link</a>${`<input value="${"v".repeat(num(q, "size", 1000))}">`.repeat(num(q, "count", 10))}`),
	// n text nodes of one character each, in one paragraph (`blank`: of one space each; `ul`: n list items with a space of their own between them, as a pretty-printed page has).
	"/ax-textnodes": (q) =>
		q.get("ul")
			? page("ax text nodes", `<h1>Text nodes</h1><a href="/plain" id=plain>Plain link</a><ul>${"<li>i</li>\n".repeat(num(q, "n", 1000))}</ul>`)
			: page("ax text nodes", `<h1>Text nodes</h1><a href="/plain" id=plain>Plain link</a><p id=p></p><script>const p = document.getElementById("p"); for (let i = 0; i < ${num(q, "n", 1000)}; i++) p.appendChild(document.createTextNode(${q.get("blank") ? '" "' : 'i % 7 ? "x" : " "'}));</script>`),
	// A paragraph of n characters (a text node), a button named by an aria-label of n characters, and an element whose title is n characters.
	"/ax-text": (q) => page("ax text", `<h1>Text</h1><a href="/plain" id=plain>Plain link</a><p>${"t".repeat(num(q, "n", 1000))}</p>`),
	"/ax-label": (q) => page("ax label", `<h1>Label</h1><a href="/plain" id=plain>Plain link</a><button aria-label="${"b".repeat(num(q, "n", 1000))}">b</button>`),
	"/ax-title": (q) => page("ax title", `<h1>Title</h1><a href="/plain" id=plain>Plain link</a><div title="${"i".repeat(num(q, "n", 1000))}" tabindex=0>d</div>`),
	// The same with a character of three bytes in UTF-8.
	"/ax-text3": (q) => page("ax text3", `<h1>Text3</h1><a href="/plain" id=plain>Plain link</a><p>${"\u20ac".repeat(num(q, "n", 1000))}</p>`),
	// n elements of one tag, each with a short text where the tag takes one (the per-element cost of the tree, by tag).
	"/ax-elems": (q) => {
		const n = num(q, "n", 1000);
		const t = q.get("tag") ?? "span";
		const one = { li: "<li>i</li>", td: "<td>c</td>", option: "<option>o</option>", button: "<button>b</button>", input: "<input>", img: '<img alt="a" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">', a: '<a href="/plain">l</a>', label: "<label>l</label>", empty: "<div></div>", h3: "<h3>h</h3>", tr: "<tr><td>c</td></tr>", date: "<input type=date>", time: "<input type=time>", "datetime-local": "<input type=datetime-local>", file: "<input type=file>", range: "<input type=range>", number: "<input type=number>", select3: "<select><option>a<option>b<option>c</select>", video: "<video controls></video>", audio: "<audio controls></audio>", details: "<details><summary>s</summary>d</details>", month: "<input type=month>", week: "<input type=week>", color: "<input type=color>", meter: "<meter value=1></meter>", progress: "<progress value=1></progress>", textarea: "<textarea>t</textarea>", table: "<table><tr><td>a<td>b<td>c</table>" }[t] ?? `<${t}>x</${t}>`;
		const body = t === "li" ? `<ul>${one.repeat(n)}</ul>` : t === "td" || t === "tr" ? `<table>${t === "td" ? "<tr>" : ""}${one.repeat(n)}${t === "td" ? "</tr>" : ""}</table>` : t === "option" ? `<select>${one.repeat(n)}</select>` : one.repeat(n);
		return page("ax elems", `<h1>Elements</h1><a href="/plain" id=plain>Plain link</a>${body}`);
	},
	// A string of n characters that only the page's style sheet holds (generated content).
	"/ax-css": (q) => page("ax css", `<style>p::before { content: "${"c".repeat(num(q, "n", 1000))}"; }</style><h1>Css</h1><a href="/plain" id=plain>Plain link</a><p>x</p>`),
	// n elements that carry about 20 short ARIA states each (every one is a property of the node in the tree).
	"/ax-aria": (q) => page("ax aria", `<h1>Aria</h1><a href="/plain" id=plain>Plain link</a>${'<div role=checkbox tabindex=0 aria-checked=true aria-disabled=false aria-expanded=false aria-pressed=false aria-selected=false aria-required=true aria-readonly=false aria-invalid=false aria-busy=false aria-live=polite aria-atomic=true aria-haspopup=menu aria-multiline=false aria-multiselectable=false aria-orientation=horizontal aria-sort=none aria-level=2 aria-posinset=1 aria-setsize=3>x</div>'.repeat(num(q, "n", 100))}`),
	// n elements that each own the same `ids` elements by aria-owns, aria-controls and aria-flowto.
	"/ax-owns": (q) => {
		const ids = Array.from({ length: num(q, "ids", 100) }, (_, i) => `i${i}`).join(" ");
		return page("ax owns", `<h1>Owns</h1><a href="/plain" id=plain>Plain link</a>${Array.from({ length: num(q, "ids", 100) }, (_, i) => `<span id=i${i}>x</span>`).join("")}${`<div aria-owns="${ids}" aria-controls="${ids}" aria-flowto="${ids}" aria-describedby="${ids}" tabindex=0>o</div>`.repeat(num(q, "n", 10))}`);
	},
	// The three ARIA strings of a widget, n characters each.
	"/ax-valuetext": (q) => page("ax valuetext", `<h1>Valuetext</h1><a href="/plain" id=plain>Plain link</a><div role=slider tabindex=0 aria-valuenow=1 aria-valuetext="${"t".repeat(num(q, "n", 1000))}" aria-roledescription="${"r".repeat(num(q, "n", 1000))}" aria-placeholder="${"p".repeat(num(q, "n", 1000))}">s</div>`),
	// `count` links whose address is `size` characters.
	"/ax-hrefs": (q) => page("ax hrefs", `<h1>Hrefs</h1><a href="/plain" id=plain>Plain link</a>${Array.from({ length: num(q, "count", 10) }, (_, i) => `<a href="/p?${i}=${"h".repeat(num(q, "size", 1000))}">link ${i}</a>`).join("")}`),
	// A target named by its own aria-label of `size` characters, and `count` inputs that are labelled by it.
	"/ax-labelledby": (q) => page("ax labelledby", `<h1>Labelledby</h1><a href="/plain" id=plain>Plain link</a><div id=t aria-label="${"L".repeat(num(q, "size", 1000))}"></div>${'<input aria-labelledby=t>'.repeat(num(q, "count", 5))}`),
};

export async function startSite(): Promise<Site> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-site-"));
	execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=fixture.test", "-days", "1", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem")], { stdio: "ignore", timeout: 30_000 });
	const hits: Hit[] = [];
	let port = 0;
	const server = https.createServer({ key: fs.readFileSync(path.join(dir, "k.pem")), cert: fs.readFileSync(path.join(dir, "c.pem")) }, (req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.length < 64 && chunks.push(c));
		req.on("end", () => {
			const url = new URL(req.url ?? "/", "https://fixture.test");
			const body = Buffer.concat(chunks).toString("utf8").slice(0, 10_000);
			hits.push({ method: req.method ?? "GET", path: url.pathname, body, host: String(req.headers.host ?? ""), query: url.search });
			const send = (status: number, type: string, text: string, extra: Record<string, string> = {}) => (res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra }), res.end(text));
			if (url.pathname === "/confirm") return send(200, "text/html", page("Booking confirmed", `<h1>Booking confirmed</h1><p id=got>${escape(req.method ?? "")} ${escape(body)}</p><a href="/plain">Plain page</a>`));
			// A confirmation that takes 1.5 s: the page is still waiting for it when it asks to send the form again.
			if (url.pathname === "/slowconfirm") return void setTimeout(() => send(200, "text/html", page("Booking confirmed", `<h1>Booking confirmed</h1><p id=got>${escape(req.method ?? "")} ${escape(body)}</p>`)), 1500);
			// A GET that answers 302: the hop of a redirect, which carries no reason of its own.
			if (url.pathname === "/hop302") return send(302, "text/plain", "", { location: "/plain" });
			if (url.pathname === "/post307") return send(307, "text/plain", "", { location: "/confirm" });
			// A POST answered with a 307 to another site (the fields would go there again) and with a 303 to its confirmation page (a GET, no fields).
			if (url.pathname === "/post307x") return send(307, "text/plain", "", { location: `https://other.test:${port}/confirm` });
			if (url.pathname === "/post303") return send(303, "text/plain", "", { location: "/confirm" });
			// A service worker that forwards every request it sees (the case where a navigation POST does not pause unless the worker is bypassed).
			if (url.pathname === "/sw-forward.js") return send(200, "text/javascript", `self.addEventListener("install", () => self.skipWaiting()); self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim())); self.addEventListener("fetch", (e) => e.respondWith(fetch(e.request)));`, { "service-worker-allowed": "/" });
			if (url.pathname === "/file.bin") return send(200, "application/octet-stream", "not a page", { "content-disposition": 'attachment; filename="menu.bin"' });
			if (made[url.pathname]) return send(200, "text/html", made[url.pathname](url.searchParams));
			const name = url.pathname === "/" ? "index" : url.pathname.slice(1);
			const file = /^[a-z0-9-]{1,40}$/.test(name) ? path.join(DIR, `${name}.html`) : "";
			if (file && fs.existsSync(file) && req.method === "GET") return send(200, "text/html", fs.readFileSync(file, "utf8"));
			send(404, "text/plain", "not found");
		});
	});
	server.on("tlsClientError", () => {});
	const sockets = new Set<Duplex>();
	server.on("connection", (s) => (sockets.add(s), s.on("close", () => sockets.delete(s))));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as net.AddressInfo).port;
	return {
		port,
		hits,
		posts: () => hits.filter((h) => h.method === "POST"),
		close: async () => {
			for (const s of sockets) s.destroy();
			await new Promise<void>((r) => server.close(() => r()));
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}
