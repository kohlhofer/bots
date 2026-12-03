// Search: every persona's memory and skills, the messages, work/ and the runs' summaries; the hits and what each opens.
import { download, runLink, who, type SearchHit } from "../lib/index.ts";
import { useHouse, useSearch } from "../data/queries.ts";
import { Icon } from "../shell/Icon.tsx";

const SOURCE: Record<string, string> = { memory: "Memory", message: "Message", work: "File", run: "Run", skill: "Skill" };

/** A hit's label names personas by id ("chief's memory", "message from alex to chief"); shown with their names. */
export function hitLabel(x: SearchHit) {
	const l = String(x.label || "");
	const p = x.link && x.link.persona;
	const m = /^message from (\S+) to (\S+)([\s\S]*)$/.exec(l);
	if (x.source === "message" && m) return "message from " + who(m[1]) + " to " + who(m[2]) + m[3];
	if (x.source !== "work" && p && l.startsWith(p + "'s ")) return who(p) + l.slice(p.length);
	return l;
}

export function SearchBar({ q }: { q: string }) {
	return (
		<div className="bar">
			<div className="row">
				<div className="t">
					<h1>Search</h1>
					<div className="line">{q ? <span>{"“" + q + "” in every persona’s memory and skills, the messages, work/ and the runs’ summaries."}</span> : "Every persona’s memory and skills, the messages, work/ and the runs’ summaries."}</div>
				</div>
			</div>
		</div>
	);
}

function Hit({ x }: { x: SearchHit }) {
	const l = x.link || {};
	const body = (
		<div>
			<div className="head"><span className="src">{SOURCE[x.source] || x.source}</span><span>{hitLabel(x)}</span></div>
			<div className="snip">{x.snippet}</div>
		</div>
	);
	if (x.source === "work" && l.path) return <a className="item" href="#" onClick={(e) => download(l.path!, e)}>{body}</a>;
	const href = x.source === "run" && l.run ? runLink(l.run, l.date) : l.persona ? "#/p/" + encodeURIComponent(l.persona) : "#/feed";
	return <a className="item" href={href}>{body}</a>;
}

export function SearchMain({ q }: { q: string }) {
	useHouse(); // the names in the hits
	const found = useSearch(q);
	const s = found.ready || found.error ? { hits: found.ready ? found.data : null, error: found.error } : null;
	return (
		<main>
			<form className="search-field" role="search" onSubmit={(e) => {
				e.preventDefault();
				const v = (e.currentTarget.elements.namedItem("q") as HTMLInputElement).value.trim();
				if (v) location.hash = "#/search/" + encodeURIComponent(v);
			}}>
				<Icon name="search" size={18} />
				<input type="search" name="q" placeholder="Search memory, messages, work and runs" aria-label="Search" defaultValue={q} key={q} enterKeyHint="search" autoComplete="off" autoFocus={!q} />
			</form>
			{!q ? null : !s || (!s.hits && !s.error) ? <div className="empty">Searching…</div> : s.error ? <div className="error-line">{"The search failed: " + s.error}</div> : s.hits!.length ? <div className="list hits">{s.hits!.map((x, i) => <Hit key={i} x={x} />)}</div> : <div className="empty">Nothing found. Try other words.</div>}
		</main>
	);
}
