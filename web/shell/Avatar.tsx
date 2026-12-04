// A persona's figure (web/ui/Bot.tsx); the owner and a worker are a plain round letter, and bots itself is the swarm.
import { who, type BotState } from "../lib/index.ts";
import { usePersonas } from "../data/queries.ts";
import { Bot, Swarm } from "../ui/Bot.tsx";

/** `state` sets the face; `live` lets it move, for places that show the persona's state now (the pane, a chat's bar, the Bots list). `busy` is working. */
export function Avatar({ id, size, busy, state, live }: { id: string; size?: "sm" | "lg"; busy?: boolean; state?: BotState; live?: boolean }) {
	const owner = usePersonas().owner.id;
	if (id === "bots") return <span className={"av house" + (size ? " " + size : "")} aria-hidden="true"><Swarm label="" /></span>;
	if (id === owner || id.startsWith("worker:")) {
		const letter = id.startsWith("worker:") ? "w" : id.slice(0, 1);
		return <span className={"av plain" + (size ? " " + size : "") + (busy ? " busy" : "")} aria-hidden="true">{letter}</span>;
	}
	// A figure with no state of its own stands beside a message or an item it made: awake, eyes open, and still.
	return <Bot id={id} size={size} state={state || (busy ? "working" : "awake")} live={live || busy} label={undefined} />;
}

export const Unread = ({ n }: { n: number }) => (n > 0 ? <span className="unread">{n > 99 ? "99+" : n}</span> : null);
