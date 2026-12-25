// A notice from bots as the owner reads it: the ids of runs, cards and proposals left out, and a call named in words. The ids stay in the message
// itself (a bot and the log use them) and in the links beside it.
const ID = "(?:[a-z]+_)?[0-9A-HJKMNP-TV-Z]{26}";
const IN_BRACKETS = new RegExp("\\s*\\((?:run|card|proposal|build|worker) " + ID + "\\)", "gi");
const SENTENCE = new RegExp("\\b(?:Card|Proposal) " + ID + "[;,:]?\\s*(\\p{L}?)", "gu");
const NOUN = new RegExp("\\b(card|proposal|run|worker|build|task) " + ID + "\\b(?!/)", "gi");

/** A tool's name in words: `create_issue` of `github` is "create issue" in github. */
export const toolWords = (tool: string, server?: string) => "“" + tool.replace(/[_-]+/g, " ").trim() + "”" + (server ? " in " + server : "");

// server/tool_name in a sentence; a path is none (its first part is a folder of the house, or it goes on or has an extension).
const CALL = /(^|[\s(])(?!(?:work|scripts|skills|docs|personas|plugins|runs|archive|src)\/)([a-z][a-z0-9_-]*)\/([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+)(?![/\w]|\.\w)/g;

export function plainNotice(text: string): string {
	return String(text || "")
		.replace(IN_BRACKETS, "")
		.replace(/ with `?bots_[a-z_]+`?/g, "")
		.replace(SENTENCE, (_, c: string) => c.toUpperCase())
		.replace(NOUN, "$1")
		.replace(CALL, (_, before: string, server: string, tool: string) => before + toolWords(tool, server));
}
