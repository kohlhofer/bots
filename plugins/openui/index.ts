// Input syntax for reports. The host checks every output and owns the message and the answer.
import type { Plugin } from "../../src/plugin-api.ts";

const control = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && "c" in v && (v.c === "Choice" || v.c === "Form");
const input = (args: Record<string, unknown>) => ({ kind: args.c === "Choice" ? "choice" as const : "form" as const, args });

export default {
	name: "openui", api: 18,
	description: "Ask a question or collect form values alongside a structured report in chat.",
	display: {
		components: {
			Choice: [["question", "str"], ["options", "strs"]],
			Form: [["title", "str"], ["fields", "list:Field"], ["submit", "str"]],
			Field: [["label", "str"], ["type", "str"], ["required", "bool?"], ["options", "strs?"]],
		},
		guide: (owner) => `bots_show(block, text?): prefer OpenUI for reports to ${owner}, comparisons, steps, lists and summaries, scheduled too. Use Choice for 2 to 8 known answers (yes/no too), Form for multiple values. Put it last in the same Card as the report or use it alone. Then wait. Plain messages for one fact, prose or small talk.`,
		blockHelp: "OpenUI Lang starting with root = Card(...), Choice(...) or Form(...).",
		description: (name, signatures) =>
			`Prefer OpenUI in ${name}'s chat for structured reports and input. Write name = Component(args) per line, root first, double-quoted strings, optional (?) arguments last. Tone: neutral/good/warn/bad. Step state: done/now/todo. No links or images. ` +
			`Use Card for 2+ items. Only when you need an answer, end it with one Choice (2–8 buttons, 80 characters each) or Form (1–12 Fields of type "text", "number", "date" or "choice", required true/false, options for choice). Either can be root alone. Never request secrets or permission. Wait for a ui-action from bots, which approves nothing.\n` +
			`${signatures}\nExample:\nroot = Card("Routes", [times, pick])\ntimes = BarChart("Travel", [Bar("Train", 35), Bar("Bus", 50)], "min")\npick = Choice("Which route?", ["Train", "Bus"])`,
		split(tree) {
			if (control(tree)) return { input: input(tree) };
			if (tree && typeof tree === "object" && "c" in tree && tree.c === "Card" && "children" in tree && Array.isArray(tree.children)) {
				const last = tree.children.at(-1);
				const children = control(last) ? tree.children.slice(0, -1) : tree.children;
				if (children.some(control)) return { path: "/block/root/children", message: "put only one Choice or Form last in the Card" };
				if (control(last)) {
					if (!children.length) return { path: "/block/root", message: `write root = ${last.c}(...) for a question alone` };
					return { root: { ...tree, children }, input: input(last) };
				}
			}
			return { root: tree };
		},
	},
} satisfies Plugin;
