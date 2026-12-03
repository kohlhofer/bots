// A line across the thread or a transcript with words in it, and the one a compaction leaves, with its summary a tap away.
import type { ReactNode } from "react";
import { expanded, type Compaction } from "../lib/index.ts";
import { Markdown } from "./Markdown.tsx";
import { render } from "./rerender.ts";
import { Time } from "./Time.tsx";

export const Divider = ({ children }: { children: ReactNode }) => <div className="divider" role="separator"><span>{children}</span></div>;

export function CompactionItem({ c }: { c: Pick<Compaction, "entry" | "reason" | "summary"> & { at: string | null } }) {
	const key = "sum:" + c.entry;
	const open = expanded.has(key);
	return (
		<>
			<Divider>
				{c.reason === "manual" ? "Compacted" : "Compacted to fit"}{" · "}{c.at ? <Time at={c.at} /> : null}{" · "}
				<button className="link" aria-expanded={open ? "true" : "false"} onClick={() => { if (open) expanded.delete(key); else expanded.add(key); render(); }}>{open ? "hide summary" : "show summary"}</button>
			</Divider>
			{open ? <div className="divider-summary"><Markdown text={c.summary || "(no summary)"} /></div> : null}
		</>
	);
}
