// bots_docs: a persona reads how bots works, from the docs of the running checkout (src/manual.ts). Read-only, nothing to
// memoize: the folder is part of the code, so a rerun after a crash reads the same text unless a deploy came between.
import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { execFileSync } from "node:child_process";
import { docsIndex, docsOutline, loadDocs, openDoc, searchDocs, START } from "../manual.ts";
import { CODE_ROOT, copyOf, packageVersion } from "../release.ts";
import { text, type ToolEnv } from "./common.ts";

let stamped: string | undefined;
/** Which code the docs came with: the version, and the release tag of an installed copy or the commit of a git checkout. Read once. */
export function docsStamp(): string {
	if (stamped !== undefined) return stamped;
	const copy = copyOf();
	let where = "";
	if (copy.kind === "installed") where = ` (release ${copy.tag})`;
	else if (copy.kind === "git")
		try {
			where = ` (commit ${execFileSync("git", ["-C", CODE_ROOT, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim()})`;
		} catch {}
	return (stamped = `bots ${packageVersion()}${where}`);
}

export function docsTool(_env: ToolEnv, dir?: string) {
	return defineTool({
		name: "bots_docs",
		description: `The docs of bots, the system you run in, as installed. Nothing given: the list of files (start with ${START}); topic: a file's outline; query: word search; open: one paragraph by id.`,
		parameters: obj({
			topic: opt(str({ description: "A file's name, e.g. runs." })),
			query: opt(str({ description: "Words the text would contain." })),
			open: opt(str({ description: "A paragraph id, e.g. runs:4." })),
			from: opt(int({ minimum: 0, description: "With open: where a cut says to read on." })),
		}),
		replay: "safe",
		execute: async ({ topic, query, open, from }) => {
			const docs = loadDocs(dir);
			if (open) return text(openDoc(docs, String(open), Number(from ?? 0)) ?? `No paragraph ${JSON.stringify(String(open).slice(0, 40))}. Ids come from topic or query.`);
			if (query) return text(searchDocs(docs, String(query)));
			if (topic) return text(docsOutline(docs, String(topic)) ?? `No docs file ${JSON.stringify(String(topic).slice(0, 40))}.\n\n${docsIndex(docs, docsStamp())}`);
			return text(docsIndex(docs, docsStamp()));
		},
	});
}
