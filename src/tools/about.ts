// bots_about_propose: a persona asks to add one line to the profile every persona sees (src/about.ts). It only makes a
// card; the line reaches about-alex.md through the owner's answer and no other way.
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { proposeAbout } from "../about.ts";
import { cap } from "../owner.ts";
import { caller, personaOf, text, type ToolEnv } from "./common.ts";

export function aboutTool(env: ToolEnv) {
	const n = env.house.owner.name;
	return defineTool({
		name: "bots_about_propose",
		description: `Propose one line for the profile of ${n} that every persona sees. Only a durable fact about ${n} as a person that is relevant to all personas: identity, ways of working, preferences and dislikes, how ${n} wants to be addressed. Not task or project detail, not a status, not something only you need (use bots_remember or a skill for that), not facts about other people or systems. ${cap(n)} decides; the outcome comes back as a message.`,
		parameters: obj({
			line: str({ description: `The exact line, at most 300 characters, a fact about ${n} that holds for months and matters to every persona.` }),
			why: str({ description: "Why it belongs, one line." }),
		}),
		replay: "safe",
		execute: async ({ line, why }, api, context) => {
			const c = await caller(api, context);
			const me = personaOf(c);
			if (!me) return text("Not proposed: workers have no profile.");
			return text(await proposeAbout(env, api, context, { persona: me, run: c.run, line: String(line ?? "").trim(), why: String(why ?? "").trim() }));
		},
	});
}
