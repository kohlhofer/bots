// The starter bots that come with bots (starters/ in the repository), offered on Home in a new house and where a bot is added: four that need no
// account and no tool beyond what every bot has. A press sends the file through the import (POST /api/personas/import), as a zip would be: it ends in
// a card that shows everything the bot is told, and nothing is made until the owner approves it.
import dinner from "../../starters/dinner-planner/persona.md?raw";
import language from "../../starters/language-coach/persona.md?raw";
import week from "../../starters/week-planner/persona.md?raw";
import writing from "../../starters/writing-editor/persona.md?raw";
import { api } from "../lib/index.ts";

export type Starter = { id: string; title: string; line: string; persona: string };
export const STARTERS: readonly Starter[] = [
	{ id: "dinner-planner", title: "Dinner planner", line: "Plans the week’s dinners and writes the shopping list.", persona: dinner },
	{ id: "writing-editor", title: "Writing editor", line: "Makes your emails and posts clear, in your own voice.", persona: writing },
	{ id: "language-coach", title: "Language coach", line: "A few minutes of practice, with your mistakes corrected.", persona: language },
	{ id: "week-planner", title: "Week planner", line: "Keeps your to-dos and helps you decide what matters.", persona: week },
];

/** Asks for the card that makes this bot; the server refuses it in one sentence (five cards wait already). */
export async function proposeStarter(s: Starter): Promise<{ id: string; target: string }> {
	const bytes = new TextEncoder().encode(s.persona);
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return (await api("/api/personas/import", { method: "POST", body: JSON.stringify({ files: { "persona.md": btoa(bin) }, name: s.id, source: "the starter bots that come with bots" }) })) as { id: string; target: string };
}
