// A message's text as a little Markdown, as React elements: code, bold, italics and links inline; paragraphs, lists, tables, code blocks and
// headings as blocks (a plugin's page has a DOM copy, web/plugins/dom.ts). Text is only ever text: no HTML from a message reaches the page.
import type { ReactNode } from "react";
import { expanded } from "../lib/index.ts";
import { useRerender } from "./rerender.ts";

// A link of its own is only into this page, `[words](#/...)`, and opens in place; any other address is shown as it is and opens in a new tab.
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'")\]])|\[([^[\]\n]+)\]\((#\/[^\s()<>]*)\)/g;

export function inline(text: string): ReactNode[] {
	const out: ReactNode[] = [];
	let at = 0;
	let m: RegExpExecArray | null;
	INLINE.lastIndex = 0;
	while ((m = INLINE.exec(text))) {
		if (m.index > at) out.push(text.slice(at, m.index));
		const k = out.length;
		if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>);
		else if (m[2]) out.push(<strong key={k}>{m[2].slice(2, -2)}</strong>);
		else if (m[3]) out.push(<em key={k}>{m[3].slice(1, -1)}</em>);
		else if (m[4]) out.push(<a key={k} href={m[4]} target="_blank" rel="noopener noreferrer">{m[4]}</a>);
		else out.push(<a key={k} href={m[6]}>{m[5]}</a>);
		at = m.index + m[0].length;
	}
	if (at < text.length) out.push(text.slice(at));
	return out;
}

const cells = (r: string) => r.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());

/** The blocks of a text. */
export function blocks(text: string): ReactNode[] {
	const out: ReactNode[] = [];
	const lines = String(text || "").replace(/\s+$/, "").split("\n");
	let para: string[] = [];
	let list: { tag: "ul" | "ol"; items: string[] } | null = null;
	const key = () => out.length;
	const flushPara = () => { if (para.length) out.push(<p key={key()}>{inline(para.join("\n"))}</p>); para = []; };
	const flushList = () => {
		if (!list) return;
		const items = list.items.map((x, i) => <li key={i}>{inline(x)}</li>);
		out.push(list.tag === "ol" ? <ol key={key()}>{items}</ol> : <ul key={key()}>{items}</ul>);
		list = null;
	};
	const flush = () => { flushList(); flushPara(); };
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (/^\s*```/.test(line)) {
			flush();
			const code: string[] = [];
			while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
			out.push(<pre key={key()}><code>{code.join("\n")}</code></pre>);
			continue;
		}
		const item = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
		if (item) {
			// A paragraph before a list ends there; the list keeps going while its items do.
			if (para.length) { flushList(); flushPara(); }
			const tag = item[1] ? "ol" : "ul";
			if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
			list.items.push(item[2]);
			continue;
		}
		if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && cells(lines[i + 1]).every((c) => /^:?-+:?$/.test(c))) {
			flush();
			const head = cells(line);
			const rows: string[][] = [];
			for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
			i--;
			out.push(
				<table key={key()}>
					<thead><tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
					<tbody>{rows.map((row, r) => <tr key={r}>{head.map((_, j) => <td key={j}>{inline(row[j] ?? "")}</td>)}</tr>)}</tbody>
				</table>,
			);
			continue;
		}
		// A quote, as a callout's text is in Markdown: its lines without the marks (a quote in a quote is one quote), read as blocks of their own.
		if (/^\s*>/.test(line)) {
			flush();
			const quoted: string[] = [];
			for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quoted.push(lines[i].replace(/^\s*(?:>\s?)+/, "").replace(/^\[![\w-]+\][+-]?\s*/, ""));
			i--;
			out.push(<blockquote key={key()}>{blocks(quoted.join("\n"))}</blockquote>);
			continue;
		}
		const hd = /^\s*#{1,6}\s+(.*)$/.exec(line);
		if (hd) { flush(); out.push(<p key={key()} className="hd">{inline(hd[1])}</p>); continue; }
		if (!line.trim()) { flush(); continue; }
		flushList();
		para.push(line);
	}
	flush();
	return out;
}

export const Markdown = ({ text, className }: { text: string; className?: string }) => <div className={"md" + (className ? " " + className : "")}>{blocks(text)}</div>;

/** A long text shows its first lines; a tap shows the rest (not while selecting text, not on a link). */
export function Clamped({ id, text, lines, className }: { id: string; text: string; lines: 1 | 2 | 3; className?: string }) {
	const rerender = useRerender();
	const open = expanded.has(id);
	const long = (text || "").split("\n").length > lines || (text || "").length > lines * 90;
	const cls = "md" + (className ? " " + className : "") + (open ? "" : " clamp" + (lines === 2 ? " c2" : lines === 1 ? " c1" : "")) + (long ? " more" : "");
	const toggle = (e: React.MouseEvent) => {
		if ((e.target as Element).closest("a") || window.getSelection()?.toString()) return;
		if (open) expanded.delete(id);
		else expanded.add(id);
		rerender();
	};
	return <div className={cls} title={long && !open ? "Show all" : undefined} onClick={long ? toggle : undefined}>{blocks(text)}</div>;
}
