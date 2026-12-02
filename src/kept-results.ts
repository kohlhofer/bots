// A tool result cut because the run's context was nearly full is kept whole in work/results/<who>/, so the persona can read
// the rest with read_file and from, in this run or a later one. The folder is pruned of files older than KEEP_DAYS at each write.
import { listConfined, removeConfined, statConfined, writeConfined, type House } from "./house.ts";

export const KEEP_DAYS = 7;
const SAFE = /[^A-Za-z0-9_-]/g;

/** work/results/<who>/<run>-<call>.txt, the path read_file takes (relative to work/), or undefined when it could not be written. */
export function keepResult(house: House, who: string, run: string, call: string, text: string, now = Date.now()): string | undefined {
	const dir = `results/${who.replace(SAFE, "-")}`;
	const rel = `${dir}/${run.replace(SAFE, "-")}-${call.replace(SAFE, "-").slice(0, 64)}.txt`;
	try {
		writeConfined(house, `work/${rel}`, text);
		prune(house, dir, now);
		return rel;
	} catch {
		return undefined;
	}
}

function prune(house: House, dir: string, now: number): void {
	for (const d of listConfined(house, `work/${dir}`)) {
		if (!d.isFile() || !d.name.endsWith(".txt")) continue;
		try {
			const f = `work/${dir}/${d.name}`;
			const st = statConfined(house, f);
			if (st && now - st.mtimeMs > KEEP_DAYS * 86_400_000) removeConfined(house, f);
		} catch {}
	}
}
