// A card folder pair: pending/<id>.json waits for the owner, done/<id>.json holds the answer. done/ is authoritative, so a
// pending file left beside its answer (a crash between writing done/ and removing pending/) is removed as it is read.
import fs from "node:fs";
import path from "node:path";

/** The cards read from `pending` that have no answer in `done`; the pending file of each answered one is removed. */
export function dropAnswered<T extends { id: string }>(cards: T[], dirs: { pending: string; done: string }): T[] {
	return cards.filter((c) => {
		if (!fs.existsSync(path.join(dirs.done, `${c.id}.json`))) return true;
		fs.rmSync(path.join(dirs.pending, `${c.id}.json`), { force: true });
		return false;
	});
}
