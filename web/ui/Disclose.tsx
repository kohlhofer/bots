// A <details> whose open state survives the page being drawn again, by key (`opened` in web/state/ui.ts, kept across draws).
import type { ReactNode } from "react";
import { opened } from "../lib/index.ts";

export function Disclose({ k, className, summary, children }: { k: string; className?: string; summary: ReactNode; children?: ReactNode }) {
	return (
		<details className={className || undefined} open={opened.has(k)} onToggle={(e) => { if (e.currentTarget.open) opened.add(k); else opened.delete(k); }}>
			<summary>{summary}</summary>
			{children}
		</details>
	);
}
