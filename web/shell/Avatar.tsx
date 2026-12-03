// A persona's round letter in its own hue; the owner, bots and a worker are plain.
import type { CSSProperties } from "react";
import { hue, who } from "../lib/index.ts";
import { usePersonas } from "../data/queries.ts";

export function Avatar({ id, size, busy }: { id: string; size?: "sm" | "lg"; busy?: boolean }) {
	const plain = id === usePersonas().owner.id || id === "bots" || id.startsWith("worker:");
	const letter = id.startsWith("worker:") ? "w" : plain ? id.slice(0, 1) : Array.from(who(id))[0] || "";
	const cls = "av" + (size ? " " + size : "") + (plain ? " plain" : "") + (busy ? " busy" : "");
	return (
		<span className={cls} style={plain ? undefined : ({ "--h": String(hue(id)) } as CSSProperties)} aria-hidden="true">
			{String(letter)}
		</span>
	);
}

export const Unread = ({ n }: { n: number }) => (n > 0 ? <span className="unread">{n > 99 ? "99+" : n}</span> : null);
