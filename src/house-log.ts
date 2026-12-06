// Where code with no runtime of its own (the card readers, the decision log, a state file moved aside) tells the house: the log and the
// quarantine report of the house its file is in, as that house's runtime set them. Kept per house folder, so two houses in one process each
// hear their own, and the last one opened takes no other's.
import path from "node:path";

type Report = (file: string, to: string, why: string) => void;
const logs = new Map<string, (line: string) => void>();
const reports = new Map<string, Report>();

function setFor<T>(map: Map<string, T>, root: string, fn: T): () => void {
	const key = path.resolve(root);
	map.set(key, fn);
	return () => {
		if (map.get(key) === fn) map.delete(key);
	};
}

function getFor<T>(map: Map<string, T>, file: string): T | undefined {
	const f = path.resolve(file);
	let best: string | undefined;
	for (const root of map.keys()) if ((f === root || f.startsWith(root + path.sep)) && (!best || root.length > best.length)) best = root;
	return best === undefined ? undefined : map.get(best);
}

/** Sets the log of the house at `root`; the function returned unsets it, unless another has been set since. */
export const setHouseLog = (root: string, log: (line: string) => void): (() => void) => setFor(logs, root, log);

/** The log of the house that holds `file` (or is it), or undefined when no runtime set one. */
export const houseLog = (file: string): ((line: string) => void) | undefined => getFor(logs, file);

/** Sets who the house at `root` tells of a file of it moved aside (src/fsx.ts quarantine); the function returned unsets it, as setHouseLog's. */
export const setQuarantineReport = (root: string, report: Report): (() => void) => setFor(reports, root, report);

/** The quarantine report of the house that holds `file`, or undefined when no runtime set one. */
export const quarantineReport = (file: string): Report | undefined => getFor(reports, file);
