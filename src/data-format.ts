// The form a house's data is kept in, as one number, so an older bots never runs over data a newer one changed in a way it cannot read.
//
// DATA_FORMAT is raised by a release that writes something an older release cannot read: a migration of runs/state.sqlite, a renamed folder, a
// record in a new shape. Adding a key that older code ignores, or a file it never opens, does not raise it
// (docs/running.md, Upgrading and downgrading). Each start writes <house>/runs/data-format.json when this release's number is higher than the one there, and refuses to start
// when the one there is higher: that house was opened by a newer bots, and running this one over it could lose what the newer one wrote.
//
// Going back reads the same number. The launcher (install/launch.sh), Go back on the Settings page, `bots update --to` and the installer's
// --version read DATA_FORMAT out of the older release's own src/data-format.ts and refuse when the house's number is higher. A release from
// before this file reads the form that number 1 names, so a missing file counts as 1. Keep the line below exactly in this shape: the
// launcher reads it with sed.
import fs from "node:fs";
import path from "node:path";

export const DATA_FORMAT = 1;

export const FORMAT_FILE = "data-format.json";

export type FormatMark = { format: number; by: string; at: string };

export function formatPath(house: string): string {
	return path.join(house, "runs", FORMAT_FILE);
}

/** The mark a house carries, or undefined when it has none (made before this file, or never started). A mark that cannot be read is an error: guessing would defeat the check. */
export function readFormat(house: string): FormatMark | undefined {
	let text: string;
	try {
		text = fs.readFileSync(formatPath(house), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	const m = JSON.parse(text) as Partial<FormatMark>;
	if (typeof m.format !== "number" || !Number.isInteger(m.format) || m.format < 1) throw new Error(`${formatPath(house)} names no data format; it should hold {"format": <number>}.`);
	return { format: m.format, by: typeof m.by === "string" ? m.by : "a newer bots", at: typeof m.at === "string" ? m.at : "" };
}

/** The DATA_FORMAT the release in `dir` reads, from the text of its src/data-format.ts; 1 for a release from before the file. */
export function formatOf(dir: string): number {
	try {
		const m = /^export const DATA_FORMAT = (\d+);$/m.exec(fs.readFileSync(path.join(dir, "src", "data-format.ts"), "utf8"));
		return m ? Number(m[1]) : 1;
	} catch {
		return 1;
	}
}

/** Why the release `tag` (reading format `reads`) cannot run over `house`, or undefined when it can. */
export function cannotRead(house: string, tag: string, reads: number): string | undefined {
	const mark = readFormat(house);
	if (!mark || mark.format <= reads) return undefined;
	return `bots ${tag} cannot read this house: ${mark.by} keeps its data in a newer form (data format ${mark.format}; ${tag} reads up to ${reads}). Nothing was changed. Use ${mark.by} or a newer version.`;
}

export class DataFormatError extends Error {}

/**
 * The start's check: throws a DataFormatError when the house was written in a newer form than this release reads, and otherwise marks it with
 * this release's number when that is higher (or the house has no mark). Returns the number the mark had before, or undefined.
 */
export function claimFormat(house: string, by: string, now: Date, format = DATA_FORMAT): number | undefined {
	const mark = readFormat(house);
	if (mark && mark.format > format) {
		throw new DataFormatError(`This house was last opened by ${mark.by}, which keeps its data in a newer form (data format ${mark.format}) than this bots reads (${format}). bots did not start, and nothing in the house was changed. Update bots to ${mark.by} or newer: bots update, or the installer again.`);
	}
	if (!mark || mark.format < format) {
		const file = formatPath(house);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}`;
		fs.writeFileSync(tmp, `${JSON.stringify({ format, by, at: now.toISOString() })}\n`);
		fs.renameSync(tmp, file);
	}
	return mark?.format;
}
